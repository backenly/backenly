export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission, requireCapability } from '@/lib/api/v1/middleware'
import { createErrorResponse, createSuccessResponse, handleValidationError, ErrorCodes, regionErrorResponse, dataRefusalResponse } from '@/lib/api/v1/errors'
import { LegacyDataRefusedError, legacyDataRefusal, unforcedTableRefusal } from '@/lib/api/v1/customer-managed-data'
import { querySchema, unknownQueryFields, unknownQueryFieldsMessage } from '@/lib/api/v1/schemas'
import { finishPage, planPage, QUERY_DEFAULT_LIMIT, QUERY_MAX_LIMIT, type Direction } from '@/lib/api/v1/query-paging'
import { typedParams } from '@/lib/api/v1/typed-params'
import { whereConditions } from '@/lib/api/v1/where'
import { validateRequestBody } from '@/lib/validation/schemas'
import { prisma } from '@/lib/db'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import type { QueryContext } from '@/lib/db/query-errors'
import type { DataCaller } from '@/lib/api/v1/data-errors'
import { columnTypes } from '@/lib/mcp/runtime-db'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import { applyIncludes, UnknownRelationError } from '@/lib/services/relational-include'
import { recordedV1 } from '@/lib/traffic/recorded-v1'

/**
 * GET /v1/{projectId}/database/query?table=<name>&limit=&offset=&sort=&order=
 * Query database tables in the project's workspace schema (browser-friendly)
 */
async function handleGET(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  // What was bound, so a refusal can name its column (lib/api/v1/data-errors.ts).
  let refusal: QueryContext | undefined
  // Who asked, so a write the table's rules refuse answers 401 or 403.
  let caller: DataCaller | undefined
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) return middleware.response
    const { context } = middleware
    caller = { anonymous: !context.apiKey.serviceRole && !context.endUserId }
    // A project whose security its migrations manage: service-role keys only (lib/api/v1/customer-managed-data.ts).
    const ownRules = await legacyDataRefusal(context.projectId, !!context.apiKey?.serviceRole)
    if (ownRules) return createErrorResponse(ownRules.code, ownRules.message, ownRules.status)

    const permissionCheck = requirePermission(context, ['read', 'admin'])
    if (permissionCheck) return permissionCheck

    const { searchParams } = request.nextUrl
    const table = searchParams.get('table')
    if (!table) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Missing required query param: table', 400)
    }
    const tableName = table.toLowerCase()

    // Strict identifier validation — reject anything that isn't a plain SQL identifier
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(tableName)) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Invalid table name', 400)
    }

    const schemaName = `workspace_${context.projectId}`

    const tableRecord = await prisma.table.findFirst({
      where: { projectId: context.projectId, name: tableName },
    })
    if (!tableRecord) {
      return createErrorResponse(ErrorCodes.NOT_FOUND, `Table '${table}' not found in this project`, 404)
    }
    // Row-level security on but not forced: its policies would not apply here (lib/api/v1/customer-managed-data.ts).
    const unforced = await unforcedTableRefusal(context.projectId, !!context.apiKey?.serviceRole, tableName)
    if (unforced) return createErrorResponse(unforced.code, unforced.message, unforced.status)

    // Parse limit safely — parseInt('abc') returns NaN which must be caught
    const rawLimit = parseInt(searchParams.get('limit') ?? '', 10)
    const limit = Math.min(
      Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : QUERY_DEFAULT_LIMIT,
      QUERY_MAX_LIMIT
    )
    // ?page= is 1-based and takes precedence over ?offset= (lib/api/v1/query-paging.ts).
    const pageParam = searchParams.get('page')
    const offsetParam = searchParams.get('offset')
    if (pageParam !== null && !/^[1-9][0-9]{0,8}$/.test(pageParam)) {
      return createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'page must be a whole number, 1 or more.', 400)
    }
    const rawOffset = parseInt(offsetParam ?? '', 10)
    const offset = pageParam !== null
      ? (Number(pageParam) - 1) * limit
      : Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0)
    // Rows come in the cursor column's order unless ?sort= names another.
    const cursorParam = searchParams.get('cursor')
    const cursorColumnParam = searchParams.get('cursorColumn')
    const sort   = searchParams.get('sort')  || cursorColumnParam || 'id'
    const order: Direction = (searchParams.get('order') || 'asc').toUpperCase() === 'DESC' ? 'DESC' : 'ASC'

    // Sanitize sort column
    let safeSort = /^[a-z_][a-z0-9_]*$/i.test(sort) ? sort : 'id'

    // The catalog of the project's database, in its region. Resolved before
    // the fail-soft catches below: an unreachable region is not "no columns".
    const db = await workspaceRawClient(context.projectId)

    // The live columns and their types; each filter value is cast to its
    // column's type (lib/api/v1/typed-params.ts).
    const types = await columnTypes(context.projectId, schemaName, tableName).catch(() => new Map<string, string>())
    const columnSet = new Set(types.keys())
    if (!columnSet.has(safeSort)) safeSort = ''

    // Support simple GET filters: ?status=active, ?type=video, etc.
    // Any query param not in the reserved set is treated as a column=value filter.
    const RESERVED_PARAMS = new Set(['table', 'limit', 'offset', 'page', 'sort', 'order', 'cursor', 'cursorColumn'])
    const filterParts: string[] = []
    const bound = typedParams(types)
    refusal = bound.context(tableName)
    for (const [key, val] of searchParams.entries()) {
      if (RESERVED_PARAMS.has(key)) continue
      if (!/^[a-z_][a-z0-9_]*$/i.test(key)) continue
      // null/NULL string → IS NULL
      if (val === 'null' || val === 'NULL') {
        filterParts.push(`"${key}" IS NULL`)
      } else {
        filterParts.push(`"${key}" = ${bound.bind(key, val)}`)
      }
    }

    // Auto-exclude soft-deleted rows (tables with deleted_at column)
    const hasSoftDelete = await db.$queryRawUnsafe<{ count: number }[]>(
      `SELECT COUNT(*)::int AS count FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 AND column_name = 'deleted_at'`,
      schemaName, tableName
    ).then(r => Number(r[0]?.count ?? 0) > 0).catch(() => false)

    // Only exclude deleted rows if caller hasn't explicitly filtered on deleted_at
    const callerFilteredDeletedAt = filterParts.some(p => p.includes('"deleted_at"'))
    if (hasSoftDelete && !callerFilteredDeletedAt) {
      filterParts.push('deleted_at IS NULL')
    }

    // Offset or cursor paging, the same rules as POST and the runtime
    // (lib/api/v1/query-paging.ts). ?cursor= was read as a column here, so the
    // nextCursor this route answered could not be sent back.
    const paging = await planPage({
      projectId: context.projectId, schemaName, tableName, types, bound, limit, offset,
      positioned: pageParam !== null || offset > 0,
      cursor: cursorParam, cursorColumn: cursorColumnParam,
      orderBy: safeSort ? [[safeSort, order]] : [],
    })
    if (paging.refusal) return createErrorResponse(ErrorCodes.VALIDATION_ERROR, paging.refusal, 400)
    const plan = paging.plan

    const whereClause = filterParts.length > 0 ? `WHERE ${filterParts.join(' AND ')}` : ''
    const pageParts = plan.cursorCondition ? [...filterParts, plan.cursorCondition] : filterParts
    const pageWhere = pageParts.length > 0 ? `WHERE ${pageParts.join(' AND ')}` : ''

    // The count leaves the cursor out, so total counts every matching row.
    const countSql = `SELECT COUNT(*)::int AS count FROM "${schemaName}"."${tableName}" ${whereClause}`
    const dataSql  = `SELECT *${plan.cursorSelect ? `, ${plan.cursorSelect}` : ''} FROM "${schemaName}"."${tableName}" ${pageWhere} ${plan.orderByClause} LIMIT ${plan.fetch} OFFSET ${plan.offset}`

    const [countResult, read] = await Promise.all([
      executeWithUserContext<{ count: number }>(context.projectId, context.endUserId ?? '', context.apiKey.serviceRole, countSql, bound.values.slice(0, plan.countValues), context.endUserRole ?? 'user', context.endUserClaims ?? null),
      executeWithUserContext<any>(context.projectId, context.endUserId ?? '', context.apiKey.serviceRole, dataSql, bound.values, context.endUserRole ?? 'user', context.endUserClaims ?? null),
    ])

    const total = countResult[0]?.count ?? 0
    const { rows, hasMore, nextCursor } = finishPage(read, plan, limit)

    return createSuccessResponse(
      { data: rows, count: total },
      { limit, page: plan.page, total, hasMore, nextCursor },
    )
  } catch (error: any) {
    const refused = dataRefusalResponse(error, refusal, caller)
    if (refused) return refused
    console.error('Database query GET error:', error)
    return regionErrorResponse(error) ?? createErrorResponse(ErrorCodes.INTERNAL_ERROR, 'Failed to execute database query', 500)
  }
}

/**
 * POST /v1/{projectId}/database/query
 * Query database tables with filters/select/orderBy (advanced)
 */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  // What was bound, so a refusal can name its column (lib/api/v1/data-errors.ts).
  let refusal: QueryContext | undefined
  // Who asked, so a write the table's rules refuse answers 401 or 403.
  let caller: DataCaller | undefined
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) {
      return middleware.response
    }

    const { context } = middleware
    caller = { anonymous: !context.apiKey.serviceRole && !context.endUserId }
    // A project whose security its migrations manage: service-role keys only (lib/api/v1/customer-managed-data.ts).
    const ownRules = await legacyDataRefusal(context.projectId, !!context.apiKey?.serviceRole)
    if (ownRules) return createErrorResponse(ownRules.code, ownRules.message, ownRules.status)

    const permissionCheck = requirePermission(context, ['read', 'admin'])
    if (permissionCheck) {
      return permissionCheck
    }

    const capabilityCheck = requireCapability(context, request.nextUrl.pathname)
    if (capabilityCheck) {
      return capabilityCheck
    }

    // A misspelt filter must not become a query with no filter.
    const unknown = unknownQueryFields(await request.clone().json().catch(() => null))
    if (unknown.length > 0) {
      return createErrorResponse('UNKNOWN_FIELD', unknownQueryFieldsMessage(unknown), 400, { fields: unknown })
    }

    const validation = await validateRequestBody(querySchema, request)
    if (!validation.success) {
      return handleValidationError((validation as { success: false; error: string; status: number }).error as any)
    }

    const { table, select, where, orderBy, limit, page, cursor, cursorColumn, include } = validation.data
    // page is 1-based and takes precedence over offset (lib/api/v1/query-paging.ts).
    const offset = page !== undefined ? (page - 1) * limit : (validation.data.offset ?? 0)
    const tableName = table.toLowerCase()

    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(tableName)) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Invalid table name', 400)
    }

    const schemaName = `workspace_${context.projectId}`

    // Verify table belongs to this project
    const tableRecord = await prisma.table.findFirst({
      where: { projectId: context.projectId, name: tableName },
    })
    if (!tableRecord) {
      return createErrorResponse(ErrorCodes.NOT_FOUND, `Table '${table}' not found in this project`, 404)
    }
    // Row-level security on but not forced: its policies would not apply here (lib/api/v1/customer-managed-data.ts).
    const unforced = await unforcedTableRefusal(context.projectId, !!context.apiKey?.serviceRole, tableName)
    if (unforced) return createErrorResponse(unforced.code, unforced.message, unforced.status)

    // The filter's conditions, each value cast to its column's type
    // (lib/api/v1/where.ts).
    const types = await columnTypes(context.projectId, schemaName, tableName)
    const bound = typedParams(types)
    refusal = bound.context(tableName)
    const whereParts = whereConditions(where, bound, types)

    // Auto-exclude soft-deleted rows (tables with deleted_at column) unless caller explicitly filters on it
    const callerFilteredDeletedAt = whereParts.some(p => p.includes('"deleted_at"'))
    if (!callerFilteredDeletedAt) {
      // The project's database, in its region; outside the fail-soft catch.
      const db = await workspaceRawClient(context.projectId)
      const hasSoftDeletePost = await db.$queryRawUnsafe<{ count: number }[]>(
        `SELECT COUNT(*)::int AS count FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2 AND column_name = 'deleted_at'`,
        `workspace_${context.projectId}`, tableName
      ).then(r => Number(r[0]?.count ?? 0) > 0).catch(() => false)
      if (hasSoftDeletePost) {
        whereParts.push('deleted_at IS NULL')
      }
    }

    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : ''

    // The order asked for, column by column.
    const requestedOrder: Array<[string, Direction]> = Object.entries(orderBy ?? {})
      .filter(([col]) => /^[a-z_][a-z0-9_]*$/i.test(col))
      .map(([col, dir]) => [col, String(dir).toUpperCase() === 'DESC' ? 'DESC' : 'ASC'])

    // Offset or cursor paging, the same rules as GET and the runtime
    // (lib/api/v1/query-paging.ts). `cursor` was taken here and ignored.
    const paging = await planPage({
      projectId: context.projectId, schemaName, tableName, types, bound, limit, offset,
      positioned: page !== undefined || offset > 0,
      cursor, cursorColumn,
      orderBy: requestedOrder,
    })
    if (paging.refusal) return createErrorResponse(ErrorCodes.VALIDATION_ERROR, paging.refusal, 400)
    const plan = paging.plan
    const pageParts = plan.cursorCondition ? [...whereParts, plan.cursorCondition] : whereParts
    const pageWhere = pageParts.length > 0 ? `WHERE ${pageParts.join(' AND ')}` : ''

    // Build SELECT clause — validate each column name to prevent injection
    const selectClause = (select && select.length > 0)
      ? select.filter(c => /^[a-z_][a-z0-9_]*$/i.test(c)).map(c => `"${c}"`).join(', ') || '*'
      : '*'

    // The count leaves the cursor out, so total counts every matching row.
    const countSql = `SELECT COUNT(*)::int AS count FROM "${schemaName}"."${tableName}" ${whereClause}`
    const dataSql  = `SELECT ${selectClause}${plan.cursorSelect ? `, ${plan.cursorSelect}` : ''} FROM "${schemaName}"."${tableName}" ${pageWhere} ${plan.orderByClause} LIMIT ${plan.fetch} OFFSET ${plan.offset}`

    const [countResult, read] = await Promise.all([
      executeWithUserContext<{ count: number }>(context.projectId, context.endUserId ?? '', context.apiKey.serviceRole, countSql, bound.values.slice(0, plan.countValues), context.endUserRole ?? 'user', context.endUserClaims ?? null),
      executeWithUserContext<any>(context.projectId, context.endUserId ?? '', context.apiKey.serviceRole, dataSql, bound.values, context.endUserRole ?? 'user', context.endUserClaims ?? null),
    ])

    const total = countResult[0]?.count ?? 0
    const { rows, hasMore, nextCursor } = finishPage(read, plan, limit)

    // Related rows, read as the caller like the page itself. The SDK sends this
    // for list({ include }) and get(id, { include }); it was dropped here, so
    // rows came back without their relations and a misspelt relation was not
    // refused (production audit 2026-12-05). The runtime's copy applies it the
    // same way (server/routes/database.ts).
    if (include) {
      await applyIncludes({
        projectId: context.projectId,
        tableName,
        rows,
        include,
        rls: {
          userId: context.endUserId ?? '',
          isServiceRole: context.apiKey.serviceRole,
          role: context.endUserRole ?? 'user',
          endUserClaims: context.endUserClaims ?? null,
        },
      })
    }

    return createSuccessResponse(
      { data: rows, count: total },
      { limit, page: plan.page, total, hasMore, nextCursor },
    )
  } catch (error: any) {
    // An include naming a relation the table does not have: 400 with the ones it has.
    if (error instanceof UnknownRelationError) {
      return createErrorResponse(ErrorCodes.VALIDATION_ERROR, error.message, 400, {
        relation: error.relation, table: error.table, available: error.available,
      })
    }
    // A related table that does not force row-level security (relational-include.ts).
    if (error instanceof LegacyDataRefusedError) {
      return createErrorResponse(error.code, error.message, error.status)
    }
    const refused = dataRefusalResponse(error, refusal, caller)
    if (refused) return refused
    console.error('Database query error:', error)
    return regionErrorResponse(error) ?? createErrorResponse(ErrorCodes.INTERNAL_ERROR, 'Failed to execute database query', 500)
  }
}

export const GET = recordedV1(handleGET)
export const POST = recordedV1(handlePOST)

export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission, requireCapability } from '@/lib/api/v1/middleware'
import { createErrorResponse, createSuccessResponse, handleValidationError, ErrorCodes, regionErrorResponse, dataRefusalResponse } from '@/lib/api/v1/errors'
import { LegacyDataRefusedError, legacyDataRefusal, unforcedTableRefusal } from '@/lib/api/v1/customer-managed-data'
import { querySchema, PAGINATION_DEFAULT_LIMIT, PAGINATION_MAX_LIMIT, unknownQueryFields, unknownQueryFieldsMessage } from '@/lib/api/v1/schemas'
import { typedParams } from '@/lib/api/v1/typed-params'
import { whereConditions } from '@/lib/api/v1/where'
import { validateRequestBody } from '@/lib/validation/schemas'
import { prisma } from '@/lib/db'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import type { QueryContext } from '@/lib/db/query-errors'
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
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) return middleware.response
    const { context } = middleware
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
      Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : PAGINATION_DEFAULT_LIMIT,
      PAGINATION_MAX_LIMIT
    )
    // Support both ?offset= and ?page= (page is 0-indexed)
    const pageParam = searchParams.get('page')
    const offsetParam = searchParams.get('offset')
    const rawPage   = parseInt(pageParam   ?? '', 10)
    const rawOffset = parseInt(offsetParam ?? '', 10)
    const offset = pageParam !== null
      ? Math.max(0, Number.isFinite(rawPage) ? rawPage : 0) * limit
      : Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0)
    const sort   = searchParams.get('sort')  || 'id'
    const order  = (searchParams.get('order') || 'asc').toUpperCase() === 'DESC' ? 'DESC' : 'ASC'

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
    const RESERVED_PARAMS = new Set(['table', 'limit', 'offset', 'page', 'sort', 'order'])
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

    // Cursor-based pagination: ?cursor=<lastId>&cursorColumn=id
    // When cursor is present, offset-based pagination is ignored and we use
    // WHERE cursorColumn > cursor (or < for DESC), which is O(log n) on indexed columns.
    const cursorValue  = searchParams.get('cursor')
    const cursorColumn = searchParams.get('cursorColumn')
    let safeCursorCol = (cursorColumn && /^[a-z_][a-z0-9_]*$/i.test(cursorColumn))
      ? cursorColumn
      : (safeSort || 'id')
    if (!columnSet.has(safeCursorCol)) safeCursorCol = ''

    if (cursorValue && safeCursorCol) {
      const cursorOp = order === 'DESC' ? '<' : '>'
      filterParts.push(`"${safeCursorCol}" ${cursorOp} ${bound.bind(safeCursorCol, cursorValue)}`)
    }

    const whereClause = filterParts.length > 0 ? `WHERE ${filterParts.join(' AND ')}` : ''

    const countSql = `SELECT COUNT(*)::int AS count FROM "${schemaName}"."${tableName}" ${whereClause}`
    // When using cursor pagination, OFFSET is 0 (we already encoded position in WHERE)
    const effectiveOffset = cursorValue ? 0 : offset
    const orderByClause = safeSort ? `ORDER BY "${safeSort}" ${order}` : ''
    const dataSql  = `SELECT * FROM "${schemaName}"."${tableName}" ${whereClause} ${orderByClause} LIMIT ${limit} OFFSET ${effectiveOffset}`

    const [countResult, rows] = await Promise.all([
      executeWithUserContext<{ count: number }>(context.projectId, context.endUserId ?? '', context.apiKey.serviceRole, countSql, bound.values, context.endUserRole ?? 'user', context.endUserClaims ?? null),
      executeWithUserContext<any>(context.projectId, context.endUserId ?? '', context.apiKey.serviceRole, dataSql, bound.values, context.endUserRole ?? 'user', context.endUserClaims ?? null),
    ])

    const total = countResult[0]?.count ?? 0
    const hasMore = cursorValue
      ? rows.length === limit  // cursor mode: more exists if full page returned
      : effectiveOffset + rows.length < total

    // Provide nextCursor for efficient cursor-based pagination on large tables
    const nextCursor = (hasMore && rows.length > 0)
      ? String((rows[rows.length - 1] as any)?.[safeCursorCol] ?? '')
      : null

    return createSuccessResponse(
      { data: rows, count: total },
      {
        limit,
        page: cursorValue ? undefined : Math.floor(effectiveOffset / limit),
        total,
        hasMore,
        nextCursor,
      }
    )
  } catch (error: any) {
    const refused = dataRefusalResponse(error, refusal)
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
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) {
      return middleware.response
    }

    const { context } = middleware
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

    const { table, select, where, orderBy, limit = 100, page, include } = validation.data
    const offset = page !== undefined ? page * (limit ?? 100) : (validation.data.offset ?? 0)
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

    // Build ORDER BY
    let orderByClause = ''
    if (orderBy && typeof orderBy === 'object') {
      const parts = Object.entries(orderBy)
        .filter(([col]) => /^[a-z_][a-z0-9_]*$/i.test(col))
        .map(([col, dir]) => `"${col}" ${String(dir).toUpperCase() === 'DESC' ? 'DESC' : 'ASC'}`)
      if (parts.length > 0) orderByClause = `ORDER BY ${parts.join(', ')}`
    }

    // Build SELECT clause — validate each column name to prevent injection
    const selectClause = (select && select.length > 0)
      ? select.filter(c => /^[a-z_][a-z0-9_]*$/i.test(c)).map(c => `"${c}"`).join(', ') || '*'
      : '*'

    const countSql = `SELECT COUNT(*)::int AS count FROM "${schemaName}"."${tableName}" ${whereClause}`
    const dataSql  = `SELECT ${selectClause} FROM "${schemaName}"."${tableName}" ${whereClause} ${orderByClause} LIMIT ${Number(limit)} OFFSET ${Number(offset)}`

    const [countResult, rows] = await Promise.all([
      executeWithUserContext<{ count: number }>(context.projectId, context.endUserId ?? '', context.apiKey.serviceRole, countSql, bound.values, context.endUserRole ?? 'user', context.endUserClaims ?? null),
      executeWithUserContext<any>(context.projectId, context.endUserId ?? '', context.apiKey.serviceRole, dataSql, bound.values, context.endUserRole ?? 'user', context.endUserClaims ?? null),
    ])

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
        rls: { userId: context.endUserId ?? '', isServiceRole: context.apiKey.serviceRole, role: context.endUserRole ?? 'user' },
      })
    }

    const total = countResult[0]?.count ?? 0

    return createSuccessResponse(
      { data: rows, count: total },
      { limit, page: Math.floor(offset / limit), total, hasMore: offset + rows.length < total }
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
    const refused = dataRefusalResponse(error, refusal)
    if (refused) return refused
    console.error('Database query error:', error)
    return regionErrorResponse(error) ?? createErrorResponse(ErrorCodes.INTERNAL_ERROR, 'Failed to execute database query', 500)
  }
}

export const GET = recordedV1(handleGET)
export const POST = recordedV1(handlePOST)

import { Router, Request, Response } from 'express'
import { carriesInternalToken } from '@/lib/security/platform-probe'
import { headerValue } from '../lib/header-value'
import { prisma } from '@/lib/db'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { v1AuthMiddleware, checkPermission, checkCapability } from '../lib/auth'
import { sendError, sendSuccess, ErrorCodes } from '../lib/response'
import { z } from 'zod'
import { refusedDataRequest, type DataCaller } from '@/lib/api/v1/data-errors'
import { unknownQueryFields, unknownQueryFieldsMessage } from '@/lib/api/v1/schemas'
import { finishPage, planPage, QUERY_DEFAULT_LIMIT, QUERY_MAX_LIMIT, type Direction } from '@/lib/api/v1/query-paging'
import { typedParams, type TypedParams } from '@/lib/api/v1/typed-params'
import { whereConditions } from '@/lib/api/v1/where'
import type { QueryContext } from '@/lib/db/query-errors'
import { columnTypes } from '@/lib/mcp/runtime-db'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import { endUserSqlClaims, type EndUserSqlClaims } from '@/lib/services/rls-session'
import { LegacyDataRefusedError, legacyDataRefusal, unforcedTableRefusal } from '@/lib/api/v1/customer-managed-data'
import { resolveEndUserFromToken } from '../lib/end-user-identity'
import { invalidTokenChallenge, presentedUserToken, type UserTokenRejection } from '@/lib/security/user-token-rejection'
import { applyIncludes, UnknownRelationError } from '@/lib/services/relational-include'
import { workspaceTableExists } from '@/lib/mcp/schema-introspection'
import { asyncRoute } from '../lib/async-route'
import { executeInsertPlan, insertPlan, oversizedRequest, MAX_INSERT_ROWS, MAX_OBJECT_KEYS } from '@/lib/api/v1/insert-rows'

const router = Router()

// ── RLS identity ───────────────────────────────────────────────────────────────

interface RlsIdentity {
  userId: string
  isServiceRole: boolean
  role: string
  /** The rest of what the user's verified token tells SQL: address, session and token times (lib/services/rls-session.ts). */
  endUserClaims?: EndUserSqlClaims | null
  /** The token belonged to a user the owner blocked — the request must 403. */
  blocked?: boolean
  /** The token's session was signed out, ended or replaced — the request must 401, saying this. */
  sessionRefused?: string
  /** A token was sent and is not a session of this project (expired, badly signed, another project's) — 401. */
  tokenRejected?: UserTokenRejection
}

/**
 * Resolve the RLS identity for a request, mirroring the dynamic CRUD path:
 * service-role keys bypass RLS; non-service keys act as the end-user named by
 * X-User-Token (or as no one — own_rows then matches zero rows, the secure
 * default). Workspace tables are FORCE RLS, so raw queries without this
 * context silently return nothing for signed-in users.
 */
async function resolveRlsIdentity(req: Request, projectId: string, serviceRole: boolean): Promise<RlsIdentity> {
  if (serviceRole) return { userId: '', isServiceRole: true, role: 'user' }
  const sessionRefusal: { message: string | null } = { message: null }
  const tokenRefusal: { rejection: UserTokenRejection | null } = { rejection: null }
  const endUser = await resolveEndUserFromToken(
    projectId,
    // An empty X-User-Token, or "null" or "undefined", is no token at all.
    presentedUserToken(req.headers['x-user-token'] as string | undefined),
    null,
    {
      carriesProbeToken: carriesInternalToken({ headers: { get: (name: string) => headerValue(req.headers[name.toLowerCase()]) } }),
      onSessionRefused: (message) => { sessionRefusal.message = message },
      onTokenRejected: (rejection) => { tokenRefusal.rejection = rejection },
    },
  )
  // The project's own token for a session that was signed out, ended or
  // replaced: 401, never a silent downgrade to the anonymous identity
  // (lib/auth/end-user-sessions.ts).
  if (sessionRefusal.message) return { userId: '', isServiceRole: false, role: 'user', sessionRefused: sessionRefusal.message }
  // A blocked user gets the promised 403, never a silent downgrade to the
  // anonymous identity — public-readable tables would still serve them.
  if (endUser === 'blocked') return { userId: '', isServiceRole: false, role: 'user', blocked: true }
  // The session goes with the user, as from every other data door: a policy
  // that asks whether it is live (backenly_session_is_live) refused every
  // signed-in user here while these claims were left out (#1122).
  if (endUser) {
    return {
      userId: endUser.userId,
      isServiceRole: false,
      role: endUser.role,
      endUserClaims: endUserSqlClaims(endUser, endUser.session ?? null),
    }
  }
  // A token was sent and is not a session of this project: 401, as on every
  // data door (lib/security/user-token-rejection.ts), never the anonymous identity.
  if (tokenRefusal.rejection) return { userId: '', isServiceRole: false, role: 'user', tokenRejected: tokenRefusal.rejection }
  return { userId: '', isServiceRole: false, role: 'user' }
}

/** Answer a refused end-user token (401) or a blocked end-user (403); true when the request is done. */
function refuseIfBlocked(res: Response, rls: RlsIdentity): boolean {
  if (rls.tokenRejected) {
    res.setHeader('WWW-Authenticate', invalidTokenChallenge(rls.tokenRejected.error))
    sendError(res, rls.tokenRejected.code, rls.tokenRejected.error, 401, { hint: rls.tokenRejected.hint })
    return true
  }
  if (rls.sessionRefused) {
    sendError(res, ErrorCodes.UNAUTHORIZED, rls.sessionRefused, 401)
    return true
  }
  if (!rls.blocked) return false
  sendError(res, ErrorCodes.FORBIDDEN, 'This account has been blocked by the project owner.', 403)
  return true
}

// ── Schemas ────────────────────────────────────────────────────────────────────

const querySchema = z.object({
  table: z.string(),
  where: z.record(z.any()).optional(),
  orderBy: z.record(z.enum(['asc', 'desc', 'ASC', 'DESC'])).optional(),
  // Paged as the Next route pages (lib/api/v1/query-paging.ts): it took no
  // page or cursor, and dropped both.
  limit: z.number().int().min(1).max(QUERY_MAX_LIMIT).default(QUERY_DEFAULT_LIMIT),
  offset: z.number().int().min(0).default(0),
  page: z.number().int().min(1).optional(),
  cursor: z.string().optional(),
  cursorColumn: z.string().optional(),
  // Relational includes: { comments: true, author: { include: { … } } }
  include: z.record(z.any()).optional(),
})

const insertSchema = z.object({
  table: z.string(),
  data: z.union([z.record(z.any()), z.array(z.record(z.any()))]),
})

const updateSchema = z.object({
  table: z.string(),
  where: z.record(z.any()).optional(),
  data: z.record(z.any()),
})

const deleteSchema = z.object({
  table: z.string(),
  where: z.record(z.any()),
})

// ── Request size, before validation ────────────────────────────────────────────

// The size limits and the size check are shared with the Next route
// (lib/api/v1/insert-rows.ts). Re-exported for the suites that read them here.
export { MAX_INSERT_ROWS, MAX_OBJECT_KEYS }

/** Answers 413 for a body over the limits above; true when it did. */
function refusedAsOversized(req: Request, res: Response): boolean {
  const reason = oversizedRequest(req.body)
  if (!reason) return false
  sendError(res, 'PAYLOAD_TOO_LARGE', reason, 413)
  return true
}

// ── WHERE clause and refusals ──────────────────────────────────────────────────

/**
 * The WHERE clause for `where`, built as the Next routes build it
 * (lib/api/v1/where.ts): the same operators, each value cast to its column's
 * type through `bound`. Bound uncast, a value for a uuid, timestamp, numeric
 * or boolean column was refused by PostgreSQL, so getting, updating or
 * deleting a row by its uuid id answered 500.
 */
function whereSql(where: Record<string, unknown> | undefined, bound: TypedParams, types: Map<string, string>): string {
  const conditions = whereConditions(where, bound, types)
  return conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
}

/**
 * Answer a request refused for what it asked, 400 or 409 naming the column,
 * 401 or 403 for a write the table's rules refuse (lib/api/v1/data-errors.ts);
 * true when the request is done.
 */
function sendRefusal(res: Response, error: unknown, context: QueryContext | undefined, caller?: DataCaller): boolean {
  const refused = refusedDataRequest(error, context, caller)
  if (!refused) return false
  sendError(res, refused.code, refused.message, refused.status, refused.details)
  return true
}

// ── POST /api/v1/:projectId/database/query ─────────────────────────────────────

router.post('/:projectId/database/query', asyncRoute(v1AuthMiddleware), asyncRoute(async (req: Request, res: Response) => {
  const ctx = req.v1Context!
  // A project whose security its migrations manage: service-role keys only (lib/api/v1/customer-managed-data.ts).
  const ownRules = await legacyDataRefusal(ctx.projectId, !!ctx.apiKey?.serviceRole)
  if (ownRules) {
    res.status(ownRules.status).json({ success: false, error: ownRules.message, code: ownRules.code })
    return
  }

  if (!checkPermission(res, ctx, ['read', 'admin'])) return
  if (!checkCapability(res, ctx, '/database')) return

  // A misspelt filter must not become a query with no filter (lib/api/v1/schemas.ts).
  const unknown = unknownQueryFields(req.body)
  if (unknown.length > 0) {
    sendError(res, 'UNKNOWN_FIELD', unknownQueryFieldsMessage(unknown), 400, { fields: unknown })
    return
  }

  if (refusedAsOversized(req, res)) return
  const parsed = querySchema.safeParse(req.body)
  if (!parsed.success) {
    sendError(res, ErrorCodes.VALIDATION_ERROR, 'Request validation failed', 400, {
      fields: parsed.error.flatten().fieldErrors,
    })
    return
  }

  const { table, where, orderBy, limit, page, cursor, cursorColumn, include } = parsed.data
  // page is 1-based and takes precedence over offset.
  const offset = page !== undefined ? (page - 1) * limit : parsed.data.offset
  const tableName = table.toLowerCase()
  const schemaName = `workspace_${ctx.projectId}`
  // What was bound, so a refusal can name its column.
  let refusal: QueryContext | undefined
  // Who asked, so a write the table's rules refuse answers 401 or 403.
  let caller: DataCaller | undefined

  try {
    // Catalog-truth existence gate (single source of truth). Servable iff the
    // table physically exists and is exposed — no prisma.table metadata record
    // required, so a freshly-created table works instantly and a dropped one
    // stops instantly. Was: prisma.table.findFirst (a metadata copy that drifts).
    if (!(await workspaceTableExists(ctx.projectId, tableName))) {
      sendError(res, ErrorCodes.NOT_FOUND, `Table '${table}' not found in this project`, 404)
      return
    }
    // Row-level security on but not forced: its policies would not apply here (lib/api/v1/customer-managed-data.ts).
    const unforced = await unforcedTableRefusal(ctx.projectId, !!ctx.apiKey?.serviceRole, tableName)
    if (unforced) {
      res.status(unforced.status).json({ success: false, error: unforced.message, code: unforced.code })
      return
    }

    // A blocked end-user is answered 403 before anything in the request is read.
    const rls = await resolveRlsIdentity(req, ctx.projectId, ctx.apiKey.serviceRole)
    caller = { anonymous: !rls.isServiceRole && !rls.userId }
    if (refuseIfBlocked(res, rls)) return

    const types = await columnTypes(ctx.projectId, schemaName, tableName)
    const bound = typedParams(types)
    refusal = bound.context(tableName)
    const conditions = whereConditions(where, bound, types)

    // Auto-exclude soft-deleted rows (tables with deleted_at column) unless caller explicitly filters on it
    const callerFilteredDeletedAt = conditions.some(p => p.includes('"deleted_at"'))
    if (!callerFilteredDeletedAt) {
      const db = await workspaceRawClient(ctx.projectId)
      const hasSoftDelete = await db.$queryRawUnsafe<{ count: number }[]>(
        `SELECT COUNT(*)::int AS count FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2 AND column_name = 'deleted_at'`,
        schemaName, tableName,
      ).then(r => Number(r[0]?.count ?? 0) > 0).catch(() => false)
      if (hasSoftDelete) {
        conditions.push('deleted_at IS NULL')
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

    const requestedOrder: Array<[string, Direction]> = Object.entries(orderBy ?? {})
      .filter(([col]) => /^[a-z_][a-z0-9_]*$/i.test(col))
      .map(([col, dir]) => [col, String(dir).toUpperCase() === 'DESC' ? 'DESC' : 'ASC'])
    const paging = await planPage({
      projectId: ctx.projectId, schemaName, tableName, types, bound, limit, offset,
      positioned: page !== undefined || offset > 0,
      cursor, cursorColumn,
      orderBy: requestedOrder,
    })
    if (paging.refusal) {
      sendError(res, ErrorCodes.VALIDATION_ERROR, paging.refusal, 400)
      return
    }
    const plan = paging.plan
    const pageConditions = plan.cursorCondition ? [...conditions, plan.cursorCondition] : conditions
    const pageWhere = pageConditions.length > 0 ? `WHERE ${pageConditions.join(' AND ')}` : ''

    // The count leaves the cursor out, so total counts every matching row.
    const countSql = `SELECT COUNT(*)::int AS count FROM "${schemaName}"."${tableName}" ${whereClause}`
    const dataSql  = `SELECT *${plan.cursorSelect ? `, ${plan.cursorSelect}` : ''} FROM "${schemaName}"."${tableName}" ${pageWhere} ${plan.orderByClause} LIMIT ${plan.fetch} OFFSET ${plan.offset}`

    const [countResult, read] = await Promise.all([
      executeWithUserContext<{ count: number }>(ctx.projectId, rls.userId, rls.isServiceRole, countSql, bound.values.slice(0, plan.countValues), rls.role, rls.endUserClaims ?? null),
      executeWithUserContext<any>(ctx.projectId, rls.userId, rls.isServiceRole, dataSql, bound.values, rls.role, rls.endUserClaims ?? null),
    ])
    const { rows, hasMore, nextCursor } = finishPage(read, plan, limit)

    if (include) {
      await applyIncludes({ projectId: ctx.projectId, tableName, rows, include, rls })
    }

    const total = countResult[0]?.count ?? 0
    sendSuccess(res, { data: rows, count: total }, { limit, page: plan.page, total, hasMore, nextCursor })
  } catch (error: any) {
    // A related table an include named that does not force row-level security (relational-include.ts).
    if (error instanceof LegacyDataRefusedError) {
      res.status(error.status).json({ success: false, error: error.message, code: error.code })
      return
    }
    if (error instanceof UnknownRelationError) {
      sendError(res, ErrorCodes.VALIDATION_ERROR, error.message, 400, {
        relation: error.relation, table: error.table, available: error.available,
      })
      return
    }
    if (sendRefusal(res, error, refusal, caller)) return
    console.error('Database query error:', error)
    sendError(res, ErrorCodes.INTERNAL_ERROR, 'Failed to execute database query', 500)
  }
}))

// ── POST /api/v1/:projectId/database/insert ────────────────────────────────────

router.post('/:projectId/database/insert', asyncRoute(v1AuthMiddleware), asyncRoute(async (req: Request, res: Response) => {
  const ctx = req.v1Context!
  // A project whose security its migrations manage: service-role keys only (lib/api/v1/customer-managed-data.ts).
  const ownRules = await legacyDataRefusal(ctx.projectId, !!ctx.apiKey?.serviceRole)
  if (ownRules) {
    res.status(ownRules.status).json({ success: false, error: ownRules.message, code: ownRules.code })
    return
  }

  if (!checkPermission(res, ctx, ['write', 'admin'])) return
  if (!checkCapability(res, ctx, '/database')) return

  if (refusedAsOversized(req, res)) return
  const parsed = insertSchema.safeParse(req.body)
  if (!parsed.success) {
    sendError(res, ErrorCodes.VALIDATION_ERROR, 'Request validation failed', 400, {
      fields: parsed.error.flatten().fieldErrors,
    })
    return
  }

  const { table, data } = parsed.data
  const tableName = table.toLowerCase()
  const schemaName = `workspace_${ctx.projectId}`
  // What was bound, so a refusal can name its column.
  let refusal: QueryContext | undefined
  // Who asked, so a write the table's rules refuse answers 401 or 403.
  let caller: DataCaller | undefined

  try {
    // Catalog-truth existence gate (single source of truth). Servable iff the
    // table physically exists and is exposed — no prisma.table metadata record
    // required, so a freshly-created table works instantly and a dropped one
    // stops instantly. Was: prisma.table.findFirst (a metadata copy that drifts).
    if (!(await workspaceTableExists(ctx.projectId, tableName))) {
      sendError(res, ErrorCodes.NOT_FOUND, `Table '${table}' not found in this project`, 404)
      return
    }
    // Row-level security on but not forced: its policies would not apply here (lib/api/v1/customer-managed-data.ts).
    const unforced = await unforcedTableRefusal(ctx.projectId, !!ctx.apiKey?.serviceRole, tableName)
    if (unforced) {
      res.status(unforced.status).json({ success: false, error: unforced.message, code: unforced.code })
      return
    }

    const rows = Array.isArray(data) ? data : [data]
    const inserted: any[] = []

    const rls = await resolveRlsIdentity(req, ctx.projectId, ctx.apiKey.serviceRole)
    caller = { anonymous: !rls.isServiceRole && !rls.userId }
    if (refuseIfBlocked(res, rls)) return
    // Each value is cast to its column's type (lib/api/v1/typed-params.ts).
    const types = await columnTypes(ctx.projectId, schemaName, tableName)
    // Every row in one transaction: all of them, or none (lib/api/v1/insert-rows.ts).
    const plan = insertPlan(schemaName, tableName, rows, types)
    refusal = plan.context
    inserted.push(...(await executeInsertPlan(ctx.projectId, { userId: rls.userId, isServiceRole: rls.isServiceRole, userRole: rls.role, endUser: rls.endUserClaims ?? null }, plan)))

    // Non-blocking triggers + AI functions
    if (inserted.length > 0) {
      const { fireTriggers } = await import('@/lib/services/trigger-service')
      for (const row of inserted) {
        fireTriggers(ctx.projectId, { type: 'insert', table: tableName, data: row }).catch(
          (err: any) => console.warn('[Triggers] fire failed (non-fatal):', err?.message)
        )
      }
    }

    sendSuccess(res, { data: inserted.length === 1 ? inserted[0] : inserted })
  } catch (error: any) {
    if (sendRefusal(res, error, refusal, caller)) return
    console.error('Database insert error:', error)
    sendError(res, ErrorCodes.INTERNAL_ERROR, 'Failed to insert data', 500)
  }
}))

// ── POST /api/v1/:projectId/database/update ────────────────────────────────────

router.post('/:projectId/database/update', asyncRoute(v1AuthMiddleware), asyncRoute(async (req: Request, res: Response) => {
  const ctx = req.v1Context!
  // A project whose security its migrations manage: service-role keys only (lib/api/v1/customer-managed-data.ts).
  const ownRules = await legacyDataRefusal(ctx.projectId, !!ctx.apiKey?.serviceRole)
  if (ownRules) {
    res.status(ownRules.status).json({ success: false, error: ownRules.message, code: ownRules.code })
    return
  }

  if (!checkPermission(res, ctx, ['write', 'admin'])) return
  if (!checkCapability(res, ctx, '/database')) return

  if (refusedAsOversized(req, res)) return
  const parsed = updateSchema.safeParse(req.body)
  if (!parsed.success) {
    sendError(res, ErrorCodes.VALIDATION_ERROR, 'Request validation failed', 400, {
      fields: parsed.error.flatten().fieldErrors,
    })
    return
  }

  const { table, where, data } = parsed.data
  const tableName = table.toLowerCase()
  const schemaName = `workspace_${ctx.projectId}`
  // What was bound, so a refusal can name its column.
  let refusal: QueryContext | undefined
  // Who asked, so a write the table's rules refuse answers 401 or 403.
  let caller: DataCaller | undefined

  try {
    // Catalog-truth existence gate (single source of truth). Servable iff the
    // table physically exists and is exposed — no prisma.table metadata record
    // required, so a freshly-created table works instantly and a dropped one
    // stops instantly. Was: prisma.table.findFirst (a metadata copy that drifts).
    if (!(await workspaceTableExists(ctx.projectId, tableName))) {
      sendError(res, ErrorCodes.NOT_FOUND, `Table '${table}' not found in this project`, 404)
      return
    }
    // Row-level security on but not forced: its policies would not apply here (lib/api/v1/customer-managed-data.ts).
    const unforced = await unforcedTableRefusal(ctx.projectId, !!ctx.apiKey?.serviceRole, tableName)
    if (unforced) {
      res.status(unforced.status).json({ success: false, error: unforced.message, code: unforced.code })
      return
    }

    // A blocked end-user is answered 403 before anything in the request is read.
    const rls = await resolveRlsIdentity(req, ctx.projectId, ctx.apiKey.serviceRole)
    caller = { anonymous: !rls.isServiceRole && !rls.userId }
    if (refuseIfBlocked(res, rls)) return

    const setCols = Object.keys(data).filter(c => /^[a-z_][a-z0-9_]*$/i.test(c))
    if (setCols.length === 0) {
      sendError(res, ErrorCodes.VALIDATION_ERROR, 'No valid fields to update', 400)
      return
    }

    const types = await columnTypes(ctx.projectId, schemaName, tableName)
    const bound = typedParams(types)
    refusal = bound.context(tableName)
    const setParts = setCols.map(c => `"${c}" = ${bound.bind(c, data[c])}`)

    // WHERE params follow the SET params in the same sequence. Required, as for
    // delete and on the Next route: with none, every row the key can reach was
    // updated (an SDK update() with no filter sends no `where` at all).
    const whereClause = whereSql(where, bound, types)
    if (!whereClause) {
      sendError(res, ErrorCodes.VALIDATION_ERROR, 'A WHERE condition is required for update', 400)
      return
    }

    const sql = `UPDATE "${schemaName}"."${tableName}" SET ${setParts.join(', ')} ${whereClause} RETURNING *`
    const result = await executeWithUserContext<any>(ctx.projectId, rls.userId, rls.isServiceRole, sql, bound.values, rls.role, rls.endUserClaims ?? null)

    if (result.length > 0) {
      const { fireTriggers } = await import('@/lib/services/trigger-service')
      for (const row of result) {
        fireTriggers(ctx.projectId, { type: 'update', table: tableName, data: row }).catch(
          (err: any) => console.warn('[Triggers] fire failed (non-fatal):', err?.message)
        )
      }
    }

    sendSuccess(res, { data: result.length === 1 ? result[0] : result, updated: result.length })
  } catch (error: any) {
    if (sendRefusal(res, error, refusal, caller)) return
    console.error('Database update error:', error)
    sendError(res, ErrorCodes.INTERNAL_ERROR, 'Failed to update data', 500)
  }
}))

// ── POST /api/v1/:projectId/database/delete ────────────────────────────────────

router.post('/:projectId/database/delete', asyncRoute(v1AuthMiddleware), asyncRoute(async (req: Request, res: Response) => {
  const ctx = req.v1Context!
  // A project whose security its migrations manage: service-role keys only (lib/api/v1/customer-managed-data.ts).
  const ownRules = await legacyDataRefusal(ctx.projectId, !!ctx.apiKey?.serviceRole)
  if (ownRules) {
    res.status(ownRules.status).json({ success: false, error: ownRules.message, code: ownRules.code })
    return
  }

  if (!checkPermission(res, ctx, ['write', 'admin'])) return
  if (!checkCapability(res, ctx, '/database')) return

  if (refusedAsOversized(req, res)) return
  const parsed = deleteSchema.safeParse(req.body)
  if (!parsed.success) {
    sendError(res, ErrorCodes.VALIDATION_ERROR, 'Request validation failed', 400, {
      fields: parsed.error.flatten().fieldErrors,
    })
    return
  }

  const { table, where } = parsed.data
  const tableName = table.toLowerCase()
  const schemaName = `workspace_${ctx.projectId}`
  // What was bound, so a refusal can name its column.
  let refusal: QueryContext | undefined
  // Who asked, so a write the table's rules refuse answers 401 or 403.
  let caller: DataCaller | undefined

  try {
    // Catalog-truth existence gate (single source of truth). Servable iff the
    // table physically exists and is exposed — no prisma.table metadata record
    // required, so a freshly-created table works instantly and a dropped one
    // stops instantly. Was: prisma.table.findFirst (a metadata copy that drifts).
    if (!(await workspaceTableExists(ctx.projectId, tableName))) {
      sendError(res, ErrorCodes.NOT_FOUND, `Table '${table}' not found in this project`, 404)
      return
    }
    // Row-level security on but not forced: its policies would not apply here (lib/api/v1/customer-managed-data.ts).
    const unforced = await unforcedTableRefusal(ctx.projectId, !!ctx.apiKey?.serviceRole, tableName)
    if (unforced) {
      res.status(unforced.status).json({ success: false, error: unforced.message, code: unforced.code })
      return
    }

    // A blocked end-user is answered 403 before anything in the request is read.
    const rls = await resolveRlsIdentity(req, ctx.projectId, ctx.apiKey.serviceRole)
    caller = { anonymous: !rls.isServiceRole && !rls.userId }
    if (refuseIfBlocked(res, rls)) return

    const types = await columnTypes(ctx.projectId, schemaName, tableName)
    const bound = typedParams(types)
    refusal = bound.context(tableName)
    const whereClause = whereSql(where, bound, types)

    if (!whereClause) {
      sendError(res, ErrorCodes.VALIDATION_ERROR, 'A WHERE condition is required for delete', 400)
      return
    }

    const db = await workspaceRawClient(ctx.projectId)
    const softColumns = await db.$queryRawUnsafe<{ column_name: string }[]>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 AND column_name IN ('deleted_at', 'updatedAt')`,
      schemaName, tableName,
    ).then(r => new Set(r.map(c => c.column_name))).catch(() => new Set<string>())
    const hasSoftDelete = softColumns.has('deleted_at')

    let result: any[]
    if (hasSoftDelete) {
      const touch = softColumns.has('updatedAt') ? ', "updatedAt" = NOW()' : ''
      const softSql = `UPDATE "${schemaName}"."${tableName}"
                       SET deleted_at = NOW()${touch}
                       ${whereClause} AND deleted_at IS NULL RETURNING *`
      result = await executeWithUserContext<any>(ctx.projectId, rls.userId, rls.isServiceRole, softSql, bound.values, rls.role, rls.endUserClaims ?? null)
    } else {
      const hardSql = `DELETE FROM "${schemaName}"."${tableName}" ${whereClause} RETURNING *`
      result = await executeWithUserContext<any>(ctx.projectId, rls.userId, rls.isServiceRole, hardSql, bound.values, rls.role, rls.endUserClaims ?? null)
    }

    if (result.length > 0) {
      const { fireTriggers } = await import('@/lib/services/trigger-service')
      for (const row of result) {
        fireTriggers(ctx.projectId, { type: 'delete', table: tableName, data: row }).catch(
          (err: any) => console.warn('[Triggers] fire failed (non-fatal):', err?.message)
        )
      }
    }

    sendSuccess(res, { success: true, deleted: result.length })
  } catch (error: any) {
    if (sendRefusal(res, error, refusal, caller)) return
    console.error('Database delete error:', error)
    sendError(res, ErrorCodes.INTERNAL_ERROR, 'Failed to delete data', 500)
  }
}))

export default router

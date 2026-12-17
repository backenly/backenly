/**
 * /v1/{projectId}/rpc/{fn}: a project's own PostgreSQL function, through
 * PostgREST's /rpc (lib/postgrest/rpc.ts says who may call what, and why a call
 * is never sent twice).
 *
 * Dispatched from the dynamic route after it has authenticated the key and the
 * end user (server/routes/dynamic.ts), as /db is, so the same identity, rate
 * limits, serving gate and usage logging apply exactly once. The function runs
 * as the caller: the internal token carries the role and the verified claims
 * (lib/postgrest/gateway.ts, internalClaimsFor), and PostgREST runs each call
 * in one transaction.
 */

import type { Request, Response } from 'express'
import { buildUpstreamHeaders, internalClaimsFor, mintInternalToken, profileForBranchSchema } from '@/lib/postgrest/gateway'
import { REQUEST_ID_HEADER, resolveRequestId } from '@/lib/observability/request-trace'
import { ensureSchemaRegistered } from '@/lib/postgrest/registration'
import { isSchemaCacheRefusal, retrySchemaCacheRefusals, SCHEMA_CACHE_RETRY_AFTER_SECONDS } from '@/lib/postgrest/schema-cache-retry'
import { isRegionError, projectPostgrest, workspaceRawClient } from '@/lib/data-plane/regional'
import {
  argumentsGiven,
  RPC_DISABLED_CODE,
  RPC_DISABLED_MESSAGE,
  rpcAllowed,
  rpcNameRefusal,
  rpcPermission,
  rpcUpstreamUrl,
  sanitizeRpcError,
} from '@/lib/postgrest/rpc'
import { dataAnswerType } from '@/lib/security/data-answers'
import { SCHEMA_CACHE_RETRY_DELAY_MS, UPSTREAM_TIMEOUT_MS, type PostgrestCallerContext } from './postgrest-handler'

async function functionExists(projectId: string, schema: string, fn: string): Promise<boolean> {
  // The catalog of the project's database, in its region.
  const db = await workspaceRawClient(projectId)
  const rows = await db.$queryRawUnsafe<Array<{ present: boolean }>>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = $1 AND p.proname = $2
     ) AS present`,
    schema,
    fn,
  )
  return rows[0]?.present === true
}

const codeOf = (text: string): string | null => {
  try {
    const parsed = JSON.parse(text) as { code?: unknown } | null
    return parsed && typeof parsed.code === 'string' ? parsed.code : null
  } catch {
    return null
  }
}

/**
 * Call the function and answer in PostgREST's own shape: the result as the
 * function returns it (a value, a row, rows, or nothing), an error as code,
 * message, details and hint (sanitizeRpcError).
 */
export async function handleRpcViaPostgrest(
  req: Request,
  res: Response,
  fn: string,
  ctx: PostgrestCallerContext,
): Promise<void> {
  const requestId = resolveRequestId(req.headers['x-request-id'] ?? req.headers[REQUEST_ID_HEADER])
  res.setHeader(REQUEST_ID_HEADER, requestId)
  const send = (status: number, body: Record<string, unknown>) => {
    res.status(status).json(status >= 400 ? { ...body, requestId } : body)
  }

  const refusal = rpcNameRefusal(fn)
  if (refusal) return send(refusal.status, refusal.body)
  if (!(await rpcAllowed(ctx.projectId))) return send(404, { error: RPC_DISABLED_MESSAGE, code: RPC_DISABLED_CODE })

  const method = req.method.toUpperCase()
  if (method !== 'POST' && method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'POST, GET, HEAD')
    return send(405, { error: 'Call a function with POST, or with GET when it only reads.', code: 'METHOD_NOT_ALLOWED' })
  }

  const postgrest = await projectPostgrest(ctx.projectId)
  if (!postgrest) return send(503, { error: 'Data plane unavailable', code: 'UPSTREAM_UNAVAILABLE' })
  const { url: baseUrl, jwtSecret: secret, database } = postgrest
  const schema = profileForBranchSchema(ctx.projectId, ctx.branchSchema)

  // The caller's query string goes with the call (a GET call's arguments, or
  // filters on a function that returns rows), never a key sent in it.
  const rawQuery = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?') + 1) : ''
  const query = new URLSearchParams(rawQuery)
  query.delete('apiKey')
  query.delete('api_key')

  const claims = internalClaimsFor({
    projectId: ctx.projectId,
    endUserId: ctx.endUserId,
    endUser: ctx.endUser ?? null,
    serviceRole: ctx.isServiceRole,
    database,
  })
  // EXECUTE, for the role this call runs as, before it is sent (rpcPermission).
  try {
    const given = argumentsGiven(method, query, req.body)
    const may = await rpcPermission(await workspaceRawClient(ctx.projectId), schema, fn, claims.role, given, method === 'POST')
    if (may !== 'allowed') {
      const answer =
        may === 'refused'
          ? sanitizeRpcError(claims.role === 'anon' ? 401 : 403, { code: '42501' }, fn)
          : sanitizeRpcError(404, { code: 'PGRST202' }, fn)
      return send(answer.status, answer.body)
    }
  } catch (err) {
    // Not known is not allowed. Nothing was sent, so it is safe to ask again.
    if (isRegionError(err)) throw err
    console.error('[rpc] %s/%s: who may run it could not be read:', ctx.projectId, fn, err instanceof Error ? err.message : err)
    return send(503, { error: 'The data plane could not check this call. Retry shortly.', code: 'DATA_PLANE_UNAVAILABLE' })
  }

  let url: string
  let body: string | undefined
  let headers: Record<string, string>
  try {
    const token = mintInternalToken(claims, secret)
    url = rpcUpstreamUrl(baseUrl, fn, query.toString())
    headers = buildUpstreamHeaders(req.headers as Record<string, string>, {
      projectId: ctx.projectId,
      internalToken: token,
      method,
      branchSchema: ctx.branchSchema,
    })
    if (method === 'POST') {
      body = JSON.stringify(req.body && typeof req.body === 'object' ? req.body : {})
      headers['content-type'] = 'application/json'
    }
  } catch (err) {
    console.error('[rpc] %s/%s could not be built:', ctx.projectId, fn, err instanceof Error ? err.message : err)
    return send(500, { error: 'Internal server error', code: 'INTERNAL_ERROR' })
  }

  const call = async (): Promise<{ upstream: globalThis.Response; text: string }> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
    try {
      const reply = await fetch(url, { method, headers, body, signal: controller.signal })
      return { upstream: reply, text: method === 'HEAD' ? '' : await reply.text() }
    } finally {
      clearTimeout(timer)
    }
  }

  let upstream: globalThis.Response
  let text: string
  try {
    ;({ upstream, text } = await call())
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError'
    console.error('[rpc] %s/%s failed:', ctx.projectId, fn, err instanceof Error ? err.message : err)
    // Never sent again: the call may have reached the database before its answer was lost.
    return send(aborted ? 504 : 502, {
      error: aborted ? 'The database did not respond in time' : 'Data plane unavailable',
      code: aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
    })
  }

  try {
    // Refused before it ran (lib/postgrest/schema-cache-retry.ts): safe to send again.
    ;({ upstream, text } = await retrySchemaCacheRefusals({ upstream, text }, call, `rpc ${ctx.projectId}/${fn}`))
    // A function created a moment ago that PostgREST's cache has not caught
    // up with: nothing ran. Sent once more when the catalog has it.
    if (!upstream.ok && codeOf(text) === 'PGRST202' && (await functionExists(ctx.projectId, schema, fn))) {
      await new Promise((resolve) => setTimeout(resolve, SCHEMA_CACHE_RETRY_DELAY_MS))
      ;({ upstream, text } = await call())
    }
    // The schema was never registered: repaired once, as for tables, then sent again.
    if (!upstream.ok && codeOf(text) === 'PGRST106') {
      const repair = await ensureSchemaRegistered(ctx.projectId)
      if (repair.registered) ({ upstream, text } = await call())
    }
  } catch (err) {
    // A resend that failed is answered as the refusal before it was.
    console.error('[rpc] %s/%s resend failed:', ctx.projectId, fn, err instanceof Error ? err.message : err)
  }

  if (!upstream.ok) {
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    // PostgreSQL's words can name the schema and other functions: a server
    // fault's full text goes to the log, the caller gets the sanitized form.
    if (upstream.status >= 500) console.error('[rpc] upstream %d for %s:', upstream.status, fn, text.slice(0, 500))
    if (isSchemaCacheRefusal({ upstream, text })) res.setHeader('Retry-After', String(SCHEMA_CACHE_RETRY_AFTER_SECONDS))
    const mapped = sanitizeRpcError(upstream.status, parsed, fn)
    return send(mapped.status, mapped.body)
  }

  // The result as PostgREST gave it.
  const range = upstream.headers.get('content-range')
  if (range) res.setHeader('Content-Range', range)
  res.status(upstream.status)
  if (upstream.status === 204 || method === 'HEAD' || !text) {
    res.end()
    return
  }
  res.type(dataAnswerType(upstream.headers.get('content-type') ?? 'application/json'))
  res.send(text)
}

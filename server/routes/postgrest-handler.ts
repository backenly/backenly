/**
 * PHASE 3 — serve a project's CRUD from PostgREST while keeping Backenly's
 * public contract byte-for-byte.
 *
 * Slotted INTO the existing dynamic route rather than mounted ahead of it, so
 * authentication, rate limiting and usage logging keep running exactly once and
 * exactly as before. Only the execution step changes. A separate mount would
 * have duplicated the auth chain, and two copies of an auth chain drift.
 *
 * Everything this module adds back — exposure checks, the soft-delete
 * predicate, the response envelope — exists because PostgREST does not have it.
 * See lib/postgrest/translate.ts and lib/postgrest/exposure.ts for why each one
 * is load-bearing rather than cosmetic.
 */

import type { Request, Response } from 'express'
import {
  buildUpstreamHeaders,
  internalClaimsFor,
  type VerifiedEndUser,
  mintInternalToken,
  profileForProject,
  profileForBranchSchema,
  upstreamUrl,
} from '@/lib/postgrest/gateway'
import {
  classifyRequestOutcome,
  resolveRequestId,
  REQUEST_ID_HEADER,
  LAYER_HEADER,
} from '@/lib/observability/request-trace'
import {
  decodeTokenTiming,
  isPgrst303,
  logPgrstClockDiagnostic,
} from '@/lib/observability/pgrst-clock-diagnostic'
import {
  dbPagingRefusal,
  toApiError,
  toListEnvelope,
  toRecordEnvelope,
  translateReadQuery,
  v2GrammarIn,
  wantsExactCount,
} from '@/lib/postgrest/translate'
import { checkExposure, operationFor, tableHasIdColumn, tableHasSoftDelete } from '@/lib/postgrest/exposure'
import { ensureSchemaRegistered } from '@/lib/postgrest/registration'
import { v1TableDeprecationHeaders } from '@/lib/api/v1/deprecation'
import {
  isSchemaCacheRefusal,
  retrySchemaCacheRefusals,
  SCHEMA_CACHE_RETRY_AFTER_SECONDS,
} from '@/lib/postgrest/schema-cache-retry'
import { projectPostgrest, workspaceRawClient } from '@/lib/data-plane/regional'

export interface PostgrestCallerContext {
  projectId: string
  endUserId?: string
  /** What the runtime verified about that end user: address, role, session (lib/postgrest/gateway.ts). */
  endUser?: VerifiedEndUser | null
  isServiceRole?: boolean
  /**
   * Branch schema to serve instead of main, resolved from the API key during
   * authentication. Undefined means main.
   *
   * It arrives here already validated by getProjectIdFromAuth and is validated
   * AGAIN by profileForBranchSchema below. That is deliberate duplication: this
   * value becomes the Accept-Profile header, and a header that selects a
   * PostgreSQL schema is the one input in this file that must never be trusted
   * from a caller, however trustworthy the caller looks.
   */
  branchSchema?: string
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Does this table have row-level security enabled?
 *
 * Needed only to tell an empty list that is CORRECT (an authenticated user with
 * no rows) from one that is a silent auth failure (no identity, so RLS matched
 * nothing). Without it the diagnosis would either be absent or fire on every
 * genuinely empty table, and a warning that cries wolf is worse than none.
 *
 * Cached briefly and failing to `false`: this runs on the success path of every
 * list request, so it must never add a round trip per request and must never
 * turn a working response into an error. Guessing `false` when unknown means we
 * stay quiet rather than accuse the auth layer without evidence.
 */
const rlsCache = new Map<string, { value: boolean; expires: number }>()
const RLS_CACHE_TTL_MS = 30_000

async function tableHasRls(projectId: string, schema: string, table: string): Promise<boolean> {
  const key = `${schema}.${table}`
  const hit = rlsCache.get(key)
  if (hit && hit.expires > Date.now()) return hit.value
  try {
    // The project's database, in its region. Inside the try on purpose: this
    // only words a warning on a response PostgREST already served, and must
    // never turn it into an error.
    const db = await workspaceRawClient(projectId)
    const rows = await db.$queryRawUnsafe<Array<{ enabled: boolean }>>(
      `SELECT c.relrowsecurity AS enabled
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = $1
        WHERE c.relname = $2`,
      schema,
      table,
    )
    const value = Boolean(rows[0]?.enabled)
    rlsCache.set(key, { value, expires: Date.now() + RLS_CACHE_TTL_MS })
    return value
  } catch {
    return false
  }
}

/**
 * Is this PostgREST telling us the schema is not in its exposed list?
 *
 * Matched on the CODE, not the message. PostgREST's wording for PGRST106
 * enumerates every exposed schema — i.e. every other tenant's id — so the
 * message must never be inspected loosely, echoed, or logged at a level that
 * reaches a response body. See `stripUpstreamError` in translate.ts.
 */
function isInvalidSchemaError(parsed: unknown): boolean {
  const b = (parsed ?? {}) as Record<string, unknown>
  return b.code === 'PGRST106'
}

function isMissingTableError(parsed: unknown): boolean {
  const b = (parsed ?? {}) as Record<string, unknown>
  return b.code === 'PGRST205'
}

/** The wait before resending a request PostgREST refused because its cache had not caught up with new DDL. */
export const SCHEMA_CACHE_RETRY_DELAY_MS = 1_000

async function tableExists(projectId: string, schema: string, table: string): Promise<boolean> {
  // The catalog of the project's database, in its region.
  const db = await workspaceRawClient(projectId)
  const rows = await db.$queryRawUnsafe<Array<{ present: boolean }>>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
     ) AS present`,
    schema,
    table,
  )
  return rows[0]?.present === true
}

/**
 * Upstream timeout. Without one, a stalled PostgREST holds Express sockets open
 * until the client gives up, and a single slow query turns into exhaustion of
 * the whole runtime's connection capacity.
 */
export const UPSTREAM_TIMEOUT_MS = 15_000

/**
 * Handle `[table]` or `[table, id]` against PostgREST.
 *
 * Returns false when the path is not plain CRUD (search, bulk, sub-resources).
 * There is no second engine behind this any more — the caller in dynamic.ts
 * turns a false into an explicit 404 pointing at /api/v2. Returning false means
 * "no data-plane route exists for this shape", NOT "someone else will serve it".
 */
export async function handleViaPostgrest(
  req: Request,
  res: Response,
  path: string[],
  ctx: PostgrestCallerContext,
): Promise<boolean> {
  if (path.length === 0 || path.length > 2) return false

  const [table, maybeId] = path
  // A second segment that is not a UUID or a whole number is not a row id. A
  // read, update or delete of one is answered 400 INVALID_ID below, once the
  // table is known to be exposed (production audit 2026-12-05, D11: it was
  // "No data-plane route…"). A POST there, such as /bulk, is no route at all.
  const notAnId = path.length === 2 && !UUID_RE.test(maybeId) && !/^\d+$/.test(maybeId)
  if (notAnId && req.method.toUpperCase() === 'POST') return false

  const recordId = path.length === 2 ? maybeId : undefined
  const operation = operationFor(req.method, recordId !== undefined)
  if (!operation) return false
  // PUT is the same partial update as PATCH here, as the API documents. Sent
  // through as PUT, PostgREST read it as its own full-row upsert and refused
  // every one of them with 405 (found by fuzzing the data API). HEAD is read
  // upstream as the GET it stands for, so a row that exists is not answered
  // 404 for want of a body; Express sends no body for HEAD.
  const method = operation === 'update' ? 'PATCH' : req.method.toUpperCase() === 'HEAD' ? 'GET' : req.method

  // The PostgREST serving the project's region. Without one, the request
  // falls through to the legacy handler, which also runs in the project's
  // region; it is never sent to another region's PostgREST. A project with a
  // database of its own is served by its own PostgREST on the region's host;
  // without one configured it is refused (a 503 from projectPostgrest), never
  // sent to the region's shared one.
  const postgrest = await projectPostgrest(ctx.projectId)
  if (!postgrest) return false
  const { url: baseUrl, jwtSecret: secret, database } = postgrest

  // One id for this request, echoed to the caller and printed in our own logs,
  // so "it failed at 14:03" becomes a single lookup instead of a search across
  // the app's logs, the host's dashboard and Postgres.
  const requestId = resolveRequestId(req.headers['x-request-id'] ?? req.headers[REQUEST_ID_HEADER])

  /**
   * Answer, with the layer attribution attached.
   *
   * Every exit from this handler goes through here so a response can never be
   * sent without it. Routing each `res.json` individually is how one path ends
   * up untraced, and the untraced one is always the rare failure nobody could
   * reproduce.
   */
  const answer = (
    status: number,
    body: Record<string, unknown>,
    facts: Partial<Parameters<typeof classifyRequestOutcome>[0]> = {},
  ): true => {
    const outcome = classifyRequestOutcome({
      status,
      endUserIdentityPresent: Boolean(ctx.endUserId),
      serviceRole: Boolean(ctx.isServiceRole),
      table,
      ...facts,
    })
    res.setHeader(REQUEST_ID_HEADER, requestId)
    res.setHeader(LAYER_HEADER, outcome.layer)
    // v1's table CRUD is deprecated on every path that reaches it, the legacy
    // ones without /db included: /api/v2 serves the same table
    // (lib/api/v1/deprecation.ts).
    for (const [name, value] of Object.entries(v1TableDeprecationHeaders(ctx.projectId, table, recordId))) {
      res.setHeader(name, value)
    }
    const enriched =
      status >= 400 || outcome.silentFailure
        ? {
            ...body,
            requestId,
            layer: outcome.layer,
            diagnosis: outcome.explanation,
          }
        : body
    res.status(status).json(enriched)
    return true
  }

  // Authorization gate the legacy executor performed implicitly via
  // ApiDefinition lookup. Runs BEFORE anything is forwarded upstream.
  const exposure = await checkExposure(ctx.projectId, table, operation)
  if (!exposure.allowed) {
    return answer(exposure.status ?? 404, { error: exposure.error, code: exposure.code })
  }

  if (notAnId) {
    const shown = maybeId.length > 100 ? `${maybeId.slice(0, 100)}…` : maybeId
    return answer(400, {
      error:
        `"${shown}" is not a row id. /db/${table}/{id} takes the row's id, a UUID or a whole number; ` +
        `to find rows by another column, filter the list: /db/${table}?<column>=<value>.`,
      code: 'INVALID_ID',
    })
  }

  // /db reads filter by equality; /api/v2's grammar would be read as data and
  // answer a wrong 200, so it is refused with the request that would work.
  if (operation === 'list' || operation === 'get') {
    const refusal = v2GrammarIn(req.query as Record<string, string | string[] | undefined>, { projectId: ctx.projectId, table })
    if (refusal) return answer(400, { error: refusal, code: 'UNSUPPORTED_QUERY' })
  }
  // page counts from 1, and a cursor continues only a list in id order.
  if (operation === 'list') {
    const refusal = dbPagingRefusal(req.query as Record<string, unknown>)
    if (refusal) return answer(400, { error: refusal, code: 'UNSUPPORTED_QUERY' })
  }

  // Throws rather than falling back to main if the branch does not belong to
  // this project. Silently serving main to a credential the owner scoped to a
  // branch is worse than an error: staging writes would land in production and
  // every request would report success.
  const schema = profileForBranchSchema(ctx.projectId, ctx.branchSchema)

  let upstream: globalThis.Response
  let limit = 0
  let offset = 0
  // The list continues after a cursor: no count is run for it, and its total
  // is not known (toListEnvelope).
  let cursorPage = false
  // A list counts its rows only when the caller asks (wantsExactCount); it
  // always reads one row past the page, so hasMore is exact either way.
  const exactCount =
    operation === 'list' &&
    wantsExactCount(req.query as Record<string, string | string[] | undefined>, req.headers.prefer)
  // Hoisted so the PGRST106 self-heal below can replay the identical request
  // after repairing the registration, rather than rebuilding it and risking a
  // retry that differs from what originally failed.
  let url = ''
  let body: string | undefined
  let headers: Record<string, string> = {}
  // Only the token's timing integers are retained, decoded at mint time. The
  // JWT itself stays scoped to the block that builds the request, so no
  // credential is reachable from the error path below.
  let mintedTiming: ReturnType<typeof decodeTokenTiming> | null = null
  // Whether the table soft-deletes, for the hint on a read that found no row.
  let softDeletes = false

  try {
    const token = mintInternalToken(
      internalClaimsFor({
        projectId: ctx.projectId,
        endUserId: ctx.endUserId,
        endUser: ctx.endUser ?? null,
        serviceRole: ctx.isServiceRole,
        // Only for a database of its own; absent, the claims are as they always were.
        database,
      }),
      secret,
    )
    mintedTiming = decodeTokenTiming(token)

    if (operation === 'list' || operation === 'get') {
      const hasSoftDelete = await tableHasSoftDelete(ctx.projectId, schema, table)
      softDeletes = hasSoftDelete
      const translated = translateReadQuery({
        query: req.query as Record<string, string | string[] | undefined>,
        hasSoftDelete,
        recordId,
        extraRow: operation === 'list',
        // A list with no sort is read in id order, which a cursor continues.
        defaultOrder: operation === 'list' && (await tableHasIdColumn(ctx.projectId, schema, table)),
      })
      limit = translated.limit
      offset = translated.offset
      cursorPage = translated.cursor
      url = upstreamUrl(baseUrl, table, translated.search)
    } else if (operation === 'create') {
      url = upstreamUrl(baseUrl, table, '')
      body = JSON.stringify(req.body ?? {})
    } else {
      // update / delete are always id-scoped here. The predicate is built from
      // the validated record id only — never from caller-supplied filters, so a
      // crafted query string cannot widen a single-row update into a table-wide
      // one. RLS still applies on top of this.
      const hasSoftDelete = await tableHasSoftDelete(ctx.projectId, schema, table)
      const translated = translateReadQuery({
        query: {},
        hasSoftDelete,
        recordId,
      })
      url = upstreamUrl(baseUrl, table, translated.search)
      if (operation === 'update') body = JSON.stringify(req.body ?? {})
    }

    headers = buildUpstreamHeaders(req.headers as Record<string, string>, {
      projectId: ctx.projectId,
      internalToken: token,
      method,
      branchSchema: ctx.branchSchema,
    })
    headers['content-type'] = 'application/json'
    // `count=exact` populates Content-Range with the total, and is sent only
    // when the caller asked for one: counting runs the filtered query a second
    // time. `return=representation` makes writes echo the row the way the old
    // executor did.
    if (operation === 'list') {
      if (exactCount && !cursorPage) headers['prefer'] = 'count=exact'
      else delete headers['prefer']
    } else {
      headers['prefer'] = 'return=representation'
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
    try {
      upstream = await fetch(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError'
    console.error(
      `[postgrest] ${req.method} ${ctx.projectId}/${table} failed:`,
      err instanceof Error ? err.message : err,
    )
    return answer(
      aborted ? 504 : 502,
      {
        error: aborted ? 'The database did not respond in time' : 'Data plane unavailable',
        code: aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
      },
      { upstreamUnreachable: true },
    )
  }

  let text = await upstream.text()

  // PGRST002: PostgREST's schema cache is empty while a failed reload is
  // retried, and it refuses the request before running it. The identical
  // request (same url, method, headers and body string) is sent again for
  // about 2 s, so a reload that recovers within it never reaches the caller.
  ;({ upstream, text } = await retrySchemaCacheRefusals(
    { upstream, text },
    async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
      try {
        const again = await fetch(url, { method, headers, body, signal: controller.signal })
        return { upstream: again, text: await again.text() }
      } finally {
        clearTimeout(timer)
      }
    },
    `${req.method} ${ctx.projectId}/${table}`,
  ))

  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }

  // PGRST205 also means a genuinely missing table. Check the catalog before
  // waiting for the DDL-triggered cache reload; the first request was not run.
  let staleCache = false
  let catalogUnavailable = false
  if (!upstream.ok && isMissingTableError(parsed)) {
    try {
      staleCache = await tableExists(ctx.projectId, schema, table)
    } catch (err) {
      catalogUnavailable = true
      console.error('[postgrest] Could not check table after PGRST205:', err)
    }
    if (staleCache) {
      await new Promise(resolve => setTimeout(resolve, SCHEMA_CACHE_RETRY_DELAY_MS))
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
        try {
          const replayed = await fetch(url, { method, headers, body, signal: controller.signal })
          const replayedText = await replayed.text()
          upstream = replayed
          text = replayedText
          try { parsed = JSON.parse(text) } catch { parsed = null }
        } finally {
          clearTimeout(timer)
        }
      } catch (err) {
        console.error('[postgrest] Replay after PGRST205 failed:', err)
      }
    }
  }

  // ── PGRST106 self-heal ──────────────────────────────────────────────────────
  //
  // "Invalid schema: workspace_<id>" means PostgREST was never told this
  // project's schema exists. It is not a client error and no amount of retrying
  // by the caller fixes it — the whole data plane is dead for that project until
  // something registers the schema.
  //
  // For most of 2026 nothing did. `backenly_pgrst_register_schema()` was called
  // by the cutover script and by no application code at all, so every project
  // created afterwards was born with a dead `/db/*` plane. It presented as a 406
  // on every table, including tables that do not exist, while `/auth/*` and
  // `/fn/*` kept working — which reads exactly like a bug in the caller's own
  // code, and was reported as one after a user rebuilt their entire data layer
  // on HTTP functions to get around it.
  //
  // Registration is now wired into every schema-creation path and enforced by an
  // event trigger. This repairs it anyway, on the first request, because a fault
  // whose blast radius is "one tenant's entire backend" should not need any of
  // those to have been done right. One attempt only: if registration does not
  // fix it, the cause is elsewhere and a retry loop would just turn a clear
  // failure into a slow one.
  if (!upstream.ok && isInvalidSchemaError(parsed)) {
    console.warn(
      `[postgrest] PGRST106 for ${ctx.projectId} — schema was never registered. Repairing.`,
    )
    const repair = await ensureSchemaRegistered(ctx.projectId)
    if (repair.registered) {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
        try {
          upstream = await fetch(url, { method, headers, body, signal: controller.signal })
        } finally {
          clearTimeout(timer)
        }
        text = await upstream.text()
        parsed = null
        if (text) {
          try { parsed = JSON.parse(text) } catch { parsed = null }
        }
        console.warn(
          `[postgrest] Registered ${repair.schema}; replayed request → ${upstream.status}.`,
        )
      } catch (err) {
        console.error(
          `[postgrest] Replay after registering ${repair.schema} failed:`,
          err instanceof Error ? err.message : err,
        )
      }
    }
  }

  if (!upstream.ok) {
    if (catalogUnavailable) {
      return answer(503, {
        error: 'The data plane could not confirm this table. Retry shortly.',
        code: 'DATA_PLANE_UNAVAILABLE',
      })
    }
    if (staleCache && isMissingTableError(parsed)) {
      return answer(503, {
        error: 'The table exists, but the data plane has not loaded it yet. Retry shortly.',
        code: 'DATA_PLANE_UNAVAILABLE',
      }, { upstreamCode: 'PGRST205' })
    }
    // PostgREST's own message can name roles, policies and constraint bodies.
    // The full text goes to the log; the caller gets the sanitised mapping.
    console.error(`[postgrest] upstream ${upstream.status} for ${table}:`, text.slice(0, 500))
    const mapped = toApiError(upstream.status, parsed, table)
    // Still refused after the retries above: tell the caller when to try again.
    if (isSchemaCacheRefusal({ upstream, text })) {
      res.setHeader('Retry-After', String(SCHEMA_CACHE_RETRY_AFTER_SECONDS))
    }
    // The upstream CODE is passed through to the classifier (not to the caller):
    // PGRST106 is a platform fault. PGRST205 is only one when the catalog
    // confirms the table exists; genuine misses must keep their 404 diagnosis.
    const upstreamCode =
      parsed && typeof parsed === 'object' && typeof (parsed as any).code === 'string'
        ? (parsed as any).code
        : null
    // PGRST303 means PostgREST rejected our token's issue time. Record the
    // timing numbers from this request so a clock disagreement can be told
    // apart from a token-construction fault; they are unrecoverable afterwards.
    // Server-side log only — nothing here reaches the caller, and it cannot throw.
    if (isPgrst303(upstreamCode)) {
      // Guarded here as well as inside the helper. The helper's own catch is
      // the first line of defence; this one makes "observability cannot alter
      // the response" a property of the call site rather than a promise the
      // helper has to keep forever.
      try {
        logPgrstClockDiagnostic({
          requestId,
          table,
          timing: mintedTiming,
          remoteAddress: req.socket?.remoteAddress ?? null,
        })
      } catch {
        /* never let a diagnostic change what the caller receives */
      }
    }
    return answer(mapped.status, mapped.body as unknown as Record<string, unknown>, {
      upstreamCode: upstreamCode === 'PGRST205' ? null : upstreamCode,
    })
  }

  const rows = Array.isArray(parsed) ? parsed : parsed == null ? [] : [parsed]

  switch (operation) {
    case 'list': {
      // The one response that can be wrong while looking perfect. An empty list
      // from an RLS-protected table, requested without an end-user token, is
      // reported with a diagnosis naming the auth layer — see
      // classifyRequestOutcome. A genuinely empty table for an authenticated
      // caller passes through untouched.
      const envelope = toListEnvelope(rows, upstream.headers.get('content-range'), limit, offset, { extraRow: true, cursor: cursorPage })
      return answer(200, envelope as unknown as Record<string, unknown>, {
        rowCount: envelope.data.length,
        tableHasRls: await tableHasRls(ctx.projectId, schema, table),
      })
    }

    case 'get':
      if (rows.length === 0) {
        const includesDeleted = (req.query as Record<string, unknown> | undefined)?.include_deleted === 'true'
        return answer(
          404,
          {
            error: 'Record not found',
            code: 'NOT_FOUND',
            ...(softDeletes && !includesDeleted
              ? { hint: 'Rows with a deleted_at time are left out unless the request asks for include_deleted=true.' }
              : {}),
          },
          { missingRow: true },
        )
      }
      return answer(200, toRecordEnvelope(rows[0], 'fetched') as Record<string, unknown>)

    case 'create':
      return answer(
        201,
        toRecordEnvelope(rows.length === 1 ? rows[0] : rows, 'created') as Record<string, unknown>,
      )

    case 'update':
      if (rows.length === 0) {
        // PostgREST cannot distinguish "no such row" from "RLS hid it", and
        // neither can this layer. 404 is correct for both and leaks less.
        return answer(404, { error: 'Record not found', code: 'NOT_FOUND' }, { missingRow: true })
      }
      return answer(200, toRecordEnvelope(rows[0], 'updated') as Record<string, unknown>)

    case 'delete':
      if (rows.length === 0) {
        return answer(404, { error: 'Record not found', code: 'NOT_FOUND' }, { missingRow: true })
      }
      return answer(200, { message: 'Record deleted successfully', data: rows[0] })
  }

  return false
}

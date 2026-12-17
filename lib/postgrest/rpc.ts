/**
 * A PROJECT'S OWN POSTGRESQL FUNCTIONS, CALLED OVER HTTP
 * =====================================================
 *
 *   POST /v1/{projectId}/rpc/{fn}   { ...arguments }   runs fn, as Supabase's rpc() does
 *   GET  /v1/{projectId}/rpc/{fn}?arg=value             for a STABLE or IMMUTABLE fn
 *
 * Forwarded to PostgREST's /rpc/{fn} with the caller's identity in the internal
 * token (lib/postgrest/gateway.ts), so the function sees the same claims a
 * policy does (request.jwt.claims: sub, role, user_role, session_id, amr, aal,
 * auth_time), and each call is one transaction: an error anywhere rolls it all
 * back, and a SELECT ... FOR UPDATE inside it holds its lock until it ends.
 *
 * ── Who may call what ────────────────────────────────────────────────────────
 *
 * Off until a project turns it on (Project.rpcEnabled), and on for a project
 * whose security its own migrations manage (lib/security/security-mode.ts),
 * where functions and their EXECUTE grants are the project's own design. A
 * name Backenly's own helpers use (backenly_, bkn_, pgrst_, or a leading
 * underscore) is refused before anything is sent: they live in the same
 * schema. Beyond that, EXECUTE decides, as on Supabase: revoke it from PUBLIC
 * and grant it to `authenticated`, and anonymous callers are refused. Asked of
 * the catalog before every call (executeRefused), and by PostgreSQL after it.
 *
 * ── Never sent twice ─────────────────────────────────────────────────────────
 *
 * A call may change data, so it is resent only when PostgREST refused it
 * before running anything: its schema cache was empty (PGRST002,
 * lib/postgrest/schema-cache-retry.ts), the function was created a moment ago
 * and its cache had not caught up (PGRST202, with the function in the catalog),
 * or the schema was not registered yet (PGRST106).
 */

import { prisma } from '@/lib/db/prisma'
import type { WorkspaceRawClient } from '@/lib/data-plane/regional'
import type { InternalRole } from './gateway'

/** A function name as it can appear in the path: an unquoted PostgreSQL identifier. */
export const RPC_FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/** Prefixes of Backenly's own functions in a project's schema. */
export const RESERVED_FUNCTION_PREFIXES = ['backenly_', 'bkn_', 'pgrst_', '_'] as const

export const RPC_DISABLED_CODE = 'RPC_DISABLED'
export const RPC_DISABLED_MESSAGE =
  'Calling database functions over HTTP is off for this project. Its team turns it on in Settings, under Security.'

export interface RpcRefusal {
  status: number
  body: { error: string; code: string; hint?: string }
}

/** Why this name cannot be called, or null when it may be. */
export function rpcNameRefusal(name: string): RpcRefusal | null {
  if (!RPC_FUNCTION_NAME.test(name)) {
    return {
      status: 400,
      body: { error: `"${name.slice(0, 80)}" is not a function name.`, code: 'INVALID_FUNCTION_NAME' },
    }
  }
  const lower = name.toLowerCase()
  if (RESERVED_FUNCTION_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return {
      status: 403,
      body: {
        error: `"${name}" is one of Backenly's own functions, which are not called over HTTP.`,
        code: 'RESERVED_FUNCTION',
        hint: 'Name your function without a backenly_, bkn_, pgrst_ or leading underscore prefix.',
      },
    }
  }
  return null
}

const allowedCache = new Map<string, { value: boolean; at: number }>()
const ALLOWED_TTL_MS = 5_000

/**
 * Whether the project takes RPC calls: its switch, which turning on
 * customer-managed security also turns on (lib/security/security-mode.ts) and
 * the owner may turn off again. Read for at most five seconds from memory, so
 * a call does not cost a platform read each time; a read that fails is no.
 */
export async function rpcAllowed(projectId: string): Promise<boolean> {
  const hit = allowedCache.get(projectId)
  if (hit && Date.now() - hit.at < ALLOWED_TTL_MS) return hit.value
  let value = false
  try {
    const row = await prisma.project.findUnique({
      where: { id: projectId },
      select: { rpcEnabled: true },
    })
    value = row?.rpcEnabled === true
  } catch {
    value = false
  }
  allowedCache.set(projectId, { value, at: Date.now() })
  return value
}

/** Forget the cached answers: for tests and for the setting's own route. */
export function clearRpcAllowedCache(projectId?: string): void {
  if (projectId) allowedCache.delete(projectId)
  else allowedCache.clear()
}

/**
 * Whether the role may not run the function it is calling, asked of the
 * catalog before the call is sent.
 *
 * PostgreSQL asks too, but for a simple SQL function only when it plans the
 * call: such a function is written into the plan in its own place (inlined),
 * and PostgREST keeps one plan per connection for every caller. What the
 * function reads is still checked against whoever calls it. Asking here holds
 * for every function, whatever has been planned before.
 *
 * `given` is the arguments the call names. Where a name has several functions,
 * the ones those arguments could mean decide, as PostgREST chooses among them
 * by name; when they could mean none, all of them do. A name with no function
 * is not refused here: PostgREST says it is not there.
 */
export async function executeRefused(
  db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>,
  schema: string,
  fn: string,
  role: InternalRole,
  given: readonly string[],
): Promise<boolean> {
  const rows = await db.$queryRawUnsafe<Array<{ names: string[] | null; modes: string[] | null; nargs: number; defaults: number; allowed: boolean }>>(
    `SELECT p.proargnames AS names, p.proargmodes::text[] AS modes, p.pronargs::int AS nargs, p.pronargdefaults::int AS defaults,
            has_function_privilege(r.oid, p.oid, 'EXECUTE') AS allowed
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_roles r ON r.rolname = $3
      WHERE n.nspname = $1 AND p.proname = $2`,
    schema,
    fn,
    role,
  )
  if (rows.length === 0 || rows.every((r) => r.allowed)) return false
  // The names of the arguments a call passes in: every one, or with OUT
  // arguments and returned columns beside them, those marked i, b or v.
  const inputs = rows.map((r) => (r.names ?? []).filter((_, i) => (r.modes ? 'ibv'.includes(r.modes[i]) : i < r.nargs)))
  const known = new Set(inputs.flat())
  const named = given.filter((g) => known.has(g))
  const meant = rows.filter((r, i) => {
    // One argument with no name takes the request's whole body.
    if (r.nargs === 1 && !inputs[i][0]) return true
    return named.every((g) => inputs[i].includes(g)) && inputs[i].slice(0, r.nargs - r.defaults).every((need) => named.includes(need))
  })
  return (meant.length > 0 ? meant : rows).every((r) => !r.allowed)
}

/** PostgREST's URL for the function, the caller's query string kept (a GET call's arguments). */
export function rpcUpstreamUrl(baseUrl: string, fn: string, search: string): string {
  if (!RPC_FUNCTION_NAME.test(fn)) throw new Error(`Invalid function name in runtime path: "${fn}"`)
  const qs = search && search !== '?' ? (search.startsWith('?') ? search : `?${search}`) : ''
  return `${baseUrl.replace(/\/$/, '')}/rpc/${fn}${qs}`
}

/** A project schema's name as PostgreSQL may print it, quoted or not, followed by a dot. */
const SCHEMA_PREFIX = /"?workspace_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:_br_[a-z0-9_]+)?"?\./gi

const withoutSchema = (value: unknown): unknown => (typeof value === 'string' ? value.replace(SCHEMA_PREFIX, '') : value)

/**
 * SQLSTATEs whose words are the function's own: what its author raised, or
 * what its own SQL ran into. Passed through as PostgREST gives them (code,
 * message, details, hint), with the schema's name taken out.
 */
function isFunctionsOwnError(code: string): boolean {
  return (
    /^P000[0-4]$/.test(code) || // RAISE, and PL/pgSQL's own
    /^PT\d{3}$/.test(code) || // PostgREST's status-setting codes
    /^(22|23|40|42)/.test(code) || // data, integrity, rollback (40001, 40P01), the function's SQL
    code === '55P03' || // lock not available (NOWAIT)
    code === '57014' || // statement timeout
    /^PGRST1\d\d$/.test(code) || // the request itself
    code === 'PGRST203' // more than one function matches the arguments
  )
}

/**
 * PostgREST's error for a call, as the caller receives it: the function's own
 * errors with their words, Backenly's internals (schema names, other
 * functions' names, server faults) never.
 */
export function sanitizeRpcError(status: number, body: unknown, fn: string): { status: number; body: Record<string, unknown> } {
  const b = (body ?? {}) as Record<string, unknown>
  const code = typeof b.code === 'string' ? b.code : ''

  if (code === 'PGRST202') {
    // PostgREST's hint names another function of the schema ("Perhaps you meant…").
    return {
      status: 404,
      body: {
        code: 'PGRST202',
        message: `Could not find the function "${fn}" with these arguments in this project.`,
        details: null,
        hint: 'Check the function\'s name and its argument names: a POST sends them as the JSON body\'s keys. A function created a moment ago may need one more try.',
      },
    }
  }
  if (code === 'PGRST106' || code === 'PGRST002') {
    return {
      status: 503,
      body: {
        code: code === 'PGRST106' ? 'DATA_PLANE_PROVISIONING' : 'DATA_PLANE_UNAVAILABLE',
        message:
          code === 'PGRST106'
            ? 'This project\'s data plane is still being provisioned. Retry shortly.'
            : 'The data plane is reloading. Retry in a moment.',
      },
    }
  }
  if (code === '42501') {
    return {
      status: status === 401 ? 401 : 403,
      body: {
        code: '42501',
        message: 'Not authorized to call this function',
        details: null,
        hint:
          status === 401
            ? 'Anonymous callers cannot run it. Send a signed-in user\'s token as X-User-Token, or grant EXECUTE to anon.'
            : null,
      },
    }
  }
  if (code && isFunctionsOwnError(code)) {
    return {
      status: status >= 400 && status < 600 ? status : 400,
      body: {
        code,
        message: withoutSchema(b.message),
        details: withoutSchema(b.details ?? null),
        hint: withoutSchema(b.hint ?? null),
      },
    }
  }
  if (status === 401 || status === 403) {
    return { status, body: { code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', message: 'Not authorized to call this function' } }
  }
  return {
    status: status >= 400 && status < 500 ? status : 500,
    body: {
      code: status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_FAILED',
      message: status >= 500 ? 'Internal server error' : 'The call could not be completed',
    },
  }
}

/**
 * How '@backenly/functions' runs outside Backenly, once configured.
 *
 * Each piece does what Backenly's runtime does for a deployed route module:
 *
 *   lib/services/ai-functions/isolation/function-runner.cjs   the module, db, asService, verifyToken, isAdminRequest
 *   lib/services/ai-functions/rls-aware-db.ts                  the statement that opens each transaction
 *   lib/services/rls-session.ts                                the caller's claims it sets
 *   lib/services/ai-functions/route-module-runner.ts           who the caller is, from the request
 *   lib/auth/end-user-session.ts                               createSession
 *   lib/auth/end-user-sessions.ts                              the session token and its claims
 *
 * (paths in github.com/backenly/backenly). tests/unit/functions-package-matches-the-runtime.spec.ts
 * there holds this file to them, so a change to one that the other does not
 * make fails its CI.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import * as jwt from 'jsonwebtoken'
import type * as Pg from 'pg'
import type { AuthMethod, Db, RequestLike, Session, SessionClaims, TokenClaims } from './index'
import type { Caller, LocalOptions, SignTokenOptions, TokenUser } from './local'

// ─── Configuration ───────────────────────────────────────────────────────────

export const NOT_CONFIGURED_CODE = 'BACKENLY_FUNCTIONS_NOT_CONFIGURED'
export const NOT_CONFIGURED_MESSAGE =
  '@backenly/functions is not configured, so it cannot run here. A deployed function never loads this package: ' +
  "Backenly's runtime hands it its own @backenly/functions. To run one locally, in a test, first call " +
  "configure({ databaseUrl, schema, jwtSecret }) from '@backenly/functions/local'."

/** The projectId claim of tokens signed here when configure names none. */
export const DEFAULT_PROJECT_ID = 'local'

interface Config {
  databaseUrl: string
  schema: string
  jwtSecret: string
  adminKey: string | null
  projectId: string
  log: (line: string) => void
}

let config: Config | null = null
let pool: Pg.Pool | null = null

function current(): Config {
  if (!config) throw Object.assign(new Error(NOT_CONFIGURED_MESSAGE), { code: NOT_CONFIGURED_CODE })
  return config
}

export function configure(options: LocalOptions): void {
  if (!options || typeof options !== 'object') {
    throw new TypeError('configure takes { databaseUrl, schema, jwtSecret, adminKey?, projectId? }')
  }
  const missing = (['databaseUrl', 'schema', 'jwtSecret'] as const).filter((key) => typeof options[key] !== 'string' || options[key] === '')
  if (missing.length > 0) {
    throw new TypeError(`configure needs ${missing.join(', ')}: configure({ databaseUrl, schema, jwtSecret, adminKey?, projectId? })`)
  }
  const previous = pool
  pool = null
  if (previous) previous.end().catch(() => {})
  config = {
    databaseUrl: options.databaseUrl,
    schema: options.schema,
    jwtSecret: options.jwtSecret,
    adminKey: typeof options.adminKey === 'string' && options.adminKey !== '' ? options.adminKey : null,
    projectId: typeof options.projectId === 'string' && options.projectId !== '' ? options.projectId : DEFAULT_PROJECT_ID,
    log: typeof options.log === 'function' ? options.log : () => {},
  }
}

export async function close(): Promise<void> {
  const ending = pool
  pool = null
  if (ending) await ending.end()
}

// ─── Who is calling ──────────────────────────────────────────────────────────

/** The caller a transaction's claims are set for (RlsIdentity in lib/services/rls-session.ts). */
export interface Identity {
  userId: string | null
  isServiceRole: boolean
  userRole?: string
  /** A signed-in end user's address, when their token carries one. */
  email?: string | null
  /** The end user's session, as their token names it; null for a token from before sessions. */
  session?: SessionClaims | null
  /** The end user's token's own issued-at and expiry, in seconds. */
  iat?: number | null
  exp?: number | null
}

export const ANONYMOUS: Identity = Object.freeze({ userId: null, isServiceRole: false })
export const SERVICE_ROLE: Identity = Object.freeze({ userId: null, isServiceRole: true })

const callers = new AsyncLocalStorage<Identity>()

/**
 * request.jwt.claims for the caller (jwtClaimsJson): `sub` only when there is
 * a user, and for a signed-in end user their address, session and token times,
 * the claims a REST request's token carries, so a policy reads them alike.
 */
export function claimsJson(identity: Identity): string {
  const claims: Record<string, unknown> = {
    role: identity.isServiceRole ? 'service_role' : identity.userId ? 'authenticated' : 'anon',
  }
  if (identity.userId) claims.sub = identity.userId
  if (identity.userRole) claims.user_role = identity.userRole
  if (identity.userId && !identity.isServiceRole) {
    if (identity.email) claims.email = identity.email
    if (identity.session) {
      claims.session_id = identity.session.session_id
      claims.amr = identity.session.amr
      claims.aal = identity.session.aal
      claims.auth_time = identity.session.auth_time
    }
    if (typeof identity.iat === 'number') claims.iat = identity.iat
    if (typeof identity.exp === 'number') claims.exp = identity.exp
  }
  return JSON.stringify(claims)
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The session claims of a verified token, or null when it carries none or they are malformed (sessionClaimsOf). */
export function sessionClaimsOf(payload: any): SessionClaims | null {
  if (!payload || typeof payload.session_id !== 'string' || !UUID.test(payload.session_id)) return null
  const amr = Array.isArray(payload.amr)
    ? payload.amr
        .filter((m: any) => m && typeof m.method === 'string' && typeof m.timestamp === 'number')
        .map((m: any) => ({ method: m.method as AuthMethod, timestamp: m.timestamp as number }))
    : []
  if (typeof payload.auth_time !== 'number' || amr.length === 0) return null
  const sub = payload.sub ?? payload.userId
  if (sub === undefined || sub === null || String(sub) === '') return null
  return { sub: String(sub), session_id: payload.session_id, amr, aal: 'aal1', auth_time: payload.auth_time }
}

/** What SESSION_SQL binds after the search path, in its order (rlsSessionParams). */
export function sessionParams(identity: Identity): [string, string, string, string] {
  return [identity.userId ?? '', identity.isServiceRole ? 'true' : 'false', identity.userRole ?? 'user', claimsJson(identity)]
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function readHeader(request: unknown, name: string): string {
  const headers = request && typeof request === 'object' ? (request as { headers?: any }).headers : undefined
  const value = headers && typeof headers.get === 'function' ? headers.get(name) : headers ? headers[name] : undefined
  return typeof value === 'string' ? value : ''
}

/**
 * The end user a verified token that names a project is for, or null when
 * Backenly would not read it as one (resolveEndUserFromToken): another
 * project's, one without a user, a typed token such as a realtime ticket, a
 * preview branch's, or one whose session claims are malformed or name another
 * user (checkEndUserSession refuses those before reading the session's row).
 * A token without session claims is from before sessions.
 */
function endUserIdentity(payload: any, cfg: Config): Identity | null {
  if (payload.projectId !== cfg.projectId || !payload.userId) return null
  if (payload.typ !== undefined) return null
  if ((payload.br ?? null) !== null) return null
  let session: SessionClaims | null = null
  if (payload.session_id !== undefined) {
    session = sessionClaimsOf(payload)
    if (!session || session.sub !== String(payload.userId)) return null
  }
  return {
    userId: String(payload.userId),
    isServiceRole: false,
    userRole: String(payload.role ?? 'user'),
    email: typeof payload.email === 'string' ? payload.email : null,
    session,
    iat: typeof payload.iat === 'number' ? payload.iat : null,
    exp: typeof payload.exp === 'number' ? payload.exp : null,
  }
}

/** A token as Backenly reads the one a request carries: anyone it cannot verify is nobody. */
function identityFromToken(raw: string, cfg: Config): Identity {
  const token = raw.replace(/^Bearer\s+/i, '').trim()
  if (!token) return ANONYMOUS
  let payload: any
  try {
    payload = jwt.verify(token, cfg.jwtSecret, { algorithms: ['HS256'] })
  } catch {
    return ANONYMOUS
  }
  if (!payload || typeof payload !== 'object') return ANONYMOUS
  if (typeof payload.projectId === 'string') return endUserIdentity(payload, cfg) ?? ANONYMOUS
  // A token without a project claim, signed by code that held the secret: its id under any of its historical names.
  const userId = payload.sub ?? payload.userId ?? payload.user_id ?? payload.id ?? null
  if (!userId) return ANONYMOUS
  return { userId: String(userId), isServiceRole: false, userRole: typeof payload.role === 'string' ? payload.role : undefined }
}

/** Who a token reads as, for the test that holds this to the runtime (not exported by the package's entry points). */
export function tokenIdentity(raw: string): Identity {
  return identityFromToken(raw, current())
}

/** The caller a request carries: the admin key in x-admin-key is the service role, else its token's user. */
function identityFromRequest(request: RequestLike, cfg: Config): Identity {
  const adminKey = readHeader(request, 'x-admin-key')
  if (cfg.adminKey && adminKey && safeEqual(adminKey, cfg.adminKey)) return SERVICE_ROLE
  const raw = readHeader(request, 'x-user-token') || readHeader(request, 'authorization')
  return raw ? identityFromToken(raw, cfg) : ANONYMOUS
}

function identityOf(caller: Caller | undefined, cfg: Config): Identity {
  if (caller === null || caller === undefined) return ANONYMOUS
  if (typeof caller === 'string') return identityFromToken(caller, cfg)
  if (typeof caller === 'object') {
    if ('headers' in caller && caller.headers) return identityFromRequest(caller, cfg)
    if ('service' in caller && caller.service === true) return SERVICE_ROLE
    if ('userId' in caller && (typeof caller.userId === 'string' || typeof caller.userId === 'number') && String(caller.userId) !== '') {
      return { userId: String(caller.userId), isServiceRole: false, userRole: caller.role ?? 'user' }
    }
  }
  throw new TypeError('asCaller takes null (anonymous), a token, a request, { userId, role? } or { service: true }')
}

export async function asCaller<R>(caller: Caller, fn: () => Promise<R> | R): Promise<R> {
  const cfg = current()
  if (typeof fn !== 'function') throw new TypeError('asCaller takes the caller and a function: asCaller(caller, async () => { ... })')
  return callers.run(identityOf(caller, cfg), fn)
}

// ─── The database ────────────────────────────────────────────────────────────

/**
 * The statement that opens every transaction: `$1` the search path, `$2`..
 * the caller's claims (FUNCTION_DB_SESSION_SQL). Every setting is local to the
 * transaction, so none of it outlives it on a pooled connection.
 */
const FROM = 2
export const SESSION_SQL =
  `SELECT set_config('app.current_user_id', $${FROM},     true),\n` +
  `       set_config('app.is_service_role',  $${FROM + 1}, true),\n` +
  `       set_config('app.user_role',        $${FROM + 2}, true),\n` +
  `       set_config('request.jwt.claims',   $${FROM + 3}, true),\n` +
  `       set_config('search_path', $1, true)`

/** The project's schema first, then public (functionSearchPath). */
export function searchPathFor(schema: string): string {
  return `${quoteIdent(schema)}, public`
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function loadPg(): typeof Pg {
  try {
    return require('pg') as typeof Pg
  } catch (err) {
    if ((err as { code?: unknown })?.code === 'MODULE_NOT_FOUND' && /['"]pg['"]/.test(String((err as Error).message))) {
      throw new Error('db, asService and createSession reach PostgreSQL through the pg package, which is not installed: npm install --save-dev pg')
    }
    throw err
  }
}

/** int8 as BigInt, as the runtime answers it (count(*) is a BigInt); every other type as pg parses it. */
function typeParsers(pg: typeof Pg): any {
  const int8 = (value: string | null) => (value === null ? null : BigInt(value))
  const parserOf = pg.types.getTypeParser as unknown as (oid: number, format?: string) => unknown
  return {
    getTypeParser: (oid: number, format?: string) => (oid === 20 && format !== 'binary' ? int8 : parserOf(oid, format)),
  }
}

/** A pool as the runtime opens one on the function login: two connections, the same limits. */
function poolFor(cfg: Config): Pg.Pool {
  if (!pool) {
    const pg = loadPg()
    const created = new pg.Pool({
      connectionString: cfg.databaseUrl,
      max: 2,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 2000,
      allowExitOnIdle: true,
      application_name: 'backenly-function-local',
      statement_timeout: 15000,
      idle_in_transaction_session_timeout: 15000,
      types: typeParsers(pg),
    })
    created.on('error', () => {})
    pool = created
  }
  return pool
}

/** A database error with Prisma's raw-query `meta` beside pg's own fields, for code written against either. */
function shapeError(err: unknown): unknown {
  const e = err as { code?: unknown; message?: unknown; meta?: unknown } | null
  if (e && typeof e === 'object' && typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && !e.meta) {
    try {
      e.meta = { code: e.code, message: e.message }
    } catch {
      // a frozen error keeps its own shape
    }
  }
  return err
}

function templateQuery(strings: unknown, values: unknown[]): { text: string; values: unknown[] } {
  if (typeof strings === 'string') {
    throw new TypeError('$queryRaw and $executeRaw are tagged templates: db.$queryRaw`SELECT ... ${value}`. For a string, use $queryRawUnsafe(sql, ...values).')
  }
  if (!strings || !Array.isArray(strings)) throw new TypeError('$queryRaw expects a tagged template')
  let text = String(strings[0])
  for (let i = 1; i < strings.length; i++) text += `$${i}` + strings[i]
  return { text, values }
}

const rowsOf = (res: any): any => (Array.isArray(res) ? (res.length ? res[res.length - 1].rows : []) : res.rows)
const countOf = (res: any): number =>
  Array.isArray(res) ? res.reduce((n: number, r: any) => n + (r.rowCount || 0), 0) : res.rowCount || 0

function transactionApi(client: Pg.PoolClient): Db {
  const run = async (text: unknown, values: unknown[]): Promise<any> => {
    try {
      return await client.query(String(text), values as any[])
    } catch (err) {
      throw shapeError(err)
    }
  }
  const api: Db = {
    $queryRawUnsafe: async (sql: string, ...values: unknown[]): Promise<any> => rowsOf(await run(sql, values)),
    $executeRawUnsafe: async (sql: string, ...values: unknown[]) => countOf(await run(sql, values)),
    $queryRaw: async (query: TemplateStringsArray, ...values: unknown[]): Promise<any> => {
      const q = templateQuery(query, values)
      return rowsOf(await run(q.text, q.values))
    },
    $executeRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
      const q = templateQuery(query, values)
      return countOf(await run(q.text, q.values))
    },
    // Already inside a transaction that carries the claims: the callback gets this same handle.
    async $transaction<R>(fn: (tx: Db) => Promise<R> | R): Promise<R> {
      return fn(api)
    },
  }
  return api
}

async function inTransaction<R>(identity: Identity, body: (tx: Db) => Promise<R> | R): Promise<R> {
  const cfg = current()
  const client = await poolFor(cfg).connect()
  let broken = false
  try {
    await client.query('BEGIN')
    await client.query(SESSION_SQL, [searchPathFor(cfg.schema), ...sessionParams(identity)])
    const out = await body(transactionApi(client))
    await client.query('COMMIT')
    return out
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      broken = true
    }
    throw shapeError(err)
  } finally {
    client.release(broken)
  }
}

/** Each statement in a transaction of its own as the caller asCaller set (anonymous outside one); $transaction, all of fn in one. */
function handle(identity: () => Identity): Db {
  return {
    $queryRawUnsafe: (sql: string, ...values: unknown[]): Promise<any> =>
      inTransaction(identity(), (tx) => tx.$queryRawUnsafe(sql, ...values)),
    $executeRawUnsafe: (sql: string, ...values: unknown[]) => inTransaction(identity(), (tx) => tx.$executeRawUnsafe(sql, ...values)),
    $queryRaw: (query: TemplateStringsArray, ...values: unknown[]): Promise<any> =>
      inTransaction(identity(), (tx) => tx.$queryRaw(query, ...values)),
    $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => inTransaction(identity(), (tx) => tx.$executeRaw(query, ...values)),
    $transaction: <R>(fn: (tx: Db) => Promise<R> | R) => inTransaction(identity(), fn),
  }
}

export const db: Db = handle(() => callers.getStore() ?? ANONYMOUS)

/** What a deployed run logs for each asService block. */
export const AS_SERVICE_NOTE =
  'Backenly: a block ran with asService, as the service role; row-level security did not apply to its SQL.'

export async function asService<R>(fn: (tx: Db) => Promise<R> | R): Promise<R> {
  const cfg = current()
  if (typeof fn !== 'function') throw new TypeError('asService takes a function: asService(async (tx) => { ... })')
  cfg.log(AS_SERVICE_NOTE)
  return inTransaction(SERVICE_ROLE, fn)
}

// ─── Tokens and sessions ─────────────────────────────────────────────────────

/** How long a session token lasts (ACCESS_TOKEN_LIFETIME_SECONDS), unless the project ends its sessions sooner. */
export const SESSION_LIFETIME = '7d'

/** The ways a session records that its user signed in (AuthMethod). */
export const AUTH_METHODS: readonly AuthMethod[] = Object.freeze(['password', 'otp', 'oauth', 'recovery', 'custom'])

/**
 * The first token of a session, as every sign-in signs it (startEndUserSession,
 * signSessionToken): the claims tokens always had, then the session's, HS256,
 * seven days. Backenly also records the session in the project's `_sessions`
 * table, which is how sign-out ends it; this writes no row.
 */
function signSession(
  cfg: Config,
  user: { id: string | number; email: string | null; role?: string | null },
  method: AuthMethod,
  expiresIn?: string | number,
): string {
  const authTime = Math.floor(Date.now() / 1000)
  const session: SessionClaims = {
    sub: String(user.id),
    session_id: randomUUID(),
    amr: [{ method, timestamp: authTime }],
    aal: 'aal1',
    auth_time: authTime,
  }
  return jwt.sign(
    { userId: user.id, email: user.email, projectId: cfg.projectId, role: user.role ?? 'user', jti: randomUUID(), ...session },
    cfg.jwtSecret,
    { algorithm: 'HS256', expiresIn: (expiresIn ?? SESSION_LIFETIME) as jwt.SignOptions['expiresIn'] },
  )
}

export function signToken(user: TokenUser, options?: SignTokenOptions): string {
  const cfg = current()
  const id = user && typeof user === 'object' ? user.userId : undefined
  if ((typeof id !== 'string' && typeof id !== 'number') || String(id).trim() === '') {
    throw new TypeError("signToken needs the user's id: signToken({ userId, email?, role? })")
  }
  const method = options?.method ?? 'password'
  if (!AUTH_METHODS.includes(method)) {
    throw new TypeError(`signToken's method is how the user signed in, one of: ${AUTH_METHODS.join(', ')}`)
  }
  return signSession(cfg, { id, email: user.email ?? null, role: user.role }, method, options?.expiresIn)
}

/**
 * The claims, as Backenly's verifyToken answers them (projectSignedTokens): a
 * token without a project claim on its signature alone; one that names a
 * project only when Backenly would read it as that project's end user.
 */
export function verifyToken(token: unknown): TokenClaims | null {
  const cfg = current()
  if (!token || typeof token !== 'string') return null
  let payload: any
  try {
    payload = jwt.verify(token, cfg.jwtSecret, { algorithms: ['HS256'] })
  } catch {
    return null
  }
  if (!payload || typeof payload !== 'object') return null
  if (typeof payload.projectId === 'string' && !endUserIdentity(payload, cfg)) return null
  return payload as TokenClaims
}

export function isAdminRequest(request: RequestLike): boolean {
  const cfg = current()
  if (!cfg.adminKey) return false
  const presented = readHeader(request, 'x-admin-key').trim() || readHeader(request, 'authorization').trim().replace(/^Bearer\s+/i, '')
  return presented.length > 0 && safeEqual(presented, cfg.adminKey)
}

/** What a deployed run logs for each session createSession signs. */
export function sessionLogLine(userId: string | number): string {
  return `Backenly: createSession signed in end user ${userId}.`
}

/** A refusal createSession states in its own words. */
class SessionRefused extends Error {}

/** The user, as sign-in reads one: the optional columns only when the users table has them. */
async function readUser(tx: Db, schema: string, id: string): Promise<Record<string, any> | null> {
  const [table] = await tx.$queryRawUnsafe(
    `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'users') AS exists`,
    schema,
  )
  if (!table?.exists) throw new SessionRefused('Authentication is not enabled for this project')
  const optional = new Set(
    (
      await tx.$queryRawUnsafe(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'users' AND column_name IN ('name', 'role', 'is_blocked')`,
        schema,
      )
    ).map((row) => row.column_name),
  )
  const columns = ['id', 'email', ...['name', 'role', 'is_blocked'].filter((c) => optional.has(c)).map((c) => `"${c}"`)].join(', ')
  const [user] = await tx.$queryRawUnsafe(`SELECT ${columns} FROM ${quoteIdent(schema)}."users" WHERE id::text = $1 LIMIT 1`, id)
  return user ?? null
}

export async function createSession(userId: unknown): Promise<Session> {
  const cfg = current()
  if (typeof userId !== 'string' && typeof userId !== 'number') throw new Error("createSession needs the user's id")
  const id = String(userId).trim()
  if (!id || id.length > 200) throw new Error("createSession needs the user's id")

  let user: Record<string, any> | null
  try {
    // As the service role, as Backenly reads the users table to sign someone in.
    user = await inTransaction(SERVICE_ROLE, (tx) => readUser(tx, cfg.schema, id))
  } catch (err) {
    if (err instanceof SessionRefused) throw new Error(err.message)
    throw new Error(`Could not create the session: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!user) throw new Error("No user with that id in this project's users table")
  if (user.is_blocked) throw new Error('This account has been suspended.')

  // A function's own proof of who the user is: its sessions record the sign-in method 'custom', as Backenly's do.
  const token = signSession(cfg, { id: user.id, email: user.email ?? null, role: user.role }, 'custom')
  cfg.log(sessionLogLine(user.id))
  return {
    user: { id: user.id, email: user.email ?? null, name: user.name ?? null, role: user.role ?? 'user' },
    token,
  }
}

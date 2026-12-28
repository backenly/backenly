/**
 * AI FUNCTION EXECUTOR
 * ====================
 * Runs AI-generated function code, never in this process.
 *
 * Security model:
 *  - Each execution is a fresh runner process (isolation/function-runner.cjs).
 *    In production the root function supervisor starts it under a uid no other
 *    running process shares, with no secret in its environment, a private
 *    working directory, a heap limit, an RSS watchdog and a wall-clock kill
 *    (isolation/function-supervisor.cjs). That boundary, not node:vm, is what
 *    keeps function code away from this process's secrets and memory.
 *  - Static code analysis still blocks forbidden patterns BEFORE execution
 *    (defence in depth: it matches spellings, not capabilities)
 *  - ctx.db, ctx.http and ctx.integrations are calls from the runner back to
 *    this module, answered for the run's own project; integration keys stay here
 *  - Without the supervisor, functions fail closed (FunctionRunnerUnavailableError)
 *
 * Context API available to generated functions:
 *  ctx.db.query(table, where?, opts?) → Promise<rows[]>  (where: equality, null = IS NULL, ANDed; opts: { limit ≤ 1000, default 100, offset, orderBy })
 *  ctx.db.insert(table, data)         → Promise<row>
 *  ctx.db.update(table, where, data)  → Promise<rows[]>
 *  ctx.db.delete(table, where)        → Promise<void>
 *  ctx.http.get(url, headers?)        → Promise<any>
 *  ctx.http.post(url, body, headers?) → Promise<any>
 *  ctx.log(...args)                   → void
 */

import { createHash } from 'crypto'
import { prisma } from '@/lib/db'
import { buildIntegrationContext, IntegrationContext } from './integration-context'
import { getProviderSpec } from './integration-registry'
import { generateFixedFunctionCode } from './generator'
import { isRouteModuleFunction, executeRouteModuleFunction, validateRouteModule, RouteModuleRunError } from './route-module-runner'
import {
  encodeValue,
  endedForMemory,
  FunctionRunnerBusyError,
  FunctionRunnerStartError,
  FunctionRunnerUnavailableError,
  runIsolated,
  stderrReason,
  type IsolatedOutcome,
} from './isolation/client'
import { recordFunctionRun, rowLastError, runTextKeptInRegion, withLastErrors } from './run-records'
import { NOT_RUN } from './record-kinds'
import { isFunctionSwitchedOff, RUNNABLE_FUNCTION_STATUS_FILTER } from './status'
import { recordRunState } from './run-state'
import { enforceAiFunctionInvocation, trackAiFunctionInvocation } from '@/lib/entitlements/policy'
import { recordUsage } from '@/lib/usage/ledger'
import { accountOf } from '@/lib/usage/account'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import { LegacyDataRefusedError, legacyDataRefusal, unforcedTableRefusal } from '@/lib/api/v1/customer-managed-data'
import type { EndUserSqlClaims } from '@/lib/services/rls-session'
import { safeFetch } from '@/lib/security/outbound-guard'
import { issueEndUserSession } from '@/lib/auth/end-user-session'
import { isReservedTestEmail } from '@/lib/services/end-user-auth-table'
// One cast table for the whole codebase. Duplicating it is how the MCP path and
// this one would drift, and a drifted cast table is invisible until 42804.
import { castTarget, coerceValue, columnTypes } from '@/lib/mcp/runtime-db'

// Re-exported so the many existing executor importers keep one import site.
export { FUNCTION_OFF_STATUSES, RUNNABLE_FUNCTION_STATUS_FILTER, isFunctionSwitchedOff } from './status'

export interface FunctionEvent {
  type: string
  table?: string
  data: Record<string, any>
  old?: Record<string, any>
}

export interface FunctionExecutionResult {
  success: boolean
  logs: string[]
  returnValue?: any
  /**
   * The HTTP status the function's own handler chose, for route modules.
   *
   * Distinct from `success`, which only says the handler ran without throwing.
   * A route module answering 404 is a successful execution AND a 404 — and the
   * caller needs the 404. Without this the invocation route had nothing but
   * `success` to go on and replied 200 to everything, burying the real status
   * inside the response body where no HTTP client, retry policy or monitor
   * looks.
   */
  httpStatus?: number
  /**
   * For a route module (an http function), its answer as it wrote it: status,
   * body and headers, and `text` when the body is a Response's text rather
   * than JSON. /fn/{name} sends exactly this (lib/services/ai-functions/reply.ts).
   * Absent for any other function.
   */
  answer?: { status: number; body: unknown; headers: Record<string, string>; text?: true }
  error?: string
  /**
   * The function did not run, and it is not the function's fault: its state
   * is left alone, nothing rewrites its code, and the run is not counted.
   *   RUNNER_UNAVAILABLE  function isolation is missing here (no supervisor,
   *                       or it refused the run): recorded in the run log.
   *   RUNNER_BUSY         every function slot on this server was taken: try
   *                       again after retryAfterSeconds (a 503). Not in the
   *                       run log, which would make a busy server look like a
   *                       failing function.
   */
  errorCode?: 'PLAN_LIMIT_EXCEEDED' | 'NOT_FOUND' | 'RUNNER_UNAVAILABLE' | 'RUNNER_BUSY'
  retryAfterSeconds?: number
  upgradeRequired?: boolean
  requiredPlan?: string
  durationMs: number
}

export interface FunctionCallerContext {
  endUserId?: string | null
  endUserRole?: string | null
  /** The rest of what the caller's verified token tells SQL (lib/services/rls-session.ts). */
  endUserClaims?: EndUserSqlClaims | null
  serviceRole?: boolean
  /**
   * Auth/signature headers from the real HTTP request (authorization,
   * x-user-token, x-admin-key, ...). Route-module functions receive these on
   * their handler request — without them every auth-gated generated endpoint
   * dead-ends in 401/403 no matter what the caller sends.
   */
  headers?: Record<string, string | undefined>
  /**
   * Owner-initiated test run (the dashboard's Test, functions invoke). The
   * route-module runner treats the run as the project's admin, so the
   * endpoint's real logic can be exercised, without putting a key or a signed
   * token on the request (route-module-runner.ts, OwnerTest). Never set on
   * public paths.
   */
  testRun?: boolean
  /**
   * How the run was asked for, as its record says it (`http` for a call
   * through /fn or /functions). The event the function sees keeps its own
   * `type`, which code may branch on; only the record changes.
   */
  trigger?: string
  /**
   * Whether a failure hands the function to the model-backed auto-fixer, which
   * rewrites its code. On by default. An agent invoking a function to test it
   * turns it off: it needs the error, and code that changes under it without a
   * word would make the next run test something it never wrote or saw.
   */
  selfHeal?: boolean
  /**
   * Started from the row-event run queue. A refusal for the plan's limit is
   * then recorded by the queue, once for every run of the function it drops
   * (lib/services/ai-functions/run-queue.ts), not once per run here.
   */
  queued?: boolean
}

/** A sandbox body's own budget inside the runner; the run is killed a little after it. */
const SANDBOX_TIMEOUT_MS = 9_500
const SANDBOX_HARD_TIMEOUT_MS = 12_000
const SANDBOX_VALIDATION_HARD_TIMEOUT_MS = 5_000

// ─── DB proxy handlers (executed in parent, called from worker) ───────────────

const _DB_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Cast a placeholder from the COLUMN's declared type, falling back to the
 * value's shape only when the catalog could not tell us the type.
 *
 * Why this is not optional, and why value-shape alone was never enough:
 * Prisma's $queryRawUnsafe binds every string parameter explicitly as `text`,
 * so PostgreSQL refuses the implicit text -> uuid/timestamp/numeric assignment
 * REGARDLESS of how well-formed the value is. A perfect crypto.randomUUID()
 * bound into a uuid column with a bare `$1` still raises 42804. That is what
 * made this the error firing in production every 15 minutes for six days:
 * `db.insert` built bare placeholders, so behavioural verification of the
 * profiles table had never once succeeded.
 *
 * Keying off the value (the old dbUuidCast) also silently did nothing for
 * timestamp, numeric and boolean columns, which meant an AI function could not
 * write to them at all. Reuses castTarget/coerceValue so there is ONE cast
 * table in the codebase rather than a second one drifting from it.
 */
function dbCast(dataType: string | undefined, val: any, idx: number): string {
  const target = castTarget(dataType)
  if (target) return `$${idx}::${target}`
  if (dataType === undefined && typeof val === 'string' && _DB_UUID_RE.test(val)) {
    return `$${idx}::uuid`
  }
  return `$${idx}`
}

/**
 * `{ column: 'asc' | 'desc' }` as an ORDER BY, the shape db_query and the REST
 * query route take. A key that is not a column name, or a direction that is not
 * asc or desc, is refused rather than dropped: an order the caller asked for and
 * silently did not get makes offset pages overlap and skip rows.
 */
function queryOrderBy(orderBy: unknown): string {
  if (orderBy === undefined || orderBy === null) return ''
  if (typeof orderBy !== 'object' || Array.isArray(orderBy)) {
    throw new Error(`orderBy must be an object such as { id: 'asc' }`)
  }
  const parts = Object.entries(orderBy as Record<string, unknown>).map(([column, direction]) => {
    if (!/^[a-z_][a-z0-9_]*$/i.test(column)) throw new Error(`orderBy: "${column}" is not a column name`)
    const dir = String(direction).toLowerCase()
    if (dir !== 'asc' && dir !== 'desc') throw new Error(`orderBy: the direction for "${column}" must be 'asc' or 'desc'`)
    return `"${column}" ${dir.toUpperCase()}`
  })
  return parts.length ? `ORDER BY ${parts.join(', ')} ` : ''
}

/**
 * A ctx.db table or column name, exactly as written, or refused. These helpers
 * used to strip what was not a name character from a table or a query's column,
 * and to drop such a column from an update's or a delete's `where`: "items-old"
 * reached the table items, and a key like "id; --" compared another column or
 * none, so an update or delete reached every row the other conditions left, as
 * the function's role (the service role, unless it runs for an end user).
 */
function plainName(name: unknown, what: string): string {
  if (typeof name !== 'string' || !/^[a-z_][a-z0-9_]*$/i.test(name)) {
    throw new Error(`${what}: ${JSON.stringify(name)} is not a table or column name`)
  }
  return name
}

/**
 * The columns of a ctx.db `where`, which matches by equality: each a plain name
 * with a value. A null value is a real request, for the rows where the column
 * IS NULL (whereCondition). An undefined value is the caller's mistake, and is
 * refused rather than read as null.
 */
function whereColumns(where: unknown, what: string): string[] {
  if (where === undefined || where === null) return []
  // A plain object only: a Map or a Date has no entries, and an unfiltered read would follow.
  if (Object.prototype.toString.call(where) !== '[object Object]') {
    throw new Error(`${what}: where must be an object of column names and values`)
  }
  return Object.entries(where as Record<string, unknown>).map(([column, value]) => {
    plainName(column, what)
    if (value === undefined) throw new Error(`${what}: the value for "${column}" in where is undefined`)
    return column
  })
}

/**
 * The SQL of a ctx.db `where` and the values it binds, numbered after the
 * `bound` parameters the statement already has. A null is IS NULL, as in the
 * MCP database filter (lib/mcp/runtime-db.ts), and binds nothing: "col" = NULL
 * is never true, so such a call matched no row and still reported success.
 */
function whereCondition(
  columns: string[],
  where: Record<string, any>,
  types: Awaited<ReturnType<typeof columnTypes>>,
  bound = 0,
): { sql: string; values: unknown[] } {
  const values: unknown[] = []
  const sql = columns
    .map((c) => {
      if (where[c] === null) return `"${c}" IS NULL`
      values.push(coerceValue(types.get(c), where[c]))
      return `"${c}" = ${dbCast(types.get(c), where[c], bound + values.length)}`
    })
    .join(' AND ')
  return { sql, values }
}

function buildDbProxy(projectId: string, caller: FunctionCallerContext = {}) {
  const schemaName = `workspace_${projectId}`
  const serviceRole = caller.serviceRole ?? true
  const endUserId = caller.endUserId ?? ''
  const endUserRole = caller.endUserRole ?? 'user'
  const endUserClaims = caller.endUserClaims ?? null
  // An end user's call runs these as the table's owner, with the caller's claims set. On a project whose migrations
  // manage its security, or on a table whose row-level security is on but not forced, the table's policies would not
  // apply, so the call is refused before anything is read or written (lib/api/v1/customer-managed-data.ts). A call
  // with the service role (a schedule, a server's key) is not asked.
  const ownersPath = async (op: string, table: string): Promise<void> => {
    if (serviceRole) return
    const refusal = (await legacyDataRefusal(projectId, false)) ?? (await unforcedTableRefusal(projectId, false, table))
    if (refusal) throw new LegacyDataRefusedError({ ...refusal, message: `${op}: ${refusal.message}` })
  }

  return {
    async 'db.query'([table, where, opts]: [string, Record<string, any> | undefined, { limit?: unknown; offset?: unknown; orderBy?: unknown } | undefined]) {
      const safeName = plainName(table, 'ctx.db.query')
      await ownersPath('ctx.db.query', safeName)
      const keys = whereColumns(where, 'ctx.db.query')
      // An explicit page. This used to be a silent, fixed LIMIT 100, so a job
      // "deleting every stale session" saw 100 arbitrary rows per run and
      // reported success (FN-14). The default stays 100 rows; up to 1000 per
      // call, and offset reaches the rest. Without orderBy, rows come in no
      // particular order and two calls may not agree on one, so a caller
      // paging with offset passes a fixed orderBy.
      const limit = Math.min(Math.max(Math.trunc(Number(opts?.limit ?? 100)) || 100, 1), 1000)
      const offset = Math.max(Math.trunc(Number(opts?.offset ?? 0)) || 0, 0)
      const page = `${queryOrderBy(opts?.orderBy)}LIMIT ${limit} OFFSET ${offset}`
      if (where && keys.length > 0) {
        const types = await columnTypes(projectId, schemaName, safeName)
        const condition = whereCondition(keys, where, types)
        return executeWithUserContext<any>(
          projectId,
          endUserId,
          serviceRole,
          `SELECT * FROM "${schemaName}"."${safeName}" WHERE ${condition.sql} ${page}`,
          condition.values,
          endUserRole,
          endUserClaims,
        )
      }
      return executeWithUserContext<any>(
        projectId,
        endUserId,
        serviceRole,
        `SELECT * FROM "${schemaName}"."${safeName}" ${page}`,
        [],
        endUserRole,
        endUserClaims,
      )
    },

    async 'db.insert'([table, data]: [string, Record<string, any>]) {
      const safeName = plainName(table, 'ctx.db.insert')
      await ownersPath('ctx.db.insert', safeName)
      // A column that is not a name is refused, not left out of the row.
      const cols = Object.keys(data ?? {}).map((c) => plainName(c, 'ctx.db.insert'))
      if (cols.length === 0) throw new Error('No valid columns to insert')
      const colList = cols.map(c => `"${c}"`).join(', ')
      const types = await columnTypes(projectId, schemaName, safeName)
      const placeholders = cols.map((c, i) => dbCast(types.get(c), data[c], i + 1)).join(', ')
      const result = await executeWithUserContext<any>(
        projectId,
        endUserId,
        serviceRole,
        `INSERT INTO "${schemaName}"."${safeName}" (${colList}) VALUES (${placeholders}) RETURNING *`,
        cols.map(c => coerceValue(types.get(c), data[c])),
        endUserRole,
        endUserClaims,
      )
      return result[0]
    },

    async 'db.update'([table, where, data]: [string, Record<string, any>, Record<string, any>]) {
      const safeName = plainName(table, 'ctx.db.update')
      await ownersPath('ctx.db.update', safeName)
      const setCols = Object.keys(data ?? {}).map((c) => plainName(c, 'ctx.db.update'))
      const whereCols = whereColumns(where, 'ctx.db.update')
      if (setCols.length === 0) throw new Error('No valid columns to update')
      if (whereCols.length === 0) throw new Error('WHERE clause required for update')
      const types = await columnTypes(projectId, schemaName, safeName)
      const setClause = setCols.map((c, i) => `"${c}" = ${dbCast(types.get(c), data[c], i + 1)}`).join(', ')
      const condition = whereCondition(whereCols, where, types, setCols.length)
      return executeWithUserContext<any>(
        projectId,
        endUserId,
        serviceRole,
        `UPDATE "${schemaName}"."${safeName}" SET ${setClause} WHERE ${condition.sql} RETURNING *`,
        [
          ...setCols.map(c => coerceValue(types.get(c), data[c])),
          ...condition.values,
        ],
        endUserRole,
        endUserClaims,
      )
    },

    async 'db.delete'([table, where]: [string, Record<string, any>]) {
      const safeName = plainName(table, 'ctx.db.delete')
      await ownersPath('ctx.db.delete', safeName)
      const cols = whereColumns(where, 'ctx.db.delete')
      if (cols.length === 0) throw new Error('WHERE clause required for delete')
      const types = await columnTypes(projectId, schemaName, safeName)
      const condition = whereCondition(cols, where, types)
      await executeWithUserContext<any>(
        projectId,
        endUserId,
        serviceRole,
        `DELETE FROM "${schemaName}"."${safeName}" WHERE ${condition.sql}`,
        condition.values,
        endUserRole,
        endUserClaims,
      )
      return null
    },

    // ── ctx.http.* ───────────────────────────────────────────────────────────
    //
    // These two handlers run PARENT-side. Every other control in this module
    // bounds the worker; none of them bounds the parent's network reach, so a
    // bare fetch() here could read the cloud metadata service, anything on the
    // VPC, or the loopback admin ports (PostgREST on 3002, the runtime on 3001)
    // on behalf of customer-authored code. safeFetch is the boundary: scheme
    // allowlist, connect-time address validation that closes the DNS-rebinding
    // window, per-hop redirect re-validation, and a response cap.
    // See lib/security/outbound-guard.ts.
    async 'http.get'([url, headers]: [string, Record<string, string> | undefined]) {
      const res = await safeFetch(url, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json', ...headers },
        timeoutMs: 8000,
      })
      const text = await res.text()
      try { return JSON.parse(text) } catch { return text }
    },

    async 'http.post'([url, body, headers]: [string, any, Record<string, string> | undefined]) {
      const res = await safeFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        timeoutMs: 8000,
      })
      const text = await res.text()
      try { return JSON.parse(text) } catch { return text }
    },
  } as Record<string, (args: any) => Promise<any>>
}

// ─── Integration proxy handlers (parent-side, called from worker) ─────────────

/**
 * Parent-side handler map. Fully generic: every enumerable method on every
 * provider object becomes `integrations.<provider>.<method>`. Adding a provider
 * (or a method) in the registry needs ZERO changes here — that is the whole
 * point of the registry refactor.
 */
function buildIntegrationProxy(
  integrations: IntegrationContext
): Record<string, (args: any) => Promise<any>> {
  const h: Record<string, (args: any) => Promise<any>> = {}

  for (const provId of Object.keys(integrations)) {
    if (provId === 'isConnected') continue
    const api = (integrations as any)[provId]
    if (!api || typeof api !== 'object') continue
    for (const method of Object.keys(api)) {
      const fn = api[method]
      if (typeof fn !== 'function') continue
      h[`integrations.${provId}.${method}`] = (args: any[]) => fn(...(args ?? []))
    }
  }

  return h
}

/**
 * Method manifest for the worker: { providerId: [methodNames] }. The worker uses
 * this to build the ctx.integrations proxy generically, with no hardcoded list.
 */
function buildIntegrationManifest(
  integrations: IntegrationContext
): Record<string, string[]> {
  const manifest: Record<string, string[]> = {}
  for (const provId of Object.keys(integrations)) {
    if (provId === 'isConnected') continue
    const api = (integrations as any)[provId]
    if (!api || typeof api !== 'object') continue
    const methods = Object.keys(api).filter((k) => typeof api[k] === 'function')
    if (methods.length) manifest[provId] = methods
  }
  return manifest
}

function getConnectedFromContext(integrations: IntegrationContext): string[] {
  const names = new Set<string>()
  for (const provId of Object.keys(integrations)) {
    if (provId === 'isConnected') continue
    const api = (integrations as any)[provId]
    if (!api || typeof api !== 'object') continue
    names.add(provId.toLowerCase())
    const spec = getProviderSpec(provId)
    if (spec) for (const n of spec.connectedNames) names.add(n.toLowerCase())
  }
  return [...names]
}

// ─── Execution in a runner process ────────────────────────────────────────────

/**
 * A sandbox run that failed, carrying the lines the function logged first.
 *
 * The runner sends its log lines in the message that ends the run, and never
 * one at a time, so a failure carries them: an agent needs them most after a
 * failure.
 */
export class SandboxRunError extends Error {
  constructor(
    message: string,
    readonly logs: string[],
    /**
     * The sandbox failed before the function's code started: its runner process
     * could not be made, or it ended before it said the code was starting.
     * Nothing the function does has happened yet, so this is the one failure a
     * run is tried again for (#606).
     */
    readonly beforeCodeRan = false,
  ) {
    super(message)
    this.name = 'SandboxRunError'
  }
}

async function runInSandbox(
  code: string,
  event: FunctionEvent,
  projectId: string,
  integrationProxy: Record<string, (args: any) => Promise<any>> = {},
  connectedIntegrations: string[] = [],
  envVars: Record<string, string> = {},
  caller: FunctionCallerContext = {},
  integrationManifest: Record<string, string[]> = {}
): Promise<{ logs: string[]; returnValue?: any }> {
  // Every call the run makes is answered here, for this project only: ctx.db
  // through the typed proxy, ctx.http through the egress guard,
  // ctx.integrations with keys that never leave this process, and
  // ctx.auth.createSession with the project's secret, which never does either
  // (lib/auth/end-user-session.ts).
  const handlers = {
    ...buildDbProxy(projectId, caller),
    ...integrationProxy,
    async 'auth.createSession'(args: unknown[]) {
      return issueEndUserSession(projectId, args[0])
    },
  }
  let outcome: IsolatedOutcome
  try {
    outcome = await runIsolated(
      {
        kind: 'sandbox',
        payload: {
          code,
          event: encodeValue(event),
          connectedIntegrations,
          envVars,
          integrationManifest,
          timeoutMs: SANDBOX_TIMEOUT_MS,
        },
        hardTimeoutMs: SANDBOX_HARD_TIMEOUT_MS,
      },
      handlers,
    )
  } catch (err) {
    // Its process could not be made: nothing the function does has happened.
    if (err instanceof FunctionRunnerStartError) throw new SandboxRunError(`The sandbox could not start: ${err.detail}`, [], true)
    throw err
  }
  const result = outcome.result
  if (result?.ok) return { logs: result.logs, returnValue: result.value }
  // The runner answered with the failure: the code threw, a call it made
  // through ctx failed, or the code was refused before it ran. Never tried again.
  if (result) throw new SandboxRunError(result.error || 'Function failed', result.logs)
  // Ended without answering. Before the runner said the function's code was
  // starting, nothing the function does has happened, so that run may be
  // tried again (#606); a run stopped at its time limit is not.
  const beforeCodeRan = !outcome.codeStarted
  if (outcome.killed === 'timeout') throw new SandboxRunError('Function timed out after 10s', [])
  if (endedForMemory(outcome)) throw new SandboxRunError('Function used more memory than a function may, and was stopped', [], beforeCodeRan)
  if (outcome.killed === 'output') throw new SandboxRunError('Function wrote more output than a function may, and was stopped', [], beforeCodeRan)
  const reason = stderrReason(outcome.stderr)
  throw new SandboxRunError(
    `The sandbox exited with ${outcome.signal ? `signal ${outcome.signal}` : `code ${outcome.exitCode}`} before answering${reason ? `: ${reason}` : ''}`,
    [],
    beforeCodeRan,
  )
}

/**
 * Whether the sandbox would accept `code`, asked of the runner itself: the
 * import rewrite, the blocked-pattern check, the ctx.require() package list and
 * a compile of the wrapper it runs. The function body is never run. Deploying
 * agent-written code checks this before storing it, so what is stored is what
 * the runtime can execute.
 *
 * Throws FunctionRunnerUnavailableError when there is nowhere isolated to ask.
 */
export async function validateSandboxFunction(code: string): Promise<{ valid: boolean; error?: string }> {
  const outcome = await runIsolated({
    kind: 'sandbox-validate',
    payload: { code },
    hardTimeoutMs: SANDBOX_VALIDATION_HARD_TIMEOUT_MS,
  })
  const result = outcome.result
  if (result?.ok) {
    const error = (result.value as { error?: unknown } | null)?.error
    return error ? { valid: false, error: String(error) } : { valid: true }
  }
  if (result) return { valid: false, error: result.error || 'The sandbox refused the code.' }
  if (outcome.killed === 'timeout') return { valid: false, error: 'The sandbox did not answer within 5s.' }
  return { valid: false, error: `The sandbox exited with code ${outcome.exitCode} before answering.` }
}

// ─── Auto-Fix ─────────────────────────────────────────────────────────────────

/**
 * The one consent check for model rewrites, inside the fixers themselves so
 * every caller — the executor's fire-and-forget failure paths and the observer
 * healer — is covered. Agent-deployed code (deploy_code promises "stored
 * exactly as written") is never model-rewritten: the row keeps its error for
 * the agent to read and fix. Returns the row when a rewrite is allowed.
 */
async function rewritableFunction(functionId: string): Promise<{ codeOrigin: string; name: string } | null> {
  const row = await prisma.aiFunction.findUnique({
    where: { id: functionId },
    select: { codeOrigin: true, name: true },
  })
  if (!row) return null
  if (row.codeOrigin === 'agent') {
    console.log(`[AutoFix] ${row.name} (${functionId}) is agent-deployed code — left exactly as written, not rewritten.`)
    return null
  }
  return row
}

/**
 * A self-heal rewrite is Backenly changing the code, so it is an entry in the
 * project's history like any other change (lib/changes/ledger.ts): the code
 * before it is a restore away. The model answered before this; only the save
 * holds the change lock.
 */
async function selfHealSave(projectId: string, functionId: string, name: string, fixedCode: string): Promise<void> {
  const lastError = await rowLastError(projectId, functionId, null)
  const { governedChange, withChangeAttribution } = await import('@/lib/changes/ledger')
  await withChangeAttribution({ source: 'autonomy' }, () =>
    governedChange(projectId, `Rewrite function ${name} after a runtime error`, () =>
      recordRunState(functionId, { generatedCode: fixedCode, lastError }, 'active'),
    ),
  )
}

/** Every self-heal rewrite leaves an audit row; a silent one is a lie about who wrote the code. */
async function recordSelfHealRewrite(
  projectId: string,
  functionId: string,
  name: string,
  errorMessage: string,
  originalCode: string,
  fixedCode: string,
): Promise<void> {
  const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
  // A regional project's error text stays in its region (./run-records.ts);
  // the audit row keeps what was rewritten, by hash.
  const keptInRegion = await runTextKeptInRegion(projectId).catch(() => true)
  await prisma.auditLog.create({
    data: {
      projectId,
      action: 'AI_FUNCTION_SELF_HEALED',
      type: 'autonomy',
      details: JSON.stringify({
        functionId,
        name,
        reason: 'regenerated from a runtime error',
        error: keptInRegion ? null : errorMessage.slice(0, 300),
        previousCodeSha256: sha(originalCode),
        newCodeSha256: sha(fixedCode),
      }),
      timestamp: new Date(),
    },
  }).catch(() => {})
}

/**
 * Who pays for a self-heal's model call: the platform. Healing a function
 * Backenly wrote is Backenly's own work, like the autonomy investigator's, so
 * it never holds or spends a customer's AI credits and is never refused for
 * want of them (lib/ai/token-meter.ts), and it counts against the platform's
 * own budget (lib/ai/llm/spend.ts).
 *
 * The repair helpers were customer-paid by default (purpose
 * functions.generate). That kept the heal free only while no metered request
 * was open where it ran: inside one, such as a direct MCP tool call, which
 * meters the project, the heal held the account's credits, added its tokens
 * to that call's charge, and was refused once the credits were used up,
 * leaving the function in error (production QA re-test, 2026-11-16, #98).
 */
const SELF_HEAL_PAYMENT = { payer: 'platform' } as const

async function autoFixAiFunction(
  functionId: string,
  projectId: string,
  errorMessage: string,
  originalCode: string,
  description: string,
  triggerType: string,
  triggerTable: string | null
): Promise<void> {
  try {
    const row = await rewritableFunction(functionId)
    if (!row) return
    console.log(`[AutoFix] Attempting fix for function ${functionId}: ${errorMessage}`)

    const fixedCode = await generateFixedFunctionCode(
      originalCode,
      errorMessage,
      description,
      triggerType,
      triggerTable,
      projectId,
      SELF_HEAL_PAYMENT,
    )

    if (!fixedCode || fixedCode === originalCode) {
      // history: how the last run went, not configuration (lib/changes/resources/functions.ts)
      await recordRunState(
        functionId,
        { lastError: await rowLastError(projectId, functionId, `AUTO-FIX-FAILED: Could not generate a fix for: ${errorMessage}`, 'AUTO-FIX-FAILED: ') },
        'error',
      )
      return
    }

    await selfHealSave(projectId, functionId, row.name, fixedCode)
    await recordSelfHealRewrite(projectId, functionId, row.name, errorMessage, originalCode, fixedCode)

    console.log(`[AutoFix] Successfully fixed function ${functionId}`)
  } catch (err: any) {
    console.warn(`[AutoFix] Fix failed for function ${functionId}:`, err?.message)
    await rowLastError(projectId, functionId, `AUTO-FIX-FAILED: ${err?.message || 'unknown error'}`, 'AUTO-FIX-FAILED: ')
      // history: how the last run went, not configuration (lib/changes/resources/functions.ts)
      .then((lastError) => recordRunState(functionId, { lastError }, 'error'))
      .catch(() => {})
  }
}

/**
 * Route-module self-heal. Unlike the NL auto-fixer above (which rewrites code
 * into ctx.* sandbox bodies and would corrupt a route module), this fixer
 * regenerates the module with the route-module contract prompt and only saves
 * code that passes the compile/evaluate/export validation gate. Exported so
 * the workspace observer can heal stale errored functions on its scan loop.
 */
export async function autoFixRouteModuleFunction(
  functionId: string,
  projectId: string,
  errorMessage: string,
  originalCode: string,
  description: string,
  triggerTableHint: string | null
): Promise<boolean> {
  try {
    const row = await rewritableFunction(functionId)
    if (!row) return false
    console.log(`[AutoFix:RouteModule] Attempting fix for function ${functionId}: ${errorMessage}`)
    const method = triggerTableHint?.match(/^\s*(GET|POST|PUT|PATCH|DELETE)\b/i)?.[1]?.toUpperCase() || 'POST'
    const { generateFixedRouteModule } = await import('@/lib/ai/function-generator')
    const fixedCode = await generateFixedRouteModule(originalCode, errorMessage, description, method, projectId, SELF_HEAL_PAYMENT)

    if (!fixedCode) {
      // history: how the last run went, not configuration (lib/changes/resources/functions.ts)
      await recordRunState(
        functionId,
        { lastError: await rowLastError(projectId, functionId, `AUTO-FIX-FAILED: Could not generate a validated fix for: ${errorMessage}`, 'AUTO-FIX-FAILED: ') },
        'error',
      )
      return false
    }

    await selfHealSave(projectId, functionId, row.name, fixedCode)
    await recordSelfHealRewrite(projectId, functionId, row.name, errorMessage, originalCode, fixedCode)
    console.log(`[AutoFix:RouteModule] Successfully fixed function ${functionId}`)
    return true
  } catch (err: any) {
    console.warn(`[AutoFix:RouteModule] Fix failed for function ${functionId}:`, err?.message)
    await rowLastError(projectId, functionId, `AUTO-FIX-FAILED: ${err?.message || 'unknown error'}`, 'AUTO-FIX-FAILED: ')
      // history: how the last run went, not configuration (lib/changes/resources/functions.ts)
      .then((lastError) => recordRunState(functionId, { lastError }, 'error'))
      .catch(() => {})
    return false
  }
}

// ─── Errored-function healer (called from the workspace observer scan) ───────

/**
 * Error messages that were caused by BUGS IN THE RUNNER's invocation contract
 * (missing second handler arg, missing req.nextUrl / req.cookies shims), all
 * fixed since. A stored route module that still passes validation and whose
 * lastError matches one of these crashed because of US, not because of its
 * own code — restore it instead of burning an LLM regeneration on it.
 */
const RUNNER_CONTRACT_BUG_RE =
  /Cannot destructure property 'params' of|\(reading 'searchParams'\)|\(reading 'nextUrl'\)/

export interface FunctionHealResult {
  scanned: number
  restored: number
  regenerated: number
  failed: number
}

/**
 * Self-heal functions stuck in status='error'. A function's lastError only
 * clears on its next successful run — but broken functions stop being called,
 * so without this loop they stay red forever even after the cause is fixed.
 *
 * Per errored function:
 *  - Route module whose code passes validation + error matches a known
 *    (since-fixed) runner-contract bug → restore to active, clear the error.
 *    Zero side effects, zero LLM cost. If the error was real it will re-flag
 *    on the next invocation and take the regeneration path below.
 *  - Otherwise (and not already AUTO-FIX-marked) → regenerate through the
 *    matching fixer (route-module-aware or NL sandbox), which only saves
 *    validated code. Bounded by maxLlmFixes per scan to cap AI spend.
 */
export async function healErroredAiFunctions(
  projectId: string,
  maxLlmFixes = 3
): Promise<FunctionHealResult> {
  const result: FunctionHealResult = { scanned: 0, restored: 0, regenerated: 0, failed: 0 }
  // The real error text, read from the project's region when kept there: the
  // runner-contract match below needs it.
  const errored = await withLastErrors(projectId, await prisma.aiFunction.findMany({
    where: { projectId, status: 'error', lastError: { not: null } },
    orderBy: { updatedAt: 'asc' },
    take: 20,
  }))
  const keptInRegion = await runTextKeptInRegion(projectId).catch(() => true)
  result.scanned = errored.length
  let llmBudget = maxLlmFixes

  for (const fn of errored) {
    const lastError = fn.lastError ?? ''
    try {
      if (isRouteModuleFunction(fn.generatedCode)) {
        // Evaluated in a runner process; without one this throws, and the
        // function is counted as failed here with nothing about it changed.
        const check = await validateRouteModule(fn.generatedCode)
        if (check.valid && RUNNER_CONTRACT_BUG_RE.test(lastError)) {
          // history: how the last run went, not configuration (lib/changes/resources/functions.ts)
          await recordRunState(fn.id, { lastError: await rowLastError(projectId, fn.id, null) }, 'active')
          await prisma.auditLog.create({
            data: {
              projectId,
              action: 'AI_FUNCTION_SELF_HEALED',
              type: 'autonomy',
              details: JSON.stringify({
                functionId: fn.id,
                name: fn.name,
                reason: 'runner-contract bug (fixed platform-side); stored code re-validated clean',
                clearedError: keptInRegion ? null : lastError,
              }),
              timestamp: new Date(),
            },
          }).catch(() => {})
          result.restored++
          continue
        }
        // Agent-deployed code is never model-rewritten (the restore path above
        // is fine — it brings back the agent's own bytes). The error stays for
        // the agent to read and fix.
        if (fn.codeOrigin !== 'agent' && !lastError.startsWith('AUTO-FIX') && llmBudget > 0) {
          llmBudget--
          const ok = await autoFixRouteModuleFunction(
            fn.id, projectId, lastError || check.error || 'unknown error',
            fn.generatedCode, fn.description, fn.triggerTable
          )
          if (ok) result.regenerated++
          else result.failed++
        }
        continue
      }

      // Sandbox function — reuse the NL auto-fixer (validated by re-parse in
      // the generator path; runtime re-verification happens on next fire).
      if (fn.codeOrigin !== 'agent' && !lastError.startsWith('AUTO-FIX') && llmBudget > 0) {
        llmBudget--
        await autoFixAiFunction(
          fn.id, projectId, lastError, fn.generatedCode,
          fn.description, fn.triggerType, fn.triggerTable
        )
        const after = await prisma.aiFunction.findUnique({ where: { id: fn.id }, select: { status: true } })
        if (after?.status === 'active') result.regenerated++
        else result.failed++
      }
    } catch {
      result.failed++
    }
  }
  return result
}

// ─── Main Executor ────────────────────────────────────────────────────────────

export async function executeAiFunction(
  functionId: string,
  projectId: string,
  event: FunctionEvent,
  caller: FunctionCallerContext = {}
): Promise<FunctionExecutionResult> {
  const startMs = Date.now()

  const fn = await prisma.aiFunction.findFirst({ where: { id: functionId, projectId } })
  if (!fn) return { success: false, logs: [], error: 'Function not found', errorCode: 'NOT_FOUND', durationMs: 0 }
  if (isFunctionSwitchedOff(fn.status)) {
    return { success: false, logs: [], error: 'Function is switched off', errorCode: 'NOT_FOUND', durationMs: 0 }
  }

  // ── Plan-driven quota ────────────────────────────────────────────────────
  // Every invocation — manual, trigger-fired, or signup — counts against the
  // monthly AI Function quota of the account the project bills to (its
  // organization on Cloud, its owner elsewhere). Enforced once here so route,
  // trigger, and SDK paths all share the same accounting.
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { userId: true, organizationId: true },
  })
  const account = project ? accountOf(project) : null
  if (account) {
    const decision = await enforceAiFunctionInvocation(account)
    if (decision !== true) {
      // A quota block must still leave a trace: trigger-fired functions
      // (on_signup/on_insert/...) swallow errors, so without a log row the
      // block is invisible everywhere. Do NOT flip status/lastError — the
      // function itself is fine; the plan is the constraint. So the trace is a
      // run that did not happen, which nothing counts as the function failing
      // (record-kinds.ts). A queued run's trace is the queue's, one for all
      // the runs it drops.
      if (!caller.queued) await persistExecutionLog(functionId, projectId, false, [], `Not run: ${decision.message}`, 0, NOT_RUN)
      return {
        success: false,
        logs: [],
        error: decision.message,
        errorCode: decision.code,
        upgradeRequired: decision.upgradeRequired,
        requiredPlan: decision.requiredPlan,
        durationMs: 0,
      }
    }
  }
  // The run's count against the plan and its billing record (lib/usage/axes.ts
  // `fn_runs`): once for every invocation that runs the function, whatever its
  // outcome, and never for one the function runner turned away, since the code
  // did not run.
  const countRun = () => {
    if (!account) return
    trackAiFunctionInvocation(account).catch(() => {})
    recordUsage({ projectId, axis: 'fn_runs', quantity: 1, source: 'executor', billingAccountId: account })
  }

  // ─── Route-module path ──────────────────────────────────────────────────────
  // Platform-generated Next.js endpoint handlers (jobs/wallets/orders/admin/
  // *-schema/...) are a different code shape than NL sandbox bodies. They run
  // through the route-module runner, in a runner process of their own.
  // A non-2xx HTTP status is still a SUCCESSFUL execution — the handler ran and
  // answered (e.g. a 401 from an auth-gated endpoint on a no-token test run is
  // correct behaviour, not a failure). Only thrown errors / timeouts fail.
  if (isRouteModuleFunction(fn.generatedCode)) {
    try {
      const { logs, returnValue, headers, text } = await executeRouteModuleFunction(
        fn.generatedCode,
        projectId,
        event,
        fn.triggerTable,
        { headers: caller.headers, testRun: caller.testRun }
      )
      countRun()
      const durationMs = Date.now() - startMs
      // The run's record says what the handler answered. A 4xx is the caller's
      // error and the run still succeeded; a 5xx is the function's own, and the
      // run is recorded as failed with that status. Neither is a thrown error,
      // so neither touches the function's state or starts the self-heal below.
      const answered = typeof returnValue?.status === 'number' ? returnValue.status : 200
      await persistExecutionLog(
        functionId,
        projectId,
        answered < 500,
        [...logs, `answered HTTP ${answered}`],
        answered >= 500 ? `The function answered HTTP ${answered}.` : undefined,
        durationMs,
        caller.trigger ?? event.type,
      )
      // history: how the last run went, not configuration (lib/changes/resources/functions.ts)
      recordRunState(functionId, { runCount: { increment: 1 }, lastRun: new Date(), lastError: null }, 'active').catch(() => {})
      if (fn.lastError !== null) rowLastError(projectId, functionId, null).catch(() => {})
      // `httpStatus` is the status the HANDLER chose. It is surfaced separately
      // from `success` because the two answer different questions: `success`
      // means the function ran without throwing, `httpStatus` means what it
      // decided to answer. The invocation route needs the second one — see the
      // note in server/routes/dynamic.ts about every function replying 200.
      return {
        success: true,
        logs,
        returnValue,
        httpStatus: returnValue?.status,
        answer: { status: returnValue.status, body: returnValue.body, headers: headers ?? {}, ...(text ? { text } : {}) },
        durationMs,
      }
    } catch (err: any) {
      const durationMs = Date.now() - startMs
      if (err instanceof FunctionRunnerUnavailableError) return runnerRefused(err, functionId, projectId, durationMs, caller.trigger ?? event.type)
      countRun()
      const errorMsg = err?.message || 'Route function error'
      // What the module logged before it failed, which is what explains it:
      // stored with the run and returned with the error, as a sandbox run's are.
      const logs = err instanceof RouteModuleRunError ? err.logs : []
      await persistExecutionLog(functionId, projectId, false, logs, errorMsg, durationMs, caller.trigger ?? event.type)
      rowLastError(projectId, functionId, errorMsg)
        // history: how the last run went, not configuration (lib/changes/resources/functions.ts)
        .then((lastError) => recordRunState(functionId, { runCount: { increment: 1 }, lastRun: new Date(), lastError }, 'error'))
        .catch(() => {})
      // Self-heal: regenerate through the route-module-aware fixer (the NL
      // auto-fixer would rewrite the module into a ctx.* sandbox body and
      // corrupt it — never use it here). Guarded so a failed fix can't loop.
      const prevError = fn.lastError ?? ''
      if (caller.selfHeal !== false && !prevError.startsWith('AUTO-FIX')) {
        autoFixRouteModuleFunction(
          functionId, projectId, errorMsg, fn.generatedCode, fn.description, fn.triggerTable
        ).catch(() => {})
      }
      return { success: false, logs, error: errorMsg, durationMs }
    }
  }

  // Load integration context + per-project env vars in parallel — runs are
  // short-lived so no caching needed. `ctx.env` is the canonical secret store
  // for anything that isn't a first-class typed integration.
  const { getDecryptedEnvMap } = await import('@/lib/services/projectEnvVars')
  const [integrations, envVars] = await Promise.all([
    buildIntegrationContext(projectId).catch(() => ({ isConnected: () => false } as IntegrationContext)),
    getDecryptedEnvMap(projectId).catch(() => ({} as Record<string, string>)),
  ])
  const integrationProxy = buildIntegrationProxy(integrations)
  const connectedIntegrations = getConnectedFromContext(integrations)
  const integrationManifest = buildIntegrationManifest(integrations)

  // A run is tried again only when the sandbox failed before the function's
  // code started (SandboxRunError.beforeCodeRan). Once the code has started, a
  // failure is the run's and is recorded once, whatever its message: running
  // the code again would repeat every write, email and call it made before it
  // failed. A refused connection from ctx.http used to look "transient" here,
  // and the whole function ran three times (#606).
  const MAX_RETRIES = 2
  let lastError: Error | null = null

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise(r => setTimeout(r, Math.pow(2, attempt - 1) * 500))
      console.log(`[AiFn] Retry ${attempt}/${MAX_RETRIES} for function ${functionId}: the sandbox failed before its code started (${lastError?.message})`)
    }

    try {
      const { logs, returnValue } = await runInSandbox(
        fn.generatedCode,
        event,
        projectId,
        integrationProxy,
        connectedIntegrations,
        envVars,
        caller,
        integrationManifest,
      )
      countRun()
      const durationMs = Date.now() - startMs

      // Persist execution log
      await persistExecutionLog(functionId, projectId, true, logs, undefined, durationMs, caller.trigger ?? event.type)

      // history: how the last run went, not configuration (lib/changes/resources/functions.ts)
      recordRunState(functionId, { runCount: { increment: 1 }, lastRun: new Date(), lastError: null }, 'active').catch(() => {})
      if (fn.lastError !== null) rowLastError(projectId, functionId, null).catch(() => {})

      return { success: true, logs, returnValue, durationMs }
    } catch (err: any) {
      // Turned away, first time or on a retry: a retry only follows a sandbox
      // that failed before the code started, so the code has not run.
      if (err instanceof FunctionRunnerUnavailableError) {
        return runnerRefused(err, functionId, projectId, Date.now() - startMs, caller.trigger ?? event.type)
      }
      lastError = err instanceof Error ? err : new Error(String(err))
      if (attempt < MAX_RETRIES && err instanceof SandboxRunError && err.beforeCodeRan) continue
      break
    }
  }

  // Every attempt failed before the function's code started: the sandbox
  // never ran it. That is this server's failure, answered as functions being
  // unavailable here (a 503): not counted, not the function's error, and not
  // a reason to rewrite it.
  if (lastError instanceof SandboxRunError && lastError.beforeCodeRan) {
    const detail = lastError.message
    return runnerRefused(
      new FunctionRunnerUnavailableError(detail, `The sandbox could not run the function, ${MAX_RETRIES + 1} times: ${detail}`),
      functionId,
      projectId,
      Date.now() - startMs,
      caller.trigger ?? event.type,
    )
  }

  countRun()
  const durationMs = Date.now() - startMs
  const errorMsg = lastError?.message || 'Unknown error'
  // What the function logged before it failed, which is what an agent reads
  // to find out why.
  const logs: string[] = lastError instanceof SandboxRunError ? lastError.logs : []

  // Persist error log
  await persistExecutionLog(functionId, projectId, false, logs, errorMsg, durationMs, caller.trigger ?? event.type)

  rowLastError(projectId, functionId, errorMsg)
    // history: how the last run went, not configuration (lib/changes/resources/functions.ts)
    .then((lastError) => recordRunState(functionId, { runCount: { increment: 1 }, lastRun: new Date(), lastError }, 'error'))
    .catch(() => {})

  const previousError = fn.lastError ?? ''
  if (caller.selfHeal !== false && !previousError.startsWith('AUTO-FIX')) {
    autoFixAiFunction(
      functionId, projectId, errorMsg, fn.generatedCode,
      fn.description, fn.triggerType, fn.triggerTable
    ).catch(() => {})
  }

  return { success: false, logs, error: errorMsg, durationMs }
}

/**
 * The function did not run: the function runner turned it away. Its status and
 * last error are left as they were, nothing rewrites its code and the run is
 * not counted, because nothing about the code is known to be wrong.
 *
 * Turned away for capacity, the caller is told to try again (a 503) and the
 * run log is left alone: the failing-function check reads that log, and a
 * busy server is not a failing function. Turned away because isolation is
 * missing here, the run log says why, so whoever runs this deployment sees it.
 */
async function runnerRefused(
  err: FunctionRunnerUnavailableError,
  functionId: string,
  projectId: string,
  durationMs: number,
  triggerType: string,
): Promise<FunctionExecutionResult> {
  if (err instanceof FunctionRunnerBusyError) {
    console.warn(`[AiFn] function ${functionId} of project ${projectId} was not run: ${err.message}`)
    return { success: false, logs: [], error: err.message, errorCode: 'RUNNER_BUSY', retryAfterSeconds: err.retryAfterSeconds, durationMs }
  }
  console.error(`[AiFn] ${err.message}`)
  await persistExecutionLog(functionId, projectId, false, [], err.message, durationMs, triggerType)
  return { success: false, logs: [], error: err.message, errorCode: 'RUNNER_UNAVAILABLE', durationMs }
}

/** Retries, and the first backoff (doubled each time), for a triggered run turned away for capacity. */
export const TRIGGERED_RUN_BUSY_RETRIES = 3
export const TRIGGERED_RUN_BUSY_BACKOFF_MS = 5_000

/**
 * A run a trigger fires (a schedule, a sign-up) has no caller to answer a 503
 * to, so one turned away because every function slot on this server is taken
 * is tried again: after 5, 10 and 20 seconds. Still turned away, the miss is
 * recorded in the function's run log, so it is seen rather than lost. A run
 * that happened, or one turned away for any other reason, is returned as it is.
 */
export async function executeTriggeredRun(
  functionId: string,
  projectId: string,
  event: FunctionEvent,
  caller: FunctionCallerContext = {},
  opts: { retries?: number; backoffMs?: number } = {},
): Promise<FunctionExecutionResult> {
  const retries = opts.retries ?? TRIGGERED_RUN_BUSY_RETRIES
  const backoffMs = opts.backoffMs ?? TRIGGERED_RUN_BUSY_BACKOFF_MS
  const startMs = Date.now()
  let result = await executeAiFunction(functionId, projectId, event, caller)
  for (let retry = 0; result.errorCode === 'RUNNER_BUSY' && retry < retries; retry++) {
    await new Promise((r) => setTimeout(r, backoffMs * 2 ** retry))
    result = await executeAiFunction(functionId, projectId, event, caller)
  }
  if (result.errorCode === 'RUNNER_BUSY') {
    const seconds = Math.round((Date.now() - startMs) / 1000)
    const error =
      `Not run: every function slot on this server stayed in use through ${retries + 1} attempts over ${seconds}s, ` +
      `so this ${caller.trigger ?? event.type} run was dropped. ${result.error ?? ''}`.trim()
    console.warn(`[AiFn] function ${functionId} of project ${projectId}: ${error}`)
    await persistExecutionLog(functionId, projectId, false, [], error, 0, caller.trigger ?? event.type)
    return { ...result, error }
  }
  return result
}

// ─── Execution Log Persistence (for GAP 9 — function logs UI) ────────────────

async function persistExecutionLog(
  functionId: string,
  projectId: string,
  success: boolean,
  logs: string[],
  error: string | undefined,
  durationMs: number,
  triggerType: string
): Promise<void> {
  // Where the project's data is kept, and never fatal (./run-records.ts).
  await recordFunctionRun({ functionId, projectId, success, logs, error, durationMs, triggerType })
}

// ─── Batch Fire Helpers ───────────────────────────────────────────────────────
//
// Row-event functions are not fired from here: the capture drain queues one
// job per matching function and the queue runs them at a bounded pace
// (./run-queue.ts). Firing every match at once, unawaited, is what made a bulk
// update run hundreds of functions together.

/**
 * The columns each row-update function watches (deploy_code's `columns`), read
 * once for a batch of captured rows. Without the table that holds them (a
 * release ahead of its migration) none are known, and every function runs, as
 * before.
 */
export async function watchedColumnsOf(ids: string[]): Promise<Map<string, string[]>> {
  if (ids.length === 0) return new Map()
  const watched = await prisma.aiFunctionTriggerColumns
    .findMany({ where: { functionId: { in: ids } }, select: { functionId: true, columns: true } })
    .catch(() => [] as Array<{ functionId: string; columns: string[] }>)
  return new Map(watched.map((w) => [w.functionId, w.columns]))
}

/**
 * Whether an update should run a row-update function: it watches no columns,
 * or one this update changed. A function watching `status` is not run, nor
 * counted against the plan, for an update that left `status` alone: a bulk
 * UPDATE of 5,271 orders used to run an "order shipped" email for every one of
 * them. Without the old row (a payload too large to capture) a change cannot be
 * ruled out, so the function runs.
 */
export function dueForUpdate(columns: string[] | undefined, event: FunctionEvent): boolean {
  const before = event.old
  if (!columns || columns.length === 0 || !before) return true
  const after = event.data ?? {}
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  return columns.some((column) => !same(after[column], before[column]))
}

/**
 * Run a project's `on_signup` handlers for a newly created end user.
 *
 * ── Synthetic accounts are excluded, and that is load-bearing ────────────────
 *
 * The contract sweep signs up a throwaway `…@*.internal` user every minute to
 * check that signup/signin/logout still answer their contract, then deletes it
 * in a `finally` the moment the round-trip returns. These handlers are dispatched
 * fire-and-forget by both signup routes, so they were still running against that
 * user when it was purged — and lost the race roughly half the time. The live
 * symptom was `insert or update on "profiles" violates foreign key constraint
 * "fk_profiles_user"` in the Postgres log, intermittently, indefinitely.
 *
 * Awaiting the handlers before the purge would be the wrong repair. The probe
 * exists to verify the auth SURFACE, not to execute the developer's business
 * automations. Running those against a user with a two-second lifetime writes
 * half-finished rows into their tables and bills every run against their
 * function invocation quota — 2,735 invocations on one live project, not one of
 * which could ever have completed.
 *
 * The filter lives HERE rather than at the call sites because there are two
 * signup routes (`server/routes/auth.ts` serves production, the Next.js
 * `app/api/v1/.../signup/route.ts` the other path) and a guard written at one
 * call site silently leaves the other firing.
 */
export async function fireAiFunctionsOnSignup(
  projectId: string,
  user: Record<string, any>
): Promise<void> {
  try {
    if (typeof user?.email === 'string' && isReservedTestEmail(user.email)) return

    const functions = await prisma.aiFunction.findMany({
      where: { projectId, status: RUNNABLE_FUNCTION_STATUS_FILTER, triggerType: 'on_signup' },
      select: { id: true },
    })
    if (functions.length === 0) return
    const event: FunctionEvent = { type: 'signup', data: user }
    await Promise.allSettled(functions.map(fn => executeTriggeredRun(fn.id, projectId, event)))
  } catch (err: any) {
    console.warn('[AiFunctions] fireAiFunctionsOnSignup failed (non-fatal):', err?.message)
  }
}

/** For tests: the ctx.db handlers an invocation gets, built as executeAiFunction builds them. */
export const __testing = { buildDbProxy }

/**
 * SQL RECORDER — what actually ran, in the audit row, without asking each
 * executor to remember to say so
 * =========================================================================
 *
 * The audit trail already answered three of the four questions a developer asks
 * about an autonomous change: WHAT changed (finding type, table, column), WHY
 * (because-copy), and whether it HELD (recheckGap + the acceptance gate). The
 * fourth — "show me the statement" — it could not answer. A
 * `WorkspaceSchemaSnapshot` is taken before and after, so the change is
 * derivable as a diff of two full-schema DDL dumps, but the statement itself was
 * never stored. "Backenly added an index on orders.customer_ref" is a summary;
 * `CREATE INDEX "idx_orders_customer_ref" ON …` is the thing you can read,
 * paste into a review, or hand to a DBA.
 *
 * ── Why this is a recorder and not a field on ExecutionResult ───────────────
 *
 * The obvious version is to have every `executeXxx` return its DDL in
 * `result.data.sql`. That is roughly a dozen edits, and — more to the point —
 * it is a convention rather than a mechanism. The thirteenth executor added
 * later silently records nothing, and nothing fails: the audit row just quietly
 * loses the statement, which is the same class of drift as a detector that
 * returns [] when it cannot look.
 *
 * So the capture happens where the statements actually leave the process. A
 * Prisma middleware sees every `$executeRaw*` / `$queryRaw*` call, and an
 * AsyncLocalStorage scope decides which ones belong to the governed action
 * currently running. An executor cannot forget to participate, because it is not
 * asked to.
 *
 * ── What is deliberately NOT recorded ──────────────────────────────────────
 *
 * Reads. A single fix runs a handful of catalog lookups (does the table exist,
 * does an index already lead with this column) around one or two mutations, and
 * a reader looking for "what changed" does not want to page through
 * `SELECT ... FROM information_schema.columns`. Only statements that can change
 * something are kept.
 *
 * Bound parameters are captured alongside the statement text because a
 * parameterised DDL is unreadable without them. They are not only identifiers
 * and thresholds: an approved held action binds its caller's own values
 * (BLOCK_USER binds the end user's email). So each record decides what it keeps
 * of them (recordedStatements in lib/data-plane/residency.ts): the bound values
 * are kept for a home project's repairs, and dropped for a project kept in
 * another region and for a held action, whose records keep the statement text
 * only. The recorder goes on each client a governed action's statements are
 * sent from: the platform client, and every workspace client
 * (lib/data-plane/regional.ts installs it as it creates each region's client
 * and each project database's), which for a home project is the home
 * workspace client rather than the platform one. Text and values are both
 * bounded in size: an audit row is a record, not a log sink.
 */

import { AsyncLocalStorage } from 'async_hooks'

/** One statement the current governed action sent to PostgreSQL. */
export interface RecordedStatement {
  sql: string
  /** Bound values, stringified. Absent when the statement had none. */
  params?: string[]
}

interface Scope {
  statements: RecordedStatement[]
  /** Set when the capture that opened it returns: nothing joins or writes to it after that. */
  closed: boolean
}

/**
 * The capture, and which clients feed it, belong to the process, as the clients
 * do (lib/db/postgres.ts, lib/data-plane/regional.ts). A built server holds this
 * module more than once, in one copy for the scheduler and others for the
 * routes. While each copy captured for itself, a change a route made on a client
 * the scheduler had opened first kept none of the SQL it sent there.
 */
const ofTheProcess = globalThis as unknown as {
  backenlySqlCapture?: AsyncLocalStorage<Scope>
  backenlySqlRecorderOn?: WeakSet<object>
}
const storage = (ofTheProcess.backenlySqlCapture ??= new AsyncLocalStorage<Scope>())

/**
 * Caps. A fix that somehow issues hundreds of statements is a bug worth seeing
 * in the count, not worth storing in full on every audit row.
 */
const MAX_STATEMENTS = 25
const MAX_SQL_CHARS = 4000
const MAX_PARAM_CHARS = 200

/**
 * Statements that can change something.
 *
 * Matched on the first keyword rather than by scanning for substrings anywhere:
 * `SELECT ... FROM pg_indexes WHERE indexdef LIKE '%CREATE%'` is a read, and a
 * substring match would file it as a mutation.
 */
const MUTATING = /^\s*(?:CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE|GRANT|REVOKE|COMMENT|VACUUM|REINDEX|ANALYZE|REFRESH|SET|RESET|SECURITY\s+LABEL)\b/i

export function isMutatingStatement(sql: string): boolean {
  // Strip leading SQL comments so a documented statement is still classified by
  // its first real keyword.
  const stripped = sql.replace(/^(?:\s*--[^\n]*\n|\s*\/\*[\s\S]*?\*\/)*/g, '')
  return MUTATING.test(stripped)
}

/**
 * Run `fn` with statement capture active, and return what it ran alongside its
 * result.
 *
 * Nested calls reuse the outer scope rather than opening a second one, so a fix
 * that internally calls another governed helper still produces ONE list in the
 * order the statements were issued.
 */
export async function withSqlCapture<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; statements: RecordedStatement[] }> {
  const existing = storage.getStore()
  if (existing && !existing.closed) {
    // Already inside a capture: run in place and report what the whole scope has
    // accumulated so far. Opening a nested scope would hide the inner statements
    // from the outer audit row, which is the opposite of the point.
    const result = await fn()
    return { result, statements: existing.statements }
  }

  const scope: Scope = { statements: [], closed: false }
  try {
    const result = await storage.run(scope, fn)
    return { result, statements: scope.statements }
  } finally {
    // Work it started that is still running (a timer, an unawaited promise)
    // still carries this scope, and must not add to a list already reported.
    scope.closed = true
  }
}

/**
 * Run `fn` outside any capture: for work that is its own actor, whatever
 * scheduled it (lib/changes/context.ts outsideAnyChange). Its statements are
 * captured by its own change.
 */
export function outsideSqlCapture<T>(fn: () => T): T {
  return storage.exit(fn)
}

/** Record one statement against the active scope. No-op outside a capture. */
export function noteStatement(sql: string, params?: unknown[]): void {
  const scope = storage.getStore()
  if (!scope || scope.closed) return
  if (scope.statements.length >= MAX_STATEMENTS) return
  if (typeof sql !== 'string' || !sql.trim()) return
  if (!isMutatingStatement(sql)) return

  const entry: RecordedStatement = { sql: sql.trim().slice(0, MAX_SQL_CHARS) }
  if (Array.isArray(params) && params.length > 0) {
    entry.params = params.map(p => {
      const s = typeof p === 'string' ? p : JSON.stringify(p) ?? String(p)
      return s.length > MAX_PARAM_CHARS ? `${s.slice(0, MAX_PARAM_CHARS)}…` : s
    })
  }
  scope.statements.push(entry)
}

/** True when a capture scope is active and still open. Exported for tests. */
export function isCapturing(): boolean {
  const scope = storage.getStore()
  return scope !== undefined && !scope.closed
}

// ── Installation ─────────────────────────────────────────────────────────────

/**
 * Every client the middleware is on. Per client, not once per process: a
 * project's workspace SQL runs on its region's workspace client, which is not
 * the platform client even in the home region (lib/data-plane/regional.ts), and
 * a recorder on the platform client alone would capture nothing of its changes.
 * One list for every copy of this module, so a client two of them install on
 * records each statement once.
 */
const installedOn = () => (ofTheProcess.backenlySqlRecorderOn ??= new WeakSet<object>())

/**
 * Attach the recorder to a Prisma client: the platform client, or a workspace
 * client (lib/data-plane/regional.ts).
 *
 * Idempotent per client. The platform client gets it lazily, from the auto-fix
 * engine and a governed change (lib/changes/ledger.ts), rather than at module
 * load: a middleware on the shared client is a global side effect, and it
 * should exist because something is about to capture, not because a module
 * was imported. Workspace clients get it from the code that creates them,
 * before anything is sent on them, so none is missed: a region's client
 * created again after disconnectRegionalClients, or a client opened for a
 * project's own database.
 *
 * `$use` mutates the existing client in place. `$extends` would return a new one
 * and every `import { prisma }` in the codebase would keep the un-extended
 * singleton — the change would compile, run, and record nothing.
 */
export function installSqlRecorder(client: {
  $use?: (mw: (params: any, next: (p: any) => Promise<any>) => Promise<any>) => void
}): void {
  if (typeof client.$use !== 'function' || installedOn().has(client)) return
  installedOn().add(client)

  client.$use(async (params: any, next: (p: any) => Promise<any>) => {
    // Raw operations arrive as action 'executeRaw' / 'queryRaw' with no model,
    // and args[0] is the SQL (string for the *Unsafe variants, a Sql template
    // object otherwise). Typed model operations are not recorded: their effect
    // is already described by the finding and its rollbackData.
    if (!params.model && (params.action === 'executeRaw' || params.action === 'queryRaw')) {
      const args = params.args as unknown[]
      const head = args?.[0]
      const sql =
        typeof head === 'string'
          ? head
          : typeof (head as any)?.sql === 'string'
            ? (head as any).sql
            : null
      if (sql) noteStatement(sql, Array.isArray(args) ? args.slice(1) : undefined)
    }
    return next(params)
  })
}

/** Reset for tests. Never call in production — the middleware cannot be removed. */
export function __resetInstalledForTests(): void {
  ofTheProcess.backenlySqlRecorderOn = new WeakSet<object>()
}

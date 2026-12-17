/**
 * WHAT A REALTIME SUBSCRIBER MAY RECEIVE OF A CHANGE
 * ==================================================
 * A change event carries the changed row (lib/services/realtimeTriggers.ts).
 * A subscriber receives it only if it could read that row through the data
 * API: the row is selected again, by its primary key, under the subscriber's
 * own identity (lib/services/workspace-rls.ts executeWithUserContext), so the
 * table's row-level security and grants decide, exactly as they do for a read.
 *
 *   service-role subscriber   every event, as sent
 *   insert / update           the event when the subscriber can select the row
 *                             now; an update's old values are reduced to the
 *                             primary key
 *   delete                    the primary key only (the row is gone and cannot
 *                             be checked), so a client can drop it from view
 *   truncated (no row data)   the event as sent: it says a row changed, not which
 *   no primary key, or the    nothing
 *   table is gone
 *   a check the database      an error frame naming the table, never the row
 *   could not answer          (createVisibleEventQueue), so the client knows to
 *                             read it again
 *
 * Events reach each subscriber in the order they were sent
 * (createVisibleEventQueue): a check that answers late never lets a later change
 * overtake an earlier one.
 *
 * ── Where the check cannot decide ───────────────────────────────────────────
 *
 * The check runs as the application's role, a member of the role that owns a
 * project's tables, and PostgreSQL does not filter a table's owner unless the
 * table forces row-level security. Backenly's own tables force it, with
 * policies for every role, so the check decides there. Two kinds of table it
 * cannot decide for, and their changes reach service-role subscribers only
 * until a check runs under the subscriber's own database role:
 *
 *   - a table with row-level security on but not forced, in any project: its
 *     own policies would not apply to the check, and every subscriber received
 *     every row (found before customer-managed security could be switched on,
 *     2026-12-05). Read per table with its primary key, and kept as long.
 *   - every table of a project whose security its own migrations manage, where
 *     grants decide too: a stream opened with any other key is refused
 *     (realtimeRefusal, REALTIME_NOT_AVAILABLE), and one opened before the
 *     switch receives no table's changes after it.
 *
 * The mode is read through securityModeOrUnknown and kept for MODE_TTL_MS.
 * When it cannot be read, the last answer stands for MODE_FALLBACK_MS; with
 * none, a table's change is reported as not delivered (CHANGES_NOT_DELIVERED),
 * never dropped in silence, and the stream stays open: a moment the platform
 * database does not answer is not a decision about the project. Frames that
 * are not a table's (broadcast, presence) are never held back here.
 *
 * ── How the checks reach the database ───────────────────────────────────────
 *
 * Each check used to be its own transaction, started the moment the event
 * arrived: subscribers times events. Forty streams on a table while a job
 * inserted 100 rows was 4,000 transactions for the workspace pool's five
 * connections, and a check that could not start within Prisma's two seconds
 * threw, was swallowed, and dropped the event without a word (#622). The
 * checks now go through one checker per process (createVisibilityChecker):
 *
 *   - batched: subscribers with the same identity share each row's check, and
 *     a table's rows waiting under one identity go in a single query;
 *   - bounded: at most VISIBILITY_CHECK_CONCURRENCY run at once, so the pool
 *     keeps connections for the routes it also serves. A batch waiting for a
 *     slot keeps collecting rows, so a burst becomes fewer, larger queries;
 *   - retried, then reported: a failed query is tried again, and one that
 *     still fails rejects with VisibilityCheckFailed, which the queue reports
 *     to the subscriber instead of dropping the event in silence.
 */

import { executeWithUserContext } from '@/lib/services/workspace-rls'
import type { EndUserSqlClaims } from '@/lib/services/rls-session'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { quoteIdent, workspaceSchemaName } from '@/lib/security/workspace-schema'
import { securityModeOrUnknown } from '@/lib/security/security-mode'

export interface RealtimeSubscriber {
  projectId: string
  /** The end user the stream was opened as; null for an anonymous stream. */
  endUserId: string | null
  endUserRole: string | null
  serviceRole: boolean
  /** The rest of what the end user's verified token tells SQL: address, session, token times. */
  endUserClaims?: EndUserSqlClaims | null
}

export interface RealtimeChange {
  type: string
  table: string
  data?: Record<string, unknown> | null
  old?: Record<string, unknown> | null
  truncated?: boolean
  timestamp?: number
  [key: string]: unknown
}

export interface PrimaryKeyColumn {
  name: string
  /** format_type() of the column, for casting the compared value. */
  type: string
}

/** The database reads behind the checks. Live ones below; tests inject their own. */
export interface VisibilityDeps {
  primaryKey(projectId: string, table: string): Promise<PrimaryKeyColumn[] | null>
  /**
   * Which of `rows` (each the primary key's values, in `key`'s column order)
   * the subscriber can select now, as positions in `rows`. One query for all.
   */
  visibleRows(subscriber: RealtimeSubscriber, table: string, key: PrimaryKeyColumn[], rows: unknown[][]): Promise<Set<number>>
  /**
   * The project's security mode: 'customer' when its own migrations manage it,
   * whose changes reach service-role subscribers only (see the header), and
   * 'unknown' when it cannot be read. The live deps always answer it; a test
   * that leaves it out gets a managed project.
   */
  securityMode?(projectId: string): Promise<RealtimeSecurityMode>
  /**
   * Whether the table's row-level security is on, and forced (see the header).
   * A table that is gone reads 'off'. The live deps always answer it; a test
   * that leaves it out gets a forced table.
   */
  rowSecurity?(projectId: string, table: string): Promise<TableRowSecurity>
}

/** A project's security mode as realtime reads it (lib/security/security-mode.ts securityModeOrUnknown). */
export type RealtimeSecurityMode = 'managed' | 'customer' | 'unknown'

/** A table's row-level security: on and forced, on but not forced, or off. */
export type TableRowSecurity = 'forced' | 'unforced' | 'off'

/** What visibleChange asks; one shared instance batches and bounds the asking. */
export interface VisibilityChecker {
  primaryKey(projectId: string, table: string): Promise<PrimaryKeyColumn[] | null>
  canSelect(subscriber: RealtimeSubscriber, table: string, key: PrimaryKeyColumn[], values: unknown[]): Promise<boolean>
  /** As VisibilityDeps.securityMode, kept for MODE_TTL_MS. Absent on a checker a test builds by hand: a managed project. */
  securityMode?(projectId: string): Promise<RealtimeSecurityMode>
  /** The mode when it is known now without asking, so a change is not held up for it; null when it must be asked. */
  securityModeNow?(projectId: string): RealtimeSecurityMode | null
  /** As VisibilityDeps.rowSecurity, kept as long as the primary key. Absent on a hand-built checker: forced. */
  rowSecurity?(projectId: string, table: string): Promise<TableRowSecurity>
  /** The table's row-level security when it is known now without asking; null when it must be asked. */
  rowSecurityNow?(projectId: string, table: string): TableRowSecurity | null
}

/** The database could not answer a check, even after retrying. */
export class VisibilityCheckFailed extends Error {
  readonly table: string
  constructor(table: string, cause: unknown) {
    super(`realtime visibility check on "${table}" failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'VisibilityCheckFailed'
    this.table = table
  }
}

function pick(row: Record<string, unknown> | null | undefined, key: PrimaryKeyColumn[]): Record<string, unknown> | null {
  if (!row) return null
  const out: Record<string, unknown> = {}
  for (const column of key) out[column.name] = row[column.name]
  return out
}

/**
 * The change as this subscriber may receive it, or null for nothing. Rejects
 * with VisibilityCheckFailed when the database could not answer the check.
 */
export async function visibleChange(
  subscriber: RealtimeSubscriber,
  change: RealtimeChange,
  checker: VisibilityChecker = liveChecker(),
): Promise<RealtimeChange | null> {
  if (subscriber.serviceRole) return change
  // Not a table's change (broadcast, presence): no row to check.
  if (!change.table) return change
  // Not even that a row changed, from a table this check cannot decide for
  // (see the header). An unreadable mode is reported, never dropped in silence.
  if (checker.securityMode) {
    const mode = checker.securityModeNow?.(subscriber.projectId) ?? (await checker.securityMode(subscriber.projectId))
    if (mode === 'customer') return null
    if (mode === 'unknown') throw new VisibilityCheckFailed(change.table, new Error("the project's security setting could not be read"))
  }
  if (checker.rowSecurity) {
    const rls =
      checker.rowSecurityNow?.(subscriber.projectId, change.table) ??
      (await checker.rowSecurity(subscriber.projectId, change.table))
    if (rls === 'unforced') {
      noteUnforced(subscriber.projectId, change.table)
      return null
    }
  }
  // No row data (a payload too large to send): it says a row changed, not which.
  if (!change.data) return change

  const key = await checker.primaryKey(subscriber.projectId, change.table)
  if (!key || key.length === 0) return null
  const values = key.map((column) => change.data![column.name])
  if (values.some((value) => value === undefined || value === null)) return null

  if (change.type === 'delete') return { ...change, data: pick(change.data, key), old: null }

  if (!(await checker.canSelect(subscriber, change.table, key, values))) return null
  return { ...change, old: change.old ? pick(change.old, key) : (change.old ?? null) }
}

/**
 * A stream refused because its project's changes reach service-role
 * subscribers only (see the header). Final: the SDK stops reconnecting. The
 * message says "API key", which SDKs from before this code also read as final.
 */
export const REALTIME_NOT_AVAILABLE = 'REALTIME_NOT_AVAILABLE'

export const REALTIME_NOT_AVAILABLE_MESSAGE =
  "Realtime is not available to this API key: this project's security is managed by its own migrations, and " +
  "realtime cannot yet apply the project's own row rules to each subscriber, so it would send rows they may not " +
  "read. A server's service-role key still receives every change."

/**
 * A stream ended because the session it was opened under was signed out, or
 * ended. The code every other door answers 401 with. Not final for the SDK: it
 * reconnects as whoever is signed in then, or as nobody.
 */
export const SESSION_NOT_VALID = 'SESSION_NOT_VALID'

/**
 * Why the subscriber's session can no longer carry the stream, or null while it
 * can. A read that fails keeps the stream, as a failed look at the project's
 * own state does: a database blip is not a sign-out. Blocking a user ends their
 * sessions, so this is how a stream learns of that too.
 */
async function liveSessionEnded(subscriber: RealtimeSubscriber): Promise<string | null> {
  const session = subscriber.endUserClaims?.session
  if (!session || !subscriber.endUserId) return null
  try {
    const { workspaceRawClient } = await import('@/lib/data-plane/regional')
    const { endedSessionMessage } = await import('@/lib/auth/end-user-sessions')
    return await endedSessionMessage(await workspaceRawClient(subscriber.projectId), `workspace_${subscriber.projectId}`, {
      session_id: session.session_id,
      sub: subscriber.endUserId,
    })
  } catch {
    return null
  }
}

/**
 * The error frame that refuses a stream for `subscriber`, or null when it may
 * be opened. Asked when a stream opens and at each of its periodic checks, so
 * one opened before its project was switched is closed, and so is one whose
 * user signed out since: a stream used to go on delivering for as long as it
 * stayed connected. Only a project known to be customer-managed is refused:
 * while the mode cannot be read the stream opens, or stays open, and its table
 * changes are reported as not delivered.
 */
export async function realtimeRefusal(
  subscriber: RealtimeSubscriber,
  checker: VisibilityChecker = liveChecker(),
  sessionEnded: (subscriber: RealtimeSubscriber) => Promise<string | null> = liveSessionEnded,
): Promise<{ type: 'error'; code: string; message: string } | null> {
  if (subscriber.serviceRole) return null
  if (checker.securityMode && (await checker.securityMode(subscriber.projectId)) === 'customer') {
    return { type: 'error', code: REALTIME_NOT_AVAILABLE, message: REALTIME_NOT_AVAILABLE_MESSAGE }
  }
  const ended = await sessionEnded(subscriber)
  return ended ? { type: 'error', code: SESSION_NOT_VALID, message: ended } : null
}

/** The SDK passes an error frame to subscribers, and closes the stream only for codes it knows are fatal. */
export const CHANGES_NOT_DELIVERED = 'CHANGES_NOT_DELIVERED'

/**
 * What a subscriber is told in place of changes that could not be checked.
 * Names the table, never a row. The table is in `table` and not the message:
 * the SDK also treats a message matching /reached its limit|api key|unauthor/i
 * as fatal (packages/sdk/src/realtime.ts), and a table may be called anything.
 */
export function changesNotDelivered(table: string): RealtimeChange {
  return {
    type: 'error',
    code: CHANGES_NOT_DELIVERED,
    table,
    message:
      "Changes to the table named in `table` could not be checked against this stream's access, so they were " +
      'not delivered. Read that table again to catch up.',
    timestamp: Date.now(),
  }
}

/**
 * One subscriber's queue: changes go in as they arrive and come out, checked,
 * in the same order. `send` sees only what the subscriber may receive, and,
 * where a check failed, one changesNotDelivered frame per table for the run of
 * failures, rather than nothing.
 */
export function createVisibleEventQueue(
  subscriber: RealtimeSubscriber,
  send: (change: RealtimeChange) => void,
  checker: VisibilityChecker = liveChecker(),
): (change: RealtimeChange) => void {
  let tail: Promise<void> = Promise.resolve()
  /** The table last reported as not delivered, until a check answers again. */
  let reported: string | null = null
  return (change) => {
    const decided = visibleChange(subscriber, change, checker).then(
      (visible) => ({ failed: false as const, visible }),
      () => ({ failed: true as const, visible: null }),
    )
    tail = tail.then(async () => {
      const outcome = await decided
      if (outcome.failed) {
        if (reported !== change.table) send(changesNotDelivered(change.table))
        reported = change.table
        return
      }
      reported = null
      if (outcome.visible) send(outcome.visible)
    })
  }
}

// ── The checker: batched, bounded, retried ──────────────────────────────────

/**
 * Checks running at once in this process. The home workspace pool has five
 * connections unless DATABASE_URL sizes it (lib/data-plane/regional.ts), and
 * the v1 routes Next serves (tickets, presence, storage) use it too, so a
 * burst of changes leaves them three.
 */
export const VISIBILITY_CHECK_CONCURRENCY = 2

/** Rows in one query, so a very large burst is several queries rather than one huge one. */
const MAX_ROWS_PER_QUERY = 200

/** Waits between attempts at a failed query: three attempts in all. */
const RETRY_DELAYS_MS = [250, 1_000]

const PRIMARY_KEY_TTL_MS = 60_000

/** How long a project's security mode is kept: a switch reaches open streams within this, and their periodic check. */
const MODE_TTL_MS = 5_000

/** How long the last definite mode stands in for one that cannot be read. */
const MODE_FALLBACK_MS = 60_000

/** Tables found with row-level security on but not forced, said once per process each. */
const unforcedSaid = new Set<string>()
function noteUnforced(projectId: string, table: string): void {
  const k = `${projectId}/${table}`
  if (unforcedSaid.has(k)) return
  if (unforcedSaid.size > 10_000) unforcedSaid.clear()
  unforcedSaid.add(k)
  console.warn(
    `[realtime] project ${projectId} table "${table}" has row-level security on but not forced: its changes go to ` +
      'service-role subscribers only (FORCE ROW LEVEL SECURITY lets the check apply its policies)',
  )
}

export interface VisibilityCheckerOptions {
  concurrency?: number
  maxRowsPerQuery?: number
  retryDelaysMs?: number[]
}

/** Runs work with at most `concurrency` pieces in flight; the rest wait their turn. */
function boundedTo(concurrency: number) {
  let active = 0
  const waiting: Array<() => void> = []
  return async function run<T>(work: () => Promise<T>): Promise<T> {
    while (active >= concurrency) await new Promise<void>((resolve) => waiting.push(resolve))
    active++
    try {
      return await work()
    } finally {
      active--
      waiting.shift()?.()
    }
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** A compared value as the query receives it. */
function asText(value: unknown): string {
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

interface PendingRow {
  values: unknown[]
  waiters: Array<{ resolve: (visible: boolean) => void; reject: (err: unknown) => void }>
}

/** The rows waiting to be checked for one table under one identity. */
interface Group {
  id: string
  subscriber: RealtimeSubscriber
  table: string
  key: PrimaryKeyColumn[]
  rows: Map<string, PendingRow>
  scheduled: boolean
}

/** A checker over `deps`. One per process is shared by every stream: see liveChecker. */
export function createVisibilityChecker(deps: VisibilityDeps, options: VisibilityCheckerOptions = {}): VisibilityChecker {
  const run = boundedTo(options.concurrency ?? VISIBILITY_CHECK_CONCURRENCY)
  const maxRows = options.maxRowsPerQuery ?? MAX_ROWS_PER_QUERY
  const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS

  /** `work`, inside the bound, tried again after each delay while it fails; the slot is free while waiting. */
  async function withRetries<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await run(work)
      } catch (err) {
        if (attempt >= retryDelays.length) throw err
        await sleep(retryDelays[attempt])
      }
    }
  }

  const keys = new Map<string, { at: number; key: PrimaryKeyColumn[] | null }>()
  const keyLookups = new Map<string, Promise<PrimaryKeyColumn[] | null>>()

  function primaryKey(projectId: string, table: string): Promise<PrimaryKeyColumn[] | null> {
    const id = `${projectId}\0${table}`
    const cached = keys.get(id)
    if (cached && Date.now() - cached.at < PRIMARY_KEY_TTL_MS) return Promise.resolve(cached.key)
    // Every stream on a table asks at once when its cached key expires: one lookup answers them all.
    let lookup = keyLookups.get(id)
    if (!lookup) {
      lookup = withRetries(() => deps.primaryKey(projectId, table))
        .then((key) => {
          keys.set(id, { at: Date.now(), key })
          return key
        })
        .catch((err) => {
          // A constant format: a project id or table name holding %s must not be read as one.
          console.error('[Realtime] primary key lookup for %s/%s failed after retries: %s', projectId, table, err instanceof Error ? err.message : String(err))
          throw new VisibilityCheckFailed(table, err)
        })
        .finally(() => keyLookups.delete(id))
      keyLookups.set(id, lookup)
    }
    return lookup
  }

  const groups = new Map<string, Group>()

  function canSelect(subscriber: RealtimeSubscriber, table: string, key: PrimaryKeyColumn[], values: unknown[]): Promise<boolean> {
    // Row-level security reads the end user and their role, so streams opened
    // as the same user and role get the same answer for a row.
    const id = [subscriber.projectId, table, subscriber.endUserId ?? '', subscriber.endUserRole ?? 'user', key.map((c) => c.name).join(',')].join('\0')
    let group = groups.get(id)
    if (!group) {
      group = { id, subscriber, table, key, rows: new Map(), scheduled: false }
      groups.set(id, group)
    }
    const rowId = JSON.stringify(values.map(asText))
    const row = group.rows.get(rowId) ?? { values, waiters: [] }
    group.rows.set(rowId, row)
    const answer = new Promise<boolean>((resolve, reject) => row.waiters.push({ resolve, reject }))
    schedule(group)
    return answer
  }

  /**
   * After the current turn of the event loop, so every stream the hub hands
   * this change to in the same loop (lib/realtime/listener-hub.ts) is in the
   * batch.
   */
  function schedule(group: Group): void {
    if (group.scheduled) return
    group.scheduled = true
    setImmediate(() => void flush(group))
  }

  async function flush(group: Group): Promise<void> {
    const taken: { rows: PendingRow[] | null } = { rows: null }
    // Taken once a slot is free, not before: rows that arrived while waiting join it.
    const take = (): PendingRow[] => {
      if (taken.rows) return taken.rows
      const rows: PendingRow[] = []
      for (const [rowId, row] of group.rows) {
        if (rows.length >= maxRows) break
        rows.push(row)
        group.rows.delete(rowId)
      }
      group.scheduled = false
      if (group.rows.size > 0) schedule(group)
      else if (groups.get(group.id) === group) groups.delete(group.id)
      taken.rows = rows
      return rows
    }
    try {
      const visible = await withRetries(() => {
        const rows = take()
        return deps.visibleRows(group.subscriber, group.table, group.key, rows.map((row) => row.values))
      })
      take().forEach((row, i) => row.waiters.forEach((w) => w.resolve(visible.has(i))))
    } catch (err) {
      const rows = take()
      const waiting = rows.reduce((n, row) => n + row.waiters.length, 0)
      console.error(
        '[Realtime] visibility check on %s/%s failed after retries; %d change(s) for %d row(s) reported to their streams as not delivered: %s',
        group.subscriber.projectId,
        group.table,
        waiting,
        rows.length,
        err instanceof Error ? err.message : String(err),
      )
      const failed = new VisibilityCheckFailed(group.table, err)
      rows.forEach((row) => row.waiters.forEach((w) => w.reject(failed)))
    }
  }

  // A project's mode, kept for MODE_TTL_MS so the changes of a busy table are
  // not each held up for it, and read once at a time however many ask. When it
  // cannot be read, the last definite answer stands for MODE_FALLBACK_MS.
  const modes = new Map<string, { mode: 'managed' | 'customer'; at: number }>()
  const modeReads = new Map<string, Promise<RealtimeSecurityMode>>()
  const securityModeNow = (projectId: string): RealtimeSecurityMode | null => {
    if (!deps.securityMode) return 'managed'
    const hit = modes.get(projectId)
    return hit && Date.now() - hit.at < MODE_TTL_MS ? hit.mode : null
  }
  const securityMode = (projectId: string): Promise<RealtimeSecurityMode> => {
    const known = securityModeNow(projectId)
    if (known) return Promise.resolve(known)
    let read = modeReads.get(projectId)
    if (!read) {
      read = deps.securityMode!(projectId)
        .catch((): RealtimeSecurityMode => 'unknown')
        .then((mode): RealtimeSecurityMode => {
          if (mode !== 'unknown') {
            if (modes.size > 5_000) modes.clear()
            modes.set(projectId, { mode, at: Date.now() })
            return mode
          }
          const last = modes.get(projectId)
          return last && Date.now() - last.at < MODE_FALLBACK_MS ? last.mode : 'unknown'
        })
        .finally(() => modeReads.delete(projectId))
      modeReads.set(projectId, read)
    }
    return read
  }

  // A table's row-level security, kept as long as its primary key and read once
  // at a time. A failed read rejects: the change is reported as not delivered.
  const tables = new Map<string, { rls: TableRowSecurity; at: number }>()
  const tableReads = new Map<string, Promise<TableRowSecurity>>()
  const tableKey = (projectId: string, table: string) => `${projectId}\u0000${table}`
  const rowSecurityNow = (projectId: string, table: string): TableRowSecurity | null => {
    if (!deps.rowSecurity) return 'forced'
    const hit = tables.get(tableKey(projectId, table))
    return hit && Date.now() - hit.at < PRIMARY_KEY_TTL_MS ? hit.rls : null
  }
  const rowSecurity = (projectId: string, table: string): Promise<TableRowSecurity> => {
    const known = rowSecurityNow(projectId, table)
    if (known) return Promise.resolve(known)
    const k = tableKey(projectId, table)
    let read = tableReads.get(k)
    if (!read) {
      read = withRetries(() => deps.rowSecurity!(projectId, table))
        .then((rls) => {
          if (tables.size > 10_000) tables.clear()
          tables.set(k, { rls, at: Date.now() })
          return rls
        })
        .catch((err) => {
          throw new VisibilityCheckFailed(table, err)
        })
        .finally(() => tableReads.delete(k))
      tableReads.set(k, read)
    }
    return read
  }

  return { primaryKey, canSelect, securityMode, securityModeNow, rowSecurity, rowSecurityNow }
}

// ── The live checks ─────────────────────────────────────────────────────────

/** A cast the catalog gave, applied to a compared value; anything unusual is compared as text. */
const SAFE_TYPE = /^[a-z][a-z0-9 _]*(\(\d+(,\d+)?\))?(\[\])?$/

async function livePrimaryKey(projectId: string, table: string): Promise<PrimaryKeyColumn[] | null> {
  const db = await workspaceRawClient(projectId)
  const qualified = `${quoteIdent(workspaceSchemaName(projectId))}.${quoteIdent(table)}`
  const rows = await db.$queryRaw<Array<{ name: string; type: string }>>`
    SELECT a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type
      FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
     WHERE i.indrelid = to_regclass(${qualified})
       AND i.indisprimary
     ORDER BY array_position(i.indkey, a.attnum)
  `
  return rows.length > 0 ? rows : null
}

/**
 * One query for a batch: the rows' key values go in as one text array per key
 * column, and the answer is the positions of the rows that the subscriber's
 * identity can select. The table is read under that identity, so row-level
 * security decides for each row as it would for a read.
 */
async function liveVisibleRows(
  subscriber: RealtimeSubscriber,
  table: string,
  key: PrimaryKeyColumn[],
  rows: unknown[][],
): Promise<Set<number>> {
  const keyed = key.map((_, c) => `k${c}`)
  const match = key
    .map((column, c) =>
      SAFE_TYPE.test(column.type)
        ? `t.${quoteIdent(column.name)} = u.${keyed[c]}::${column.type}`
        : `t.${quoteIdent(column.name)}::text = u.${keyed[c]}`,
    )
    .join(' AND ')
  const sql =
    `SELECT u.i::int AS i FROM unnest(${key.map((_, c) => `$${c + 1}::text[]`).join(', ')}) WITH ORDINALITY AS u(${keyed.join(', ')}, i) ` +
    `WHERE EXISTS (SELECT 1 FROM ${quoteIdent(workspaceSchemaName(subscriber.projectId))}.${quoteIdent(table)} t WHERE ${match})`
  const found = await executeWithUserContext<{ i: number }>(
    subscriber.projectId,
    subscriber.endUserId ?? '',
    false,
    sql,
    key.map((_, c) => rows.map((row) => asText(row[c]))),
    subscriber.endUserRole ?? 'user',
    subscriber.endUserClaims ?? null,
  )
  return new Set(found.map((r) => Number(r.i) - 1))
}

/** A table's row-level security, from the catalog of the database holding it. A table that is gone reads 'off'. */
async function liveRowSecurity(projectId: string, table: string): Promise<TableRowSecurity> {
  const db = await workspaceRawClient(projectId)
  const qualified = `${quoteIdent(workspaceSchemaName(projectId))}.${quoteIdent(table)}`
  const [row] = await db.$queryRaw<Array<{ on: boolean; forced: boolean }>>`
    SELECT c.relrowsecurity AS on, c.relforcerowsecurity AS forced FROM pg_class c WHERE c.oid = to_regclass(${qualified})
  `
  if (!row?.on) return 'off'
  return row.forced ? 'forced' : 'unforced'
}

export const liveDeps: VisibilityDeps = {
  primaryKey: livePrimaryKey,
  visibleRows: liveVisibleRows,
  securityMode: securityModeOrUnknown,
  rowSecurity: liveRowSecurity,
}

let shared: VisibilityChecker | null = null

/** The process's one checker over the live database: every stream shares its batches and its bound. */
export function liveChecker(): VisibilityChecker {
  return (shared ??= createVisibilityChecker(liveDeps))
}

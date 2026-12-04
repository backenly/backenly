/**
 * WHERE ROW EVENTS COME FROM
 * ==========================
 *
 * `triggerWebhooks()` had no caller. Not one. The delivery engine, the retry
 * ladder, the dead-letter handling and the HMAC signing were all real and all
 * unreachable, because nothing in the tree ever announced that a row had
 * changed. The register called webhooks BACKEND_ONLY on the strength of a
 * route and a library existing; what was actually missing was the event.
 *
 * ── Why capture has to be in the database ───────────────────────────────────
 *
 * PostgREST is the only data plane. An end-user app's INSERT arrives at
 * Postgres over :3002 and the Next process never sees it. So an inline
 * `triggerWebhooks()` call in a route handler would fire for the dashboard's
 * own table editor and stay silent for every write the product actually
 * exists to serve — a webhook surface that works in the demo and not in
 * production. The only place that observes every writer is Postgres itself.
 *
 * ── Why an outbox table and not the realtime NOTIFY ─────────────────────────
 *
 * Realtime already captures row changes, and reusing it was the first
 * instinct. Its own header says why that is wrong here:
 *
 *     events during the outage are lost, which matches LISTEN/NOTIFY
 *     semantics — clients needing gapless data must re-fetch via REST
 *
 * That is the correct trade for a live view a human is watching. It is the
 * wrong one for a webhook: a receiver cannot "re-fetch", it can only never be
 * told. A hub reconnect, a web process restart or a deploy would silently
 * drop deliveries, and silence is indistinguishable from "nothing happened".
 * pg_notify also truncates past ~8000 bytes, so large rows would arrive
 * without their data.
 *
 * So the trigger writes a row. It commits with the transaction that caused it
 * — if the INSERT rolls back, so does the event, which NOTIFY cannot promise —
 * and it survives every restart. A drain in `runSystemTasks` turns outbox rows
 * into WebhookLog rows and hands them to the existing delivery ladder.
 *
 * ── At-least-once, and saying so ────────────────────────────────────────────
 *
 * Claim, deliver, delete. A crash before the delete leaves a row claimed, and
 * the reclaim window puts it back. Each endpoint's delivery of a row has one id,
 * derived from the row and the endpoint (deliveryIdFor in ./index.ts), so a row
 * taken again finds the log it already has and is not logged or sent twice; its
 * retries carry that id in `X-Webhook-Delivery`. A receiver can still see the
 * same delivery twice (an answer lost on the way back is retried), always
 * under the same id. At-least-once is the honest guarantee; pretending to
 * exactly-once would be a lie with a retry ladder attached.
 *
 * ── What is deliberately NOT captured ───────────────────────────────────────
 *
 * Auth-managed tables. `users` holds the bcrypt hash, and realtime shipped a
 * live credential leak for months by broadcasting row_to_json(NEW) from it.
 * The same predicate excludes it here, from the same source, so "auth-managed"
 * keeps one definition. `auth.user.created` is emitted by the signup route
 * instead, from a payload built field by field.
 */

import { prisma } from '@/lib/db/prisma'
import { executeInWorkspaceSchema, queryWorkspaceSchema } from '@/lib/services/workspaceDatabase'
import { workspaceSchemaName } from '@/lib/security/workspace-schema'
import { ROW_EVENT_TYPES, type RowEventType, type WebhookEventType } from './events'
import { skipUnreachable } from '@/lib/autonomy/region-skip'
import { RUNNABLE_FUNCTION_STATUS_FILTER } from '@/lib/services/ai-functions/status'

/**
 * The trigger attached to every captured table. These names are left out of
 * the change history as plumbing this module derives; renaming one means
 * renaming it in lib/changes/catalog.ts PLATFORM_OBJECTS too.
 */
const TRIGGER_NAME = 'backenly_webhook_capture'
/** The per-schema function that trigger executes. */
const FUNCTION_NAME = 'backenly_capture_webhook_event'
/** The durable queue the trigger writes into. */
export const OUTBOX_TABLE = '_backenly_webhook_outbox'

/**
 * Rows larger than this are stored without their data and marked truncated.
 *
 * There is no pg_notify limit to respect here — this is about not turning one
 * 40 MB jsonb column into a 40 MB HTTP body aimed at someone's endpoint.
 */
const MAX_ROW_BYTES = 64 * 1024

/** A claimed row older than this is assumed orphaned by a crash and retried. */
const RECLAIM_AFTER_MINUTES = 5

/** Postgres statement keyword for each row event Backenly exposes. */
const PG_OPERATION: Record<RowEventType, 'INSERT' | 'UPDATE' | 'DELETE'> = {
  'row.inserted': 'INSERT',
  'row.updated': 'UPDATE',
  'row.deleted': 'DELETE',
}

/** Backenly event name for each Postgres operation the trigger reports. */
const EVENT_FOR_OPERATION: Record<string, RowEventType> = {
  INSERT: 'row.inserted',
  UPDATE: 'row.updated',
  DELETE: 'row.deleted',
}

/**
 * Row-event AI functions ride the same capture. Their triggerType spelling
 * (on_db_*) maps onto the capture's event vocabulary here, and onto the queued
 * run's event.type below.
 */
const EVENT_FOR_FUNCTION_TRIGGER: Record<string, RowEventType> = {
  on_db_insert: 'row.inserted',
  on_db_update: 'row.updated',
  on_db_delete: 'row.deleted',
}
const ROW_FUNCTION_TRIGGER_TYPES = Object.keys(EVENT_FOR_FUNCTION_TRIGGER)

const FUNCTION_EVENT_FOR_OPERATION: Record<string, 'insert' | 'update' | 'delete'> = {
  INSERT: 'insert',
  UPDATE: 'update',
  DELETE: 'delete',
}

// ── Eligibility ──────────────────────────────────────────────────────────────

/**
 * May this table carry a capture trigger?
 *
 * Mirrors `installRealtimeTrigger`'s exclusions and imports the auth predicate
 * from the same module rather than restating it. A second copy is how one
 * surface gets fixed and another does not — which is exactly how `users` stayed
 * on the realtime channel after `/db/users` had been 404'd.
 */
export async function isCapturableTable(tableName: string): Promise<boolean> {
  if (tableName.startsWith('_')) return false
  const { isAuthManagedTable } = await import('@/lib/mcp/schema-introspection')
  if (isAuthManagedTable(tableName)) return false
  return true
}

/** Every user table in the workspace schema that may carry a trigger: the tables an endpoint can name. */
export async function capturableTables(projectId: string): Promise<string[]> {
  const schema = workspaceSchemaName(projectId)
  const rows = (await queryWorkspaceSchema(
    projectId,
    `SELECT table_name
       FROM information_schema.tables
      WHERE table_schema = $1
        AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
    schema,
  )) as Array<{ table_name: string }>

  const names = (rows ?? []).map(r => r.table_name)
  const eligible: string[] = []
  for (const name of names) {
    if (await isCapturableTable(name)) eligible.push(name)
  }
  return eligible
}

// ── Schema objects ───────────────────────────────────────────────────────────

/**
 * Create the outbox and the trigger function. Idempotent.
 *
 * `claimed_at` is the whole concurrency model: NULL means available, a
 * timestamp means some drain owns it, and an old timestamp means that drain
 * died. The partial index keeps the claim query reading only the rows that are
 * actually waiting, which matters because this table is written on every
 * captured row change and read once a minute.
 */
export async function ensureOutbox(projectId: string): Promise<void> {
  const schema = workspaceSchemaName(projectId)

  await executeInWorkspaceSchema(
    projectId,
    `CREATE TABLE IF NOT EXISTS "${schema}"."${OUTBOX_TABLE}" (
       id          bigserial PRIMARY KEY,
       event_type  text        NOT NULL,
       table_name  text        NOT NULL,
       row_data    jsonb,
       old_data    jsonb,
       truncated   boolean     NOT NULL DEFAULT false,
       occurred_at timestamptz NOT NULL DEFAULT now(),
       claimed_at  timestamptz
     )`,
  )

  await executeInWorkspaceSchema(
    projectId,
    `CREATE INDEX IF NOT EXISTS "${OUTBOX_TABLE}_pending_idx"
       ON "${schema}"."${OUTBOX_TABLE}" (id)
       WHERE claimed_at IS NULL`,
  )

  // `event_type` stores TG_OP verbatim. One trigger covers several operations
  // and TG_ARGV is fixed at CREATE TRIGGER time, so a constant passed there
  // could not say which operation actually fired — and inferring it from which
  // jsonb columns are populated is ambiguous between INSERT and DELETE, both of
  // which have `row_data` and no `old_data`. TG_OP is the only thing that knows.
  await executeInWorkspaceSchema(
    projectId,
    `CREATE OR REPLACE FUNCTION "${schema}".${FUNCTION_NAME}()
     RETURNS trigger LANGUAGE plpgsql
     SECURITY DEFINER
     SET search_path = pg_catalog, pg_temp
     AS $capture$
     DECLARE
       new_row jsonb;
       old_row jsonb;
       too_big boolean := false;
     BEGIN
       new_row := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
       old_row := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END;

       IF octet_length(new_row::text) > ${MAX_ROW_BYTES}
          OR (old_row IS NOT NULL AND octet_length(old_row::text) > ${MAX_ROW_BYTES}) THEN
         too_big := true;
         new_row := NULL;
         old_row := NULL;
       END IF;

       INSERT INTO "${schema}"."${OUTBOX_TABLE}"
         (event_type, table_name, row_data, old_data, truncated)
       VALUES (TG_OP, TG_TABLE_NAME, new_row, old_row, too_big);

       RETURN COALESCE(NEW, OLD);
     END;
     $capture$;`,
  )
}

/**
 * Attach the capture trigger for exactly the given events to one table.
 *
 * SECURITY DEFINER above, and this: the trigger fires under whichever role
 * performed the write — for PostgREST traffic that is `backenly_authenticator`
 * acting as an end-user role, which has no rights on a leading-underscore
 * table and must not be given any. Defining the function as its owner lets the
 * insert succeed without widening what the end-user role can reach directly.
 *
 * Which is exactly why it also carries `SET search_path = pg_catalog, pg_temp`.
 * A SECURITY DEFINER function runs with the definer's privileges but inherits
 * the CALLER's search_path, and the workspace schema is a place the tenant can
 * create objects by design. Without the pin, a tenant could define their own
 * `to_jsonb` in that schema and have it executed as the function's owner. The
 * table is fully qualified for the same reason; the pin covers the built-ins
 * the qualification cannot.
 */
async function installCaptureTrigger(
  projectId: string,
  tableName: string,
  events: readonly RowEventType[],
): Promise<void> {
  const schema = workspaceSchemaName(projectId)

  await executeInWorkspaceSchema(
    projectId,
    `DROP TRIGGER IF EXISTS ${TRIGGER_NAME} ON "${schema}"."${tableName}"`,
  )

  if (events.length === 0) return

  // Deduplicated and ordered so the emitted SQL is stable for a given
  // subscription set, which keeps the "did this change?" diff readable.
  const ops = [...new Set(events.map(e => PG_OPERATION[e]))].sort().join(' OR ')

  await executeInWorkspaceSchema(
    projectId,
    `CREATE TRIGGER ${TRIGGER_NAME}
       AFTER ${ops}
       ON "${schema}"."${tableName}"
       FOR EACH ROW
       EXECUTE FUNCTION "${schema}".${FUNCTION_NAME}()`,
  )
}

/** Remove the capture trigger from one table. Safe when none is installed. */
async function uninstallCaptureTrigger(projectId: string, tableName: string): Promise<void> {
  const schema = workspaceSchemaName(projectId)
  await executeInWorkspaceSchema(
    projectId,
    `DROP TRIGGER IF EXISTS ${TRIGGER_NAME} ON "${schema}"."${tableName}"`,
  )
}

/**
 * Throw away every captured event that has not become a delivery yet.
 *
 * Called when a project is paused (lib/projects/pause-lifecycle.ts). Holding
 * these instead would turn them into deliveries weeks later, on resume, and a
 * receiver would get an "insert" for a row that may have changed ten times
 * since. Function runs queued from captured rows are discarded too. Returns how
 * many were discarded so the pause can record it; 0 when the project never
 * installed row capture and has no outbox at all.
 */
export async function discardOutbox(projectId: string): Promise<number> {
  const schema = workspaceSchemaName(projectId)
  const { FUNCTION_JOBS_TABLE } = await import('@/lib/services/ai-functions/run-queue')
  let discarded = 0
  // The function runs queued from captured rows go with them, for the same
  // reason: run on resume, they would act on rows as they were weeks before.
  for (const table of [OUTBOX_TABLE, FUNCTION_JOBS_TABLE]) {
    const present = (await queryWorkspaceSchema(
      projectId,
      `SELECT to_regclass($1) IS NOT NULL AS present`,
      `"${schema}"."${table}"`,
    )) as Array<{ present: boolean }>
    if (!present?.[0]?.present) continue

    // executeInWorkspaceSchema answers the row count, which is exactly the number
    // wanted here (see the RETURNING note in drainProject for the reverse case).
    const deleted = await executeInWorkspaceSchema(projectId, `DELETE FROM "${schema}"."${table}"`)
    discarded += typeof deleted === 'number' ? deleted : 0
  }
  return discarded
}

/** Tables in this project that currently carry the capture trigger. */
export async function listCapturedTables(projectId: string): Promise<string[]> {
  const schema = workspaceSchemaName(projectId)
  try {
    const rows = (await queryWorkspaceSchema(
      projectId,
      `SELECT DISTINCT event_object_table AS table_name
         FROM information_schema.triggers
        WHERE trigger_schema = $1
          AND trigger_name = $2
        ORDER BY event_object_table`,
      schema,
      TRIGGER_NAME,
    )) as Array<{ table_name: string }>
    return (rows ?? []).map(r => r.table_name)
  } catch {
    return []
  }
}

// ── Subscription sync ────────────────────────────────────────────────────────

/**
 * Which row events each table needs captured, read from the project's active
 * row subscribers:
 *
 *   - a row webhook, on the tables it names, or on every table when it names
 *     none (Webhook.tables: empty means every table);
 *   - a row-event function (on_db_insert/update/delete), on its own table.
 *
 * on_insert/on_update/on_delete functions were documented as firing "every
 * time a row is inserted/updated/deleted", but they were only ever fired
 * inline by the legacy /database/* routes — PostgREST (/api/v2 and
 * /api/v1/{id}/db/*), MCP writes and SQL inside functions never passed
 * through those handlers, so the documented data plane never fired them.
 * The same database-level capture that fixed this for webhooks is the fix
 * here, so "fires for every writer" has one implementation, not two.
 *
 * Per table, not for the whole schema: the capture used to go on every table
 * for every event any subscriber wanted, so one function on orders made every
 * write to every table also write an outbox row nobody would read (production
 * QA re-test, 2026-11-16: product_views carried an AFTER UPDATE capture
 * trigger with no subscriber). Only tables that exist and may be captured are
 * in the answer; reading them is skipped when nothing subscribes.
 */
async function wantedCapture(projectId: string): Promise<Map<string, Set<RowEventType>>> {
  const want = new Map<string, Set<RowEventType>>()
  const [webhooks, functions] = await Promise.all([
    prisma.webhook.findMany({ where: { projectId, active: true }, select: { eventType: true, tables: true } }),
    prisma.aiFunction.findMany({
      where: { projectId, status: RUNNABLE_FUNCTION_STATUS_FILTER, triggerType: { in: ROW_FUNCTION_TRIGGER_TYPES } },
      select: { triggerType: true, triggerTable: true },
    }),
  ])
  const rowWebhooks = webhooks.filter((w): w is { eventType: RowEventType; tables: string[] } =>
    (ROW_EVENT_TYPES as readonly string[]).includes(w.eventType),
  )
  const rowFunctions = functions.filter((f) => !!f.triggerTable && !!EVENT_FOR_FUNCTION_TRIGGER[f.triggerType])
  if (rowWebhooks.length === 0 && rowFunctions.length === 0) return want

  const eligible = await capturableTables(projectId)
  const exists = new Set(eligible)
  const add = (table: string, event: RowEventType) => {
    if (!exists.has(table)) return
    const events = want.get(table) ?? new Set<RowEventType>()
    events.add(event)
    want.set(table, events)
  }
  for (const w of rowWebhooks) for (const table of w.tables.length === 0 ? eligible : w.tables) add(table, w.eventType)
  for (const f of rowFunctions) add(f.triggerTable!, EVENT_FOR_FUNCTION_TRIGGER[f.triggerType])
  return want
}

/**
 * Make the database's triggers match the project's active row-event
 * subscribers: webhooks AND row-event AI functions, table by table.
 *
 * Called after every webhook create, edit, enable/disable and delete, after a
 * table is added, and after every function deploy/toggle/delete that touches a
 * row-event trigger — so "which events are captured" is derived from the
 * subscriber rows rather than tracked separately and allowed to drift.
 *
 * A table no subscriber listens to carries no trigger, and one that is
 * listened to captures only the events its subscribers want. That is the
 * difference between a feature nobody enabled costing nothing and it costing
 * an extra write on every change to every table in the project forever.
 *
 * The outbox TABLE is deliberately left behind when the last subscriber is
 * deleted: it may still hold undelivered events, and dropping it to tidy up
 * would discard them. Rows already captured drain as before: a row nobody
 * listens to any more reaches no webhook and queues no run.
 */
export async function syncWebhookCapture(projectId: string): Promise<{
  events: RowEventType[]
  tables: string[]
  /** Eligible tables whose trigger could NOT be installed — each one is a
   *  table whose row events silently never fire until this is surfaced. */
  uncaptured: Array<{ table: string; reason: string }>
}> {
  const want = await wantedCapture(projectId)

  const captured = await listCapturedTables(projectId)

  if (want.size === 0) {
    for (const table of captured) {
      await uninstallCaptureTrigger(projectId, table).catch(err =>
        console.warn(`[webhooks] could not drop capture on ${table}:`, err?.message ?? err),
      )
    }
    return { events: [], tables: [], uncaptured: [] }
  }

  await ensureOutbox(projectId)

  const installed: string[] = []
  const uncaptured: Array<{ table: string; reason: string }> = []

  for (const [table, events] of want) {
    try {
      await installCaptureTrigger(projectId, table, [...events])
      installed.push(table)
    } catch (err: any) {
      // Kept, not just logged: a swallowed per-table failure meant create and
      // update answered success while this table's row events never fired.
      console.warn(`[webhooks] could not capture ${table}:`, err?.message ?? err)
      uncaptured.push({ table, reason: String(err?.message ?? err) })
    }
  }

  // A table nobody listens to any more, or one that lost eligibility (renamed
  // into an underscore, became auth-managed), keeps its trigger otherwise.
  for (const table of captured) {
    if (!want.has(table)) await uninstallCaptureTrigger(projectId, table).catch(() => {})
  }

  const events = new Set<RowEventType>()
  for (const e of want.values()) for (const event of e) events.add(event)
  return { events: [...events], tables: installed, uncaptured }
}

/**
 * Sync only when the tables carrying the trigger are not the ones that should:
 * after a change or a restore added, removed or brought back tables
 * (lib/changes/freshness.ts). The capture trigger is left out of the change
 * history, as plumbing this module derives (lib/changes/catalog.ts), so this
 * is what gives a table a restore brought back its row events again. Which
 * events are captured changes only with the subscribers, whose own writes
 * call syncWebhookCapture.
 */
export async function syncWebhookCaptureIfStale(projectId: string): Promise<void> {
  const [want, captured] = await Promise.all([wantedCapture(projectId), listCapturedTables(projectId)])
  if (want.size === 0 && captured.length === 0) return
  const has = new Set(captured)
  if (want.size === captured.length && [...want.keys()].every(t => has.has(t))) return
  await syncWebhookCapture(projectId)
}

/**
 * Re-sync capture after a function lifecycle change (deploy, toggle, delete).
 * A no-op for non-row triggers, so every call site can call it unconditionally
 * with whatever trigger the function had. Non-fatal: a failed sync must not
 * fail the lifecycle action itself — the next sync repairs it.
 */
export async function syncCaptureForFunctionChange(
  projectId: string,
  triggerType: string | null | undefined,
): Promise<void> {
  if (!triggerType || !(triggerType in EVENT_FOR_FUNCTION_TRIGGER)) return
  try {
    await syncWebhookCapture(projectId)
  } catch (err: any) {
    console.warn('[capture] function-change sync failed:', err?.message ?? err)
  }
}

// ── Drain ────────────────────────────────────────────────────────────────────

interface OutboxRow {
  id: string
  event_type: string
  table_name: string
  row_data: Record<string, unknown> | null
  old_data: Record<string, unknown> | null
  truncated: boolean
  occurred_at: Date
}

/** Batch size per project per tick. Bounds one slow endpoint's blast radius. */
const DRAIN_BATCH = 200

/**
 * Convert one project's captured rows into webhook deliveries.
 *
 * FOR UPDATE SKIP LOCKED plus the claim stamp means two web processes draining
 * the same project take disjoint work rather than delivering everything twice.
 */
async function drainProject(projectId: string): Promise<number> {
  const schema = workspaceSchemaName(projectId)

  // queryWorkspaceSchema, NOT executeInWorkspaceSchema: the latter returns
  // `result.rowCount`, so a RETURNING clause sent through it yields a number
  // and every claimed row is discarded. That version of this function drained
  // nothing, for ever, while reporting success — the exact shape of bug this
  // program keeps finding, so it is named here rather than quietly fixed.
  const claimed = (await queryWorkspaceSchema(
    projectId,
    `WITH due AS (
       SELECT id
         FROM "${schema}"."${OUTBOX_TABLE}"
        WHERE claimed_at IS NULL
           OR claimed_at < now() - interval '${RECLAIM_AFTER_MINUTES} minutes'
        ORDER BY id
        LIMIT ${DRAIN_BATCH}
        FOR UPDATE SKIP LOCKED
     )
     UPDATE "${schema}"."${OUTBOX_TABLE}" o
        SET claimed_at = now()
       FROM due
      WHERE o.id = due.id
      RETURNING o.id, o.event_type, o.table_name, o.row_data, o.old_data,
                o.truncated, o.occurred_at`,
  )) as OutboxRow[]

  if (!Array.isArray(claimed) || claimed.length === 0) return 0

  const { triggerWebhooks } = await import('./index')
  const { enqueueReleasingOutbox, rowEventFunctions } = await import('@/lib/services/ai-functions/run-queue')
  const { dueForUpdate, watchedColumnsOf } = await import('@/lib/services/ai-functions/executor')
  const rowFunctions = await rowEventFunctions(projectId, ROW_FUNCTION_TRIGGER_TYPES)
  // What each update function watches, read once for the batch.
  const watched = await watchedColumnsOf(rowFunctions.filter((f) => f.triggerType === 'on_db_update').map((f) => f.id))
  const deliveredIds: string[] = []
  const functionJobs: Array<{ functionId: string; event: { type: string; table: string; data: Record<string, any>; old?: Record<string, any> } }> = []

  for (const row of claimed) {
    const eventType = resolveEventType(row)
    if (!eventType) {
      deliveredIds.push(row.id)
      continue
    }

    try {
      const occurredAt = new Date(row.occurred_at).toISOString()
      await triggerWebhooks(
        projectId,
        eventType,
        {
          table: row.table_name,
          record: row.row_data,
          old: row.old_data,
          truncated: row.truncated,
          occurredAt,
          outboxId: String(row.id),
        },
        // The row's identity, so a row this drain takes again (a pass that
        // stopped before removing it) keeps each endpoint's delivery id and is
        // not logged or sent twice.
        { eventKey: `outbox:${String(row.id)}:${occurredAt}` },
      )

      // Row-event AI functions run from the same captured event, so they run
      // for EVERY writer — PostgREST, MCP, SQL inside functions — not only the
      // legacy routes that used to call them inline. Each matching function
      // gets a job, queued below in the transaction that deletes this row, and
      // run at a bounded pace (lib/services/ai-functions/run-queue.ts).
      const type = FUNCTION_EVENT_FOR_OPERATION[row.event_type]
      const event = { type, table: row.table_name, data: row.row_data ?? {}, ...(row.old_data ? { old: row.old_data } : {}) }
      // An update that changed nothing but Backenly's own "updatedAt" stamp
      // runs no function: nothing a function could act on changed. Webhooks
      // still receive it, as they always have.
      const unchanged = type === 'update' && changedNothing(row.row_data, row.old_data)
      for (const fn of unchanged ? [] : rowFunctions) {
        if (fn.triggerType !== `on_db_${type}` || fn.triggerTable !== row.table_name) continue
        // An update that changed none of the columns a function watches is not
        // queued for it at all (deploy_code's `columns`).
        if (type === 'update' && !dueForUpdate(watched.get(fn.id), event)) continue
        functionJobs.push({ functionId: fn.id, event })
      }

      deliveredIds.push(row.id)
    } catch (err: any) {
      // Leave it claimed. The reclaim window brings it back rather than
      // dropping an event because one tick failed.
      console.warn(`[webhooks] enqueue failed for outbox ${row.id}:`, err?.message ?? err)
    }
  }

  // Runs the month's allowance cannot pay for are not queued, and a burst
  // larger than what is left says so (run-queue.ts admitWithinAllowance).
  // Should the allowance not be readable, every run is queued: each is still
  // checked against the plan as it starts.
  const { admitWithinAllowance } = await import('@/lib/services/ai-functions/run-queue')
  const { admit, record } = await admitWithinAllowance(projectId, functionJobs).catch((err: any) => {
    console.warn(`[capture] function runs left for ${projectId} could not be read:`, err?.message ?? err)
    return { admit: functionJobs, record: async () => {} }
  })

  // The functions' jobs and the end of these rows, together: an event is
  // either still here or queued for its functions, never neither.
  await enqueueReleasingOutbox(projectId, admit, OUTBOX_TABLE, deliveredIds)
  await record().catch(() => {})

  return deliveredIds.length
}

/** The column Backenly stamps on every update of its tables. */
const UPDATE_STAMP = 'updatedAt'

/**
 * Whether an update left every value as it was, apart from the update stamp.
 * Without both rows (a payload too large to capture) a change cannot be ruled
 * out. Values are compared as the capture trigger stored them (jsonb, whose
 * keys PostgreSQL keeps in one order).
 */
export function changedNothing(after: Record<string, unknown> | null, before: Record<string, unknown> | null): boolean {
  if (!after || !before) return false
  for (const key of new Set([...Object.keys(after), ...Object.keys(before)])) {
    if (key === UPDATE_STAMP) continue
    if (JSON.stringify(after[key] ?? null) !== JSON.stringify(before[key] ?? null)) return false
  }
  return true
}

/**
 * Which Backenly event an outbox row represents.
 *
 * `event_type` holds TG_OP. An unrecognised value means a row written by a
 * trigger this build does not know about; it is dropped rather than guessed
 * at, and the caller deletes it so it cannot wedge the queue.
 */
function resolveEventType(row: OutboxRow): RowEventType | null {
  return EVENT_FOR_OPERATION[row.event_type] ?? null
}

let draining: Promise<number> | null = null

/**
 * drainWebhookOutbox, one at a time in this process. Row events are drained
 * every few seconds (instrumentation.ts) and by the minute's system tasks, which
 * a deployment without the in-process scheduler calls over HTTP; whichever comes
 * while one is going shares it.
 */
export function drainRowEvents(): Promise<number> {
  if (draining) return draining
  draining = drainWebhookOutbox().finally(() => {
    draining = null
  })
  return draining
}

/**
 * Drain every project that has an active row subscriber — a row webhook or a
 * row-event AI function. A functions-only project must drain too, or its
 * captured events sit in the outbox forever.
 *
 * Driven from `runSystemTasks`, beside the retry ladder it feeds. Projects are
 * processed independently so one unreachable schema cannot stall the rest.
 */
export async function drainWebhookOutbox(): Promise<number> {
  const withWebhooks = await prisma.webhook.findMany({
    // A paused project's outbox was emptied when it paused and nothing can
    // write to it since, so there is nothing to drain.
    where: { active: true, eventType: { in: [...ROW_EVENT_TYPES] }, project: { pausedAt: null } },
    select: { projectId: true },
    distinct: ['projectId'],
  })
  const withRowFunctions = await prisma.aiFunction.findMany({
    where: {
      status: RUNNABLE_FUNCTION_STATUS_FILTER,
      triggerType: { in: ROW_FUNCTION_TRIGGER_TYPES },
      project: { pausedAt: null, deletedAt: null },
    },
    select: { projectId: true },
    distinct: ['projectId'],
  })
  // A project whose region this process cannot reach is skipped and recorded
  // (lib/autonomy/region-skip.ts); its captured events wait in its outbox.
  const projects = await skipUnreachable(
    [...new Set([...withWebhooks, ...withRowFunctions].map(p => p.projectId))].map(id => ({ id })),
    'webhook-drain',
  )

  let total = 0
  const { kickFunctionRuns } = await import('@/lib/services/ai-functions/run-queue')
  const rowFunctionProjects = new Set(withRowFunctions.map((p) => p.projectId))
  for (const { id: projectId } of projects) {
    try {
      total += await drainProject(projectId)
    } catch (err: any) {
      console.warn(`[webhooks] drain failed for ${projectId}:`, err?.message ?? err)
    }
    // Queued runs are worked through in the background, at a bounded pace,
    // taking in newly captured rows as the queue empties. Not awaited: a burst
    // takes longer than a tick, and the tick's other tasks must not wait on it.
    if (rowFunctionProjects.has(projectId)) void kickFunctionRuns(projectId, () => drainProject(projectId))
  }

  if (total > 0) console.log(`[webhooks] drained ${total} captured event(s)`)
  return total
}

export type { RowEventType, WebhookEventType }

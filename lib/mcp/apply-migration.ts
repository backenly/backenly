/**
 * apply_migration's core: SQL in, governed typed actions out, applied in order.
 *
 * Shared by three callers so they can never disagree about what a migration
 * means:
 *   - the MCP tool route, for a migration on main;
 *   - lib/branches/migrate.ts, for the same migration on a preview branch;
 *   - a branch merge, which replays the branch's statements onto main.
 *
 * The parse is all-or-nothing, so a migration can never half-apply from a
 * statement that could not be translated. Every statement is then checked
 * against the tables that exist (plus those the migration creates before it)
 * before anything runs. Execution stops at the first failure and reports
 * exactly what applied and what remains, because an agent that knows three of
 * five statements landed can finish the job, and one told only "failed" replays
 * the lot.
 *
 * On main, a migration is also one governed change (lib/changes/ledger.ts):
 * a checkpoint is taken before its first statement, and protected verification
 * runs after its last. If a statement fails after others ran, or the migration
 * applies and then fails verification, Backenly restores the checkpoint on the
 * spot when that is provably lossless, and otherwise leaves it for a person.
 * The response says which: `applied` is what is in effect now, `rolledBack`
 * what ran and was undone, and `change` how its lifecycle ended.
 */

import { workspaceRawClient } from '@/lib/data-plane/regional'
import { loneTableDrop, MigrationParseError, parseMigration, splitStatements, type PlannedAction } from '@/lib/mcp/migration-parser'
import type { FunctionDrop, FunctionRefusal } from '@/lib/sql-functions/statements'

export interface MigrationRefusal {
  ok: false
  code: string
  error: string
  hint?: string
  statement?: string
  /** The SQLSTATE PostgreSQL itself raises for the same statement, when it would refuse it too. */
  sqlstate?: string
  applied: []
}

/** The governed change a migration on main became. */
export interface MigrationChange {
  id: string
  /** "change #12" in the console. */
  seq: number
  /** lib/changes/types.ts: healthy, unverified, recovered, awaiting_approval, manual_intervention_required, ... */
  status: string
  /** Protected verification confirmed the change. */
  verified: boolean
  /** When it failed: the check that failed, or why it could not be recovered. */
  reason?: string
  /** When Backenly recovered it: the recovery's change number. */
  recoverySeq?: number | null
  /** When recovering it waits for a person: the approval to poll. */
  approvalId?: string | null
}

export interface MigrationFailure {
  ok: false
  code: 'MIGRATION_FAILED' | 'VERIFICATION_FAILED'
  error: string
  detail: string
  /** What is in effect now. */
  applied: AppliedStep[]
  remaining: string[]
  hint: string
  change?: MigrationChange
  /** What ran and was then restored to the checkpoint. */
  rolledBack?: AppliedStep[]
  /** True when Backenly restored the previous state and verified it. */
  recovered?: boolean
}

export interface MigrationSuccess {
  ok: true
  summary: string
  applied: AppliedStep[]
  notes: string[]
  change?: MigrationChange
}

/**
 * An agent's migration that a person reviews before it reaches production
 * (REVIEWED_BEFORE_PRODUCTION). Nothing ran. The MCP route holds it in the
 * project's approval queue with its exact SQL, and approving it runs that SQL
 * as one governed change, under the approver's name.
 */
export interface MigrationNeedsReview {
  ok: false
  code: 'NEEDS_REVIEW'
  error: string
  /** Why a person looks first: one sentence for each kind of step that needs it. */
  reasons: string[]
  /** The migration's statements, in the order they will run. */
  statements: string[]
  applied: []
}

export type MigrationOutcome = MigrationRefusal | MigrationNeedsReview | MigrationFailure | MigrationSuccess

export interface AppliedStep {
  statement: string
  tool: string
  summary: string
}

export type StepRunner = (step: PlannedAction) => Promise<{ ok: boolean; summary: string }>

/** Parse, refusing an empty or untranslatable migration with nothing applied. */
export function planMigration(sql: string): { ok: true; planned: PlannedAction[] } | MigrationRefusal {
  if (!sql.trim()) {
    return {
      ok: false,
      code: 'EMPTY_MIGRATION',
      error: 'apply_migration requires { sql }.',
      hint: 'e.g. { "sql": "ALTER TABLE posts ADD COLUMN likes integer DEFAULT 0" }',
      applied: [],
    }
  }
  try {
    return { ok: true, planned: parseMigration(sql) }
  } catch (err) {
    if (!(err instanceof MigrationParseError)) throw err
    return {
      ok: false,
      code: err.code,
      error: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
      ...(err.statement ? { statement: err.statement } : {}),
      applied: [],
    }
  }
}

/**
 * The table a migration asks to drop, when it is one DROP TABLE and nothing
 * else (lib/mcp/migration-parser.ts, loneTableDrop); `drop: null` for any
 * other migration. A drop written wrongly is refused like any other statement
 * that cannot be read: nothing applied, nothing queued.
 */
export function tableDropRequest(
  sql: string,
): { ok: true; drop: { tableName: string; ifExists: boolean } | null } | MigrationRefusal {
  try {
    return { ok: true, drop: loneTableDrop(sql) }
  } catch (err) {
    if (!(err instanceof MigrationParseError)) throw err
    return {
      ok: false,
      code: err.code,
      error: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
      ...(err.statement ? { statement: err.statement } : {}),
      applied: [],
    }
  }
}

/**
 * The tables, of those named, that exist in a schema of the project's
 * database, in its region. Any other database has none of them, which would
 * refuse every ALTER and wave every CREATE through.
 */
export async function existingTables(projectId: string, schema: string, names: string[]): Promise<Set<string>> {
  if (names.length === 0) return new Set()
  const db = await workspaceRawClient(projectId)
  const found = await db.$queryRaw<Array<{ table_name: string }>>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = ${schema} AND table_name = ANY(${names})`
  return new Set(found.map((r) => r.table_name))
}

/**
 * The columns the named tables have now, by table, each with its type, read
 * where existingTables reads. checkPlan holds a migration's ADD COLUMN to them.
 */
export async function existingColumns(projectId: string, schema: string, tables: string[]): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>()
  if (tables.length === 0) return out
  const db = await workspaceRawClient(projectId)
  const found = await db.$queryRaw<Array<{ table_name: string; column_name: string; data_type: string }>>`
    SELECT table_name, column_name, data_type FROM information_schema.columns
    WHERE table_schema = ${schema} AND table_name = ANY(${tables})`
  for (const r of found) {
    if (!out.has(r.table_name)) out.set(r.table_name, new Map())
    out.get(r.table_name)!.set(r.column_name, r.data_type)
  }
  return out
}

/**
 * A drop or retype Backenly refuses by rule, refused before anything runs so it
 * is answered like any other refused statement: nothing applied, nothing
 * recorded. The primary key is that rule, as a constraint or as a column: a
 * Backenly table's managed `id` is what its API, its policies and the foreign
 * keys pointing at it stand on. Production's catalog decides, on a branch too,
 * since a migration names production's objects and the merge replays it there.
 * The executors refuse it as well, for any other caller.
 */
export async function refusedDrop(projectId: string, mainSchema: string, planned: PlannedAction[]): Promise<MigrationRefusal | null> {
  const drops = planned.filter((p) => p.tool === 'drop_constraint')
  const columnSteps = planned.filter((p) => p.tool === 'drop_column' || p.tool === 'alter_column_type')
  if (drops.length === 0 && columnSteps.length === 0) return null
  const db = await workspaceRawClient(projectId)
  const keys = await db.$queryRaw<Array<{ table_name: string; conname: string; columns: string[] }>>`
    SELECT t.relname AS table_name, c.conname,
           ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = t.oid AND a.attnum = ANY(c.conkey)) AS columns
      FROM pg_constraint c
      JOIN pg_class t     ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = ${mainSchema} AND c.contype = 'p'`
  for (const step of drops) {
    const table = String(step.args.tableName ?? '')
    if (keys.some((k) => k.table_name === table && k.conname === step.args.constraintName)) {
      return {
        ok: false,
        code: 'PRIMARY_KEY',
        error:
          `"${step.source}" would drop ${table}'s primary key. Backenly does not: the table's API, its row policies ` +
          `and the foreign keys pointing at it depend on it. Nothing was applied.`,
        statement: step.source,
        applied: [],
      }
    }
  }
  for (const step of columnSteps) {
    const table = String(step.args.tableName ?? '')
    const column = String(step.args.columnName ?? '')
    if (keys.some((k) => k.table_name === table && k.columns.includes(column))) {
      return {
        ok: false,
        code: 'PRIMARY_KEY',
        error:
          `"${step.source}" would ${step.tool === 'drop_column' ? 'drop' : 'change the type of'} ${table}.${column}, ` +
          `${table}'s primary key. Backenly does not: the table's API, its row policies and the foreign keys pointing ` +
          `at it depend on it. Nothing was applied.`,
        statement: step.source,
        applied: [],
      }
    }
  }
  return null
}

/** The way forward for each reason an extension is not installed (lib/services/extensions.ts). */
const EXTENSION_HINTS: Record<string, string> = {
  NOT_AVAILABLE: 'This server\'s PostgreSQL does not have it packaged; whoever operates the database adds the package.',
  NEEDS_SUPERUSER:
    'Only a superuser can install it, at a psql prompt; Backenly\'s own role is deliberately not one. ' +
    'read_backend_state { section: "schema" } lists the extensions Backenly can install here.',
  VERSION_NOT_OFFERED: 'Leave VERSION out, and the version this server offers by default is installed.',
}

/**
 * An extension the migration installs that this server will not install,
 * refused before anything runs, in the words the console uses. The parser has
 * already refused a name off the allowlist; whether the server has the
 * extension, and lets Backenly's role install it, is the live catalog's to say.
 */
export async function refusedExtension(projectId: string, planned: PlannedAction[]): Promise<MigrationRefusal | null> {
  const installs = planned.filter((p) => p.tool === 'install_extension')
  if (installs.length === 0) return null
  const { checkInstall } = await import('@/lib/services/extensions')
  for (const step of installs) {
    const version = typeof step.args.version === 'string' ? step.args.version : null
    const verdict = await checkInstall(projectId, String(step.args.name ?? ''), { version })
    if (verdict.ok) continue
    const code = verdict.code ?? 'FAILED'
    return {
      ok: false,
      code,
      error: `${verdict.message ?? 'The extension cannot be installed here.'} Nothing was applied.`,
      ...(EXTENSION_HINTS[code] ? { hint: EXTENSION_HINTS[code] } : {}),
      statement: step.source,
      applied: [],
    }
  }
  return null
}

/**
 * Steps no restore takes back. An extension is shared by every project on the
 * database and Backenly never removes one, so a migration recovered after it
 * ran still has it installed, and says so.
 */
const KEPT_BY_RESTORE = new Set(['install_extension'])
const keptByRestore = (steps: AppliedStep[]) => steps.filter((s) => KEPT_BY_RESTORE.has(s.tool))
const undoneByRestore = (steps: AppliedStep[]) => steps.filter((s) => !KEPT_BY_RESTORE.has(s.tool))
const EXTENSIONS_STAY = ' The extensions it installed stay installed: an extension is database-wide, and Backenly never removes one.'

const tableOf = (p: { args: Record<string, unknown> }) => String(p.args.tableName ?? '')

/** Every table a plan names. */
/**
 * A project's own SQL functions in a migration (lib/sql-functions/): each
 * CREATE FUNCTION and GRANT/REVOKE EXECUTE read with PostgreSQL's own parser
 * before anything runs, so a refused one refuses the whole migration and
 * nothing is applied; and none at all where the project's database does not
 * have the helpers yet (scripts/sql/sql-functions.sql).
 */
export async function refusedSqlFunctionSteps(projectId: string, planned: PlannedAction[]): Promise<MigrationRefusal | null> {
  const steps = planned.filter((p) => p.tool === 'create_sql_function' || p.tool === 'set_function_grants')
  if (steps.length === 0) return null
  const { readCreateFunction, readFunctionGrant } = await import('@/lib/sql-functions/statements')
  for (const step of steps) {
    const sql = String(step.args.sql ?? '')
    const read = step.tool === 'create_sql_function' ? await readCreateFunction(sql) : await readFunctionGrant(sql)
    if (!read.ok) {
      const r = read as FunctionRefusal
      return { ok: false, code: r.code, error: `${r.error} Nothing was applied.`, hint: r.hint, statement: step.source, applied: [] }
    }
  }
  const { sqlFunctionsAvailable } = await import('@/lib/sql-functions/role')
  if (!(await sqlFunctionsAvailable(projectId))) {
    const { SQL_FUNCTIONS_UNAVAILABLE, SQL_FUNCTIONS_UNAVAILABLE_MESSAGE } = await import('@/lib/sql-functions/execute')
    return { ok: false, code: SQL_FUNCTIONS_UNAVAILABLE, error: `${SQL_FUNCTIONS_UNAVAILABLE_MESSAGE} Nothing was applied.`, statement: steps[0].source, applied: [] }
  }
  return null
}

/**
 * `DROP FUNCTION <name>(<types>)` sent to apply_migration on its own: the drop
 * a person is asked for (app/api/mcp/tool/route.ts), as DROP TABLE is. Null
 * `drop` for anything else, which runs as a migration and is refused there
 * like every destructive statement.
 */
export async function functionDropRequest(sql: string): Promise<{ ok: true; drop?: FunctionDrop } | MigrationRefusal> {
  const { isLoneFunctionDrop, readFunctionDrop } = await import('@/lib/sql-functions/statements')
  const statements = splitStatements(sql)
  if (!isLoneFunctionDrop(statements)) return { ok: true }
  const read = await readFunctionDrop(statements[0])
  if (!read.ok) {
    const r = read as FunctionRefusal
    return { ok: false, code: r.code, error: `${r.error} Nothing was changed.`, hint: r.hint, statement: statements[0], applied: [] }
  }
  return { ok: true, drop: (read as { ok: true; drop: FunctionDrop }).drop }
}

export function tablesNamed(planned: PlannedAction[]): string[] {
  return [...new Set(planned.map(tableOf).filter(Boolean))]
}

/**
 * What a person should look at in the tables a migration just created: each
 * one whose default rules let a user add rows under another user's parent row,
 * with the set_rls call that narrows it (lib/services/rls-parent-ownership.ts).
 * In `schemaName` when the migration ran on a preview branch. A check that
 * could not run adds nothing: the migration already applied.
 */
export async function createdTableReviewNotes(
  projectId: string,
  planned: PlannedAction[],
  schemaName?: string,
): Promise<string[]> {
  const created = tablesNamed(planned.filter((p) => p.tool === 'create_table'))
  if (created.length === 0) return []
  const { parentOwnershipGaps, parentOwnershipNote } = await import('@/lib/services/rls-parent-ownership')
  const gaps = await parentOwnershipGaps(projectId, { schemaName, tables: created }).catch(() => [])
  return gaps.map(parentOwnershipNote)
}

/**
 * Check every statement against the tables that actually exist.
 *
 * The executors were never asked. create_table answered "Created table …" for
 * a table that was already there and changed nothing, and add_column on a
 * table that did not exist CREATED it, so a typo in `ALTER TABLE <name>` made a
 * new table instead of failing. CREATE TABLE of an existing table is refused;
 * CREATE TABLE IF NOT EXISTS leaves it as it is and says so; a statement on a
 * table that does not exist is refused.
 *
 * ADD COLUMN is held to the columns a table has, as PostgreSQL holds it: a
 * column that is there is refused with Postgres's own words (42701), and
 * ADD COLUMN IF NOT EXISTS leaves it, its default and its constraints as they
 * are and says so. The executor skipped the first and said "Added", leaving
 * the column's old type, and refused the second with a raw 42701 (production
 * audit, 2026-12-05). `columns` is what existingColumns read; a column added,
 * dropped or renamed earlier in the same migration counts, and a table the
 * migration creates is left to the executor, which checks again when it runs.
 *
 * `where` names the target in messages: "in this project", "on branch \"x\"".
 */
export function checkPlan(
  planned: PlannedAction[],
  existing: Set<string>,
  where = 'in this project',
  columns: Map<string, Map<string, string>> = new Map(),
): { ok: true; planned: PlannedAction[]; notes: string[] } | MigrationRefusal {
  const willExist = new Set(existing)
  const skipped = new Set<string>()
  const notes: string[] = []
  // Each table's columns as the migration goes, with the type a column had
  // before it ran ('' for one this migration adds).
  const has = new Map([...columns].map(([t, cols]) => [t, new Map(cols)]))
  for (const step of planned) {
    const table = tableOf(step)
    if (!table || skipped.has(step.source)) continue
    if (step.tool === 'create_table') {
      if (!willExist.has(table)) { willExist.add(table); has.delete(table); continue }
      if (!/^\s*create\s+table\s+if\s+not\s+exists\b/i.test(step.source)) {
        return {
          ok: false,
          code: 'TABLE_EXISTS',
          error: `Table ${table} already exists, so CREATE TABLE would change nothing. Nothing was applied.`,
          statement: step.source,
          hint: `To add columns use ALTER TABLE ${table} ADD COLUMN …; get_table_schema shows what ${table} has now.`,
          applied: [],
        }
      }
      // IF NOT EXISTS: skip the statement and everything it expanded into.
      skipped.add(step.source)
      notes.push(`${table} already existed; CREATE TABLE IF NOT EXISTS left it unchanged.`)
      continue
    }
    if (!willExist.has(table)) {
      return {
        ok: false,
        code: 'TABLE_NOT_FOUND',
        error: `There is no table ${table} ${where}, so "${step.source}" cannot run. Nothing was applied.`,
        statement: step.source,
        hint: `Check the name with read_backend_state { section: "tables" }, or create it first with CREATE TABLE ${table} (…).`,
        applied: [],
      }
    }
    const cols = has.get(table)
    if (!cols) continue
    if (step.tool === 'add_column') {
      const column = step.args.column as { name?: unknown; type?: unknown; sqlType?: unknown } | undefined
      const name = typeof column?.name === 'string' ? column.name : ''
      if (!name) continue
      if (!cols.has(name)) { cols.set(name, ''); continue }
      if (step.args.ifNotExists === true) {
        // Skip the statement and everything it expanded into (an inline CHECK).
        skipped.add(step.source)
        notes.push(`${table} already has a column ${name}; ADD COLUMN IF NOT EXISTS left it unchanged.`)
        continue
      }
      const now = cols.get(name)
      const declared = typeof column?.sqlType === 'string' ? column.sqlType : typeof column?.type === 'string' ? column.type : ''
      return {
        ok: false,
        code: 'COLUMN_EXISTS',
        sqlstate: '42701',
        error: `column "${name}" of relation "${table}" already exists, so "${step.source}" cannot run. Nothing was applied.`,
        statement: step.source,
        hint:
          `${now ? `${table}.${name} is ${now} now. ` : ''}` +
          `${declared ? `To change its type, ALTER TABLE ${table} ALTER COLUMN ${name} TYPE ${declared}. ` : ''}` +
          `To keep it as it is, leave the statement out or write ADD COLUMN IF NOT EXISTS. get_table_schema shows what ${table} has now.`,
        applied: [],
      }
    }
    if (step.tool === 'drop_column') cols.delete(String(step.args.columnName ?? ''))
    if (step.tool === 'rename_column') {
      const from = String(step.args.oldName ?? '')
      if (cols.has(from)) {
        cols.set(String(step.args.newName ?? ''), cols.get(from)!)
        cols.delete(from)
      }
    }
  }
  return {
    ok: true,
    planned: planned.filter((p) => ![...skipped].some((s) => p.source === s || p.source.startsWith(`${s} → `))),
    notes: [...notes, ...planned.flatMap((p) => p.notes ?? [])],
  }
}

/** Run a checked plan in order, stopping at the first failure. */
export async function runPlan(
  planned: PlannedAction[],
  notes: string[],
  run: StepRunner,
): Promise<MigrationFailure | MigrationSuccess> {
  const applied: AppliedStep[] = []
  for (let i = 0; i < planned.length; i++) {
    const step = planned[i]
    let result: { ok: boolean; summary: string }
    try {
      result = await run(step)
    } catch (err) {
      result = { ok: false, summary: err instanceof Error ? err.message : 'Dispatch failed' }
    }
    if (!result.ok) {
      return {
        ok: false,
        code: 'MIGRATION_FAILED',
        error: `Migration stopped at: ${step.source}`,
        detail: result.summary,
        applied,
        remaining: planned.slice(i + 1).map((p) => p.source),
        hint: applied.length
          ? 'The statements in `applied` DID take effect — do not replay them. Fix the failing statement and re-send only what remains.'
          : 'Nothing was applied.',
      }
    }
    applied.push({ statement: step.source, tool: step.tool, summary: result.summary })
  }
  const statements = countStatements(applied.map((a) => a.statement))
  // Every statement left as it was (IF NOT EXISTS on what is there): said as such,
  // not as "Applied 0 statements".
  if (applied.length === 0) {
    return { ok: true, summary: notes.length ? `Nothing changed: ${notes.join(' ')}` : 'Nothing changed.', applied, notes }
  }
  return {
    ok: true,
    summary:
      `Applied ${statements} statement${statements === 1 ? '' : 's'}` +
      (applied.length !== statements ? ` (${applied.length} steps)` : '') + ': ' +
      applied.map((a) => a.summary).join(' · ') +
      (notes.length ? ` (${notes.join(' ')})` : ''),
    applied,
    notes,
  }
}

/**
 * How many statements, as written, these steps came from. One statement can
 * make several steps (`<stmt> → UNIQUE (…)`); counting steps said "Applied 22
 * statement(s)" for a branch whose merge then said 16 (production QA,
 * 2026-11-09).
 */
export function countStatements(sources: string[]): number {
  return new Set(sources.map((s) => s.split(' → ')[0])).size
}

/**
 * The whole SQL statements that fully applied, in order.
 *
 * One statement may expand into several steps (`<stmt> → UNIQUE (…)`); it
 * counts only once every one of its steps applied. This is what a branch
 * records and what its merge replays.
 */
export function fullyAppliedStatements(planned: PlannedAction[], applied: AppliedStep[]): string[] {
  const statementOf = (source: string) => source.split(' → ')[0]
  const appliedSources = new Set(applied.map((a) => a.statement))
  const order: string[] = []
  const complete = new Map<string, boolean>()
  for (const step of planned) {
    const stmt = statementOf(step.source)
    if (!complete.has(stmt)) { complete.set(stmt, true); order.push(stmt) }
    if (!appliedSources.has(step.source)) complete.set(stmt, false)
  }
  return order.filter((s) => complete.get(s))
}

/** "apply_migration: CREATE TABLE refunds (…) and 2 more statements" */
export function migrationTitle(planned: PlannedAction[]): string {
  const statements = [...new Set(planned.map((p) => p.source.split(' → ')[0]))]
  const first = statements[0]?.replace(/\s+/g, ' ').trim() ?? ''
  const head = first.length > 90 ? `${first.slice(0, 89)}…` : first
  const more = statements.length - 1
  return `apply_migration: ${head}${more > 0 ? ` and ${more} more statement${more === 1 ? '' : 's'}` : ''}`
}

/**
 * Steps an agent's migration may not run on production by itself, because a
 * person reviews them first:
 *   - dropping a constraint, or an index that enforces uniqueness, loses no row
 *     but changes which rows production accepts;
 *   - dropping a column removes what apps read and write, and its values leave
 *     the table (kept with the change, so restoring brings them back);
 *   - changing a column's type changes what production accepts and returns,
 *     and PostgreSQL rewrites the table for most types while reads and writes
 *     on it wait (the values before are kept with the change too).
 * The migration is held, whole and exactly as sent, in the project's approval
 * queue, and approving it runs it; on a protected production the agent makes
 * it on a branch instead, and the merge a person approves carries it over. A
 * merge, and a migration a person approved, run it.
 *
 * Dropping an ordinary index changes how fast queries run and never what data
 * is allowed, so it runs: online (DROP INDEX CONCURRENTLY, so no query waits on
 * it), as a governed change that restoring puts back.
 */
const REVIEWED_BEFORE_PRODUCTION = new Set(['drop_index', 'drop_constraint', 'drop_column', 'alter_column_type'])

/**
 * Whether the index a step drops is an ordinary one: not unique, not the
 * primary key, behind no constraint. An index that is not there is left to the
 * executor, which says so (or, with IF EXISTS, treats it as done).
 */
async function dropsOrdinaryIndex(projectId: string, schema: string, step: PlannedAction): Promise<boolean> {
  if (step.tool !== 'drop_index') return false
  const name = String(step.args.indexName ?? '')
  if (!name) return false
  const { workspaceRawClient } = await import('@/lib/data-plane/regional')
  const db = await workspaceRawClient(projectId)
  const rows = await db.$queryRawUnsafe<Array<{ ordinary: boolean }>>(
    `SELECT NOT ix.indisunique AND NOT ix.indisprimary
            AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid) AS ordinary
       FROM pg_class i
       JOIN pg_index ix ON ix.indexrelid = i.oid
       JOIN pg_namespace n ON n.oid = i.relnamespace
      WHERE n.nspname = $1 AND i.relname = $2`,
    schema,
    name,
  )
  return rows.length === 0 || rows[0].ordinary === true
}

/** Why a person reviews a step before production runs it, in the words the approval card shows. */
function whyReviewed(step: PlannedAction): string {
  switch (step.tool) {
    case 'drop_index':
      return 'It removes a unique index, which changes which rows production accepts.'
    case 'drop_column':
      return 'It drops a column that apps may read or write. Its values are kept with the change, and restoring the state before it brings them back.'
    case 'alter_column_type':
      return 'It changes a column\'s type, which changes what production accepts and returns; PostgreSQL rewrites the table for ' +
        'most type changes, and reads and writes on it wait until that finishes. The values before are kept with the change, ' +
        'and restoring puts them back.'
    default:
      return 'It removes a constraint, which changes which rows production accepts.'
  }
}

function needsReview(planned: PlannedAction[], held: PlannedAction[]): MigrationNeedsReview {
  const first = held[0].source.split(' → ')[0]
  const more = new Set(held.map((p) => p.source.split(' → ')[0])).size - 1
  return {
    ok: false,
    code: 'NEEDS_REVIEW',
    error:
      `A person reviews "${first}"${more > 0 ? ` and ${more} more statement${more === 1 ? '' : 's'}` : ''} ` +
      `before ${more > 0 ? 'they run' : 'it runs'} on production. Nothing was applied.`,
    reasons: [...new Set(held.map(whyReviewed))],
    statements: [...new Set(planned.map((p) => p.source.split(' → ')[0]))],
    applied: [],
  }
}

/**
 * Apply a migration to a project's MAIN schema through the brain's dispatch,
 * so approval gates, the intent ledger and rollback behave exactly as a typed
 * call would. `agentSurface` marks a coding agent as the caller, which is what
 * the protected-production gate in dispatchTool keys on, and what holds a step
 * in REVIEWED_BEFORE_PRODUCTION for a person; a merge replay, and a migration
 * a person approved, do not set it.
 */
export async function applyMigrationToMain(
  projectId: string,
  userId: string,
  sql: string,
  opts: {
    agentSurface?: boolean
    workspaceSchema: string
    /**
     * A merge a person approved: the endpoints Backenly generates that each
     * created table may register, by table (lib/branches/engine.ts). Handed to
     * its CREATE_TABLE, which registers exactly those or fails.
     */
    approvedEndpoints?: Record<string, string[]>
  },
): Promise<MigrationOutcome> {
  // A project whose own migrations write its schema and security runs them
  // over its read-write connection, exactly as written. This turns SQL into
  // Backenly's typed actions, which add the platform's own columns to every
  // table they create (executeCreateTable), so it does not run there at all,
  // whoever calls it: an agent, the brain, or a merge replay.
  const { isCustomerManaged, CUSTOMER_MANAGED_CODE } = await import('@/lib/security/security-mode')
  if (await isCustomerManaged(projectId)) {
    return {
      ok: false,
      code: CUSTOMER_MANAGED_CODE,
      error:
        "This project's schema and security are managed by its own migrations, so apply_migration does not run " +
        'here: it would add Backenly\'s own columns (id, "createdAt", "updatedAt", deleted_at) to every table it ' +
        'creates. Nothing was applied.',
      hint:
        "Run the migration over the project's read-write database connection (get_database_credentials gives it): " +
        'it runs exactly as written, and Backenly records the change.',
      applied: [],
    }
  }
  const plan = planMigration(sql)
  if (!plan.ok) return plan as MigrationRefusal
  const planned = (plan as { ok: true; planned: PlannedAction[] }).planned
  // Production is live: every index it loses goes CONCURRENTLY, whoever asked.
  for (const step of planned) if (step.tool === 'drop_index') step.args = { ...step.args, online: true }
  if (opts.approvedEndpoints) {
    for (const step of planned) {
      if (step.tool !== 'create_table') continue
      const table = String(step.args.tableName ?? '').toLowerCase().trim()
      step.args = { ...step.args, approvedEndpoints: opts.approvedEndpoints[table] ?? [] }
    }
  }
  const named = tablesNamed(planned)
  const existing = await existingTables(projectId, opts.workspaceSchema, named)
  const checked = checkPlan(planned, existing, undefined, await existingColumns(projectId, opts.workspaceSchema, named))
  if (!checked.ok) return checked as MigrationRefusal
  const refused =
    (await refusedDrop(projectId, opts.workspaceSchema, planned)) ??
    (await refusedExtension(projectId, planned)) ??
    (await refusedSqlFunctionSteps(projectId, planned))
  if (refused) return refused
  const ok = checked as Extract<typeof checked, { ok: true }>
  // Checked first, so what a person is asked to approve is a migration that
  // would run as it stands.
  if (opts.agentSurface === true) {
    const held: PlannedAction[] = []
    for (const step of ok.planned) {
      if (!REVIEWED_BEFORE_PRODUCTION.has(step.tool)) continue
      if (await dropsOrdinaryIndex(projectId, opts.workspaceSchema, step)) continue
      held.push(step)
    }
    if (held.length > 0) return needsReview(ok.planned, held)
  }
  const { dispatchTool } = await import('@/lib/ai/brain/tools')
  const run = () => runPlan(ok.planned, ok.notes, (step) =>
    dispatchTool(step.tool, step.args, {
      projectId,
      userId,
      sessionToken: undefined,
      destructiveConfirmed: false,
      mcpOwnerConfirmed: true,
      agentSurface: opts.agentSurface === true,
      // The parser produced this exact action. On failure, return the source
      // statement to the migration caller rather than model-replanning it.
      allowReplan: false,
      createdThisTurn: new Set<string>(),
    }),
  )

  const { withGovernedChange } = await import('@/lib/changes/ledger')
  const { ChangeInProgressError } = await import('@/lib/changes/lock')
  const plannedStatements = countStatements(ok.planned.map((p) => p.source))
  try {
    const { result, change } = await withGovernedChange(
      {
        projectId,
        title: migrationTitle(ok.planned),
        // The title quotes the first statement, which can carry values: for a
        // project kept in another region the record says only how many.
        regionalTitle: `apply_migration: ${plannedStatements} statement${plannedStatements === 1 ? '' : 's'}`,
      },
      run,
      (outcome) => ({
        ok: outcome.ok,
        ...(outcome.ok ? {} : { error: `${(outcome as MigrationFailure).error} ${(outcome as MigrationFailure).detail}` }),
        steps: [
          ...outcome.applied.map((a) => ({ statement: a.statement, tool: a.tool, summary: a.summary, ok: true })),
          ...(outcome.ok ? [] : [{ statement: (outcome as MigrationFailure).error.replace(/^Migration stopped at: /, ''), summary: (outcome as MigrationFailure).detail, ok: false }]),
        ],
      }),
    )
    if (!change) return result
    const failing = change.verification?.checks.find((c) => c.outcome === 'contradicted')
    const recorded: MigrationChange = {
      id: change.id,
      seq: change.seq,
      status: change.status,
      verified: change.status === 'healthy',
      ...(failing ? { reason: `${failing.label}: ${failing.detail}` } : {}),
      ...(change.recovery?.recoverySeq ? { recoverySeq: change.recovery.recoverySeq } : {}),
      ...(change.recovery?.approvalId ? { approvalId: change.recovery.approvalId } : {}),
      ...(change.recovery && !failing ? { reason: change.recovery.explanation } : {}),
    }
    const ranSteps = result.ok ? (result as MigrationSuccess).applied : (result as MigrationFailure).applied

    // Applied, then failed protected verification.
    if (result.ok && change.recovery) {
      const base = {
        ok: false as const,
        code: 'VERIFICATION_FAILED' as const,
        error: `The migration applied, then failed production verification: ${recorded.reason ?? 'see the change'}.`,
        detail: change.recovery.explanation,
        remaining: [],
        change: recorded,
      }
      if (change.status === 'recovered') {
        const stays = keptByRestore(ranSteps)
        return {
          ...base,
          applied: stays,
          rolledBack: undoneByRestore(ranSteps),
          recovered: true,
          hint:
            `Nothing from this migration${stays.length ? ' but its extensions' : ''} is in effect: Backenly restored the state before it and verified it ` +
            `(change #${change.seq}, recovery #${change.recovery.recoverySeq}). Fix what verification found, then send the migration again.` +
            (stays.length ? EXTENSIONS_STAY : ''),
        }
      }
      return {
        ...base,
        applied: ranSteps,
        recovered: false,
        hint:
          change.status === 'awaiting_approval'
            ? `The migration is still in effect. Recovering it would affect data written since it applied, so a person decides` +
              `${change.recovery.approvalId ? `: poll check_approval { id: "${change.recovery.approvalId}" }` : ''}. Do not replay it.`
            : 'The migration is still in effect and needs a person to look at it. Do not replay it.',
      }
    }
    if (result.ok) {
      const success = result as MigrationSuccess
      return {
        ...success,
        change: recorded,
        notes: [
          ...success.notes,
          ...(change.status === 'unverified' ? ['Applied, but protected verification could not run, so it is not verified.'] : []),
          ...(await createdTableReviewNotes(projectId, ok.planned)),
        ],
      }
    }

    // Failed part-way.
    const failure = result as MigrationFailure
    if (change.status === 'recovered') {
      const stays = keptByRestore(failure.applied)
      const undone = undoneByRestore(failure.applied)
      return {
        ...failure,
        applied: stays,
        rolledBack: undone,
        recovered: true,
        change: recorded,
        hint:
          `${stays.length ? 'Nothing but its extensions was applied' : 'Nothing was applied'}. The ${undone.length} statement(s) that ran before the failure were restored ` +
          `to the checkpoint automatically (change #${change.seq}, recovery #${change.recovery?.recoverySeq}). ` +
          'Fix the failing statement and send the whole migration again.' + (stays.length ? EXTENSIONS_STAY : ''),
      }
    }
    if (change.recovery) {
      return {
        ...failure,
        change: recorded,
        recovered: false,
        hint:
          'The statements in `applied` DID take effect, and restoring the checkpoint automatically was not possible ' +
          `(${change.recovery.explanation}) — do not replay them. A person decides from History.`,
      }
    }
    return { ...failure, change: recorded }
  } catch (err) {
    if (err instanceof ChangeInProgressError) {
      return {
        ok: false,
        code: err.code,
        error: err.message,
        hint: 'Another schema change is being applied to this project. Nothing was applied; send the migration again in a moment.',
        applied: [],
      }
    }
    throw err
  }
}

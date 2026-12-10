/**
 * GLOBAL FOREIGN KEY REPAIR
 * =========================
 * After a batch of tables is created, scans every table in the workspace for
 * columns that look like FK references (userId, postId, order_id, etc.) and
 * adds actual FOREIGN KEY constraints if the referenced table exists but the
 * constraint is missing.
 *
 * Uses ON DELETE CASCADE ON UPDATE CASCADE as the default rule here.
 * Uses ON DELETE SET NULL for optional assignment columns (assigned_to, actor_id).
 *
 * A key added for one finding, after a person approves it (repairForeignKeyColumn,
 * previewed by plannedCascadeRule), defaults to ON DELETE NO ACTION instead:
 * PostgreSQL's own default, so deleting a parent is refused while rows still
 * point at it. Hack Hour rehearsal on production, 2026-12-10: the finding for
 * a reporting column offered ON DELETE CASCADE, so approving it would have made
 * deleting a customer delete their order items too, inferred from a column name.
 */

import { deriveFkBase, foreignKeyTypesMatch } from '@/lib/db/fk-shape'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { asWorkspaceOwner } from '@/lib/data-plane/as-owner'
import { postgresWords, refusedByExistingRows, sqlStateOf } from '@/lib/db/existing-rows'
import { SAFE_IDENT } from '@/lib/db/sql-expression'
import { quoteIdent } from '@/lib/security/workspace-schema'

/**
 * Failure codes of a key that cannot be made as things are, whatever is tried
 * again: the two columns' types do not link, or the table referenced has no
 * `id`. An approval answers these as a refusal with its reason, not as a
 * server fault (app/api/projects/[id]/health/approve).
 */
export const KEY_CANNOT_BE_MADE_CODES: ReadonlySet<string> = new Set(['INCOMPATIBLE_TYPES', 'REFERENCED_KEY_NOT_FOUND'])

/** What a person is told when a column's type cannot be linked to the key's. */
function typesDoNotLink(table: string, column: string, columnType: string, refTable: string, keyType: string): string {
  return (
    `"${table}"."${column}" is ${columnType} and "${refTable}"."id" is ${keyType}, and PostgreSQL cannot link ` +
    `columns of those two types with a foreign key, so none was added and nothing changed. ` +
    `To link them, change the column's type to ${keyType} first.`
  )
}

/**
 * The type of every column in a project's schema, as `table.column` → the
 * catalog's type name (uuid, text, int4, …), for telling whether a key can be
 * made before one is offered or attempted (foreignKeyTypesMatch).
 */
export async function loadWorkspaceColumnTypes(projectId: string): Promise<Map<string, string>> {
  const db = await workspaceRawClient(projectId)
  const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
  const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
  const rows = await db.$queryRawUnsafe<{ table_name: string; column_name: string; udt_name: string }[]>(
    `SELECT table_name, column_name, udt_name FROM information_schema.columns WHERE table_schema = $1`,
    postgresSchema,
  )
  return new Map(rows.map((r) => [`${r.table_name}.${r.column_name}`, r.udt_name]))
}

/**
 * Whether a foreign key from `table.column` to `refTable.id` can be made, by
 * the two columns' types: yes, or why not. Unknown types (a column that is not
 * there) are left for the statement itself to refuse.
 */
export function keyCanBeMade(
  types: ReadonlyMap<string, string>,
  table: string,
  column: string,
  refTable: string,
): { ok: true } | { ok: false; code: 'INCOMPATIBLE_TYPES' | 'REFERENCED_KEY_NOT_FOUND'; message: string } {
  const columnType = types.get(`${table}.${column}`)
  const keyType = types.get(`${refTable}.id`)
  if (keyType === undefined) {
    return {
      ok: false,
      code: 'REFERENCED_KEY_NOT_FOUND',
      message: `"${refTable}" has no "id" column to reference, so no foreign key was added and nothing changed.`,
    }
  }
  if (columnType !== undefined && !foreignKeyTypesMatch(columnType, keyType)) {
    return { ok: false, code: 'INCOMPATIBLE_TYPES', message: typesDoNotLink(table, column, columnType, refTable, keyType) }
  }
  return { ok: true }
}

/**
 * Whether an open offer to add a foreign key on `table.column` no longer
 * holds, judged only by what was read from the live schema:
 *   - the key now exists;
 *   - the column is gone;
 *   - the column names no table of this project (an external or polymorphic id);
 *   - the column's type cannot be linked to the key it would point at, or that
 *     table has no `id`. Counted only when `columnTypes` was read and holds the
 *     column's own type: types that could not be read settle nothing.
 * The observer withdraws such an offer (lib/services/workspace-observer.ts);
 * one still genuinely missing its key is left alone.
 */
export function missingKeyOfferIsSettled(offer: {
  table: string
  column: string
  /** `table.column` of every existing foreign key. */
  keyed: ReadonlySet<string>
  /** `table.column` of every existing column. */
  columns: ReadonlySet<string>
  tableNameMap: Map<string, string>
  columnTypes: ReadonlyMap<string, string> | null
}): boolean {
  const key = `${offer.table}.${offer.column}`
  if (offer.keyed.has(key) || !offer.columns.has(key)) return true
  const target = resolveReferencedTable(offer.column, offer.tableNameMap, offer.table)
  if (!target) return true
  return Boolean(offer.columnTypes?.has(key)) && !keyCanBeMade(offer.columnTypes!, offer.table, offer.column, target).ok
}

/**
 * Whether every name a key would be built from is a plain identifier. The keys
 * are added as the platform's own role, so a table or column name is never put
 * into the statement unless it is one (and it is quoted even then).
 */
const plainIdentifiers = (...names: string[]) => names.every((n) => typeof n === 'string' && SAFE_IDENT.test(n))

/** A key added to a populated table reads all of it; a large one takes a while. */
const KEY_TIMEOUT_MS = 10 * 60_000

const SET_NULL_COLUMNS = ['assigned_to', 'assignee_id', 'updated_by', 'deleted_by', 'approved_by', 'actor_id']

/**
 * Semantic-role columns that don't match a table by name but conventionally
 * reference the users table (e.g. sellerId, buyerId, authorId).
 * Key: the inferred base from the column name (lower-case, no "id" suffix).
 * Value: the canonical table it references.
 */
const ROLE_TO_TABLE: Record<string, string> = {
  seller: 'users',
  buyer: 'users',
  author: 'users',
  creator: 'users',
  owner: 'users',
  reviewer: 'users',
  approver: 'users',
  sender: 'users',
  recipient: 'users',
  requester: 'users',
  follower: 'users',
  following: 'users',
  publisher: 'users',
  moderator: 'users',
  operator: 'users',
}

/**
 * Qualifier prefixes that describe a *role* the referenced row plays, not a
 * different table. `parent_post_id` still points at `posts`; `reply_message_id`
 * still points at `messages`. Stripping the qualifier lets the resolver find the
 * real target — which for threaded / hierarchical data is the column's OWN table
 * (a self-reference). Without this, every `parent_*_id` / `child_*_id` column
 * fell through unresolved and got dumped into the human review queue.
 */
const SELF_REF_QUALIFIERS = [
  'parent', 'child', 'reply', 'original', 'source', 'target',
  'related', 'ref', 'root', 'sub', 'next', 'prev', 'previous',
]

/**
 * Directional qualifiers (from_user_id, to_account_id) describe which end of
 * an edge the referenced row sits on, never a different table. Unlike
 * SELF_REF_QUALIFIERS they are only meaningful with a remainder — a bare
 * `from_id` / `to_id` names no target table, so it stays unresolved (human
 * review) rather than guessing a self-reference that is usually wrong for
 * edge tables (follows.from_id points at users, not follows).
 */
const DIRECTIONAL_QUALIFIERS = ['from', 'to']

/**
 * Strip a leading role qualifier from an FK base. Returns:
 *   • the remaining base   (`parent_post` → `post`)
 *   • ''                   for a bare qualifier (`parent` → self-ref to host table)
 *   • null                 when there is no qualifier to strip
 */
function stripLeadingQualifier(base: string): string | null {
  for (const q of SELF_REF_QUALIFIERS) {
    if (base === q) return ''
    if (base.startsWith(`${q}_`)) return base.slice(q.length + 1)
  }
  for (const q of DIRECTIONAL_QUALIFIERS) {
    // No bare form: `from_id` alone resolves to nothing (see the const's doc).
    if (base.startsWith(`${q}_`)) return base.slice(q.length + 1)
  }
  return null
}

/**
 * Which cascade rule the repair WOULD apply, without applying anything.
 *
 * Exported so the detector can state it in the finding, and that matters more
 * than it looks. `missing_fk` used to be classified `auto`, so this heuristic
 * ran unattended — and its default branch is ON DELETE CASCADE. The autonomous
 * repair was therefore deciding, from a column name, that deleting a user row
 * should silently delete every row that references it. That is a destructive
 * change to application semantics chosen by inference, which is exactly the
 * class of change that has to be proposed rather than performed.
 *
 * The type is now approval-gated and the approval names the target table AND
 * this rule, so the owner approves the actual behaviour rather than the word
 * "constraint". Same function on both sides, so the preview cannot drift from
 * what runs.
 */
export function plannedCascadeRule(
  columnName: string,
  tableName: string,
  opts?: { selfRef?: boolean; nullable?: boolean },
): { onDelete: string; onUpdate: string } {
  return getCascadeRule(columnName, tableName, { ...opts, otherwise: 'NO ACTION' })
}

function getCascadeRule(
  columnName: string,
  tableName: string,
  /** `otherwise`: the rule when nothing below names one (see the header). */
  opts?: { selfRef?: boolean; nullable?: boolean; otherwise?: 'CASCADE' | 'NO ACTION' },
): { onDelete: string; onUpdate: string } {
  const otherwise = opts?.otherwise ?? 'CASCADE'
  const colLower = columnName.toLowerCase()
  const tableLower = tableName.toLowerCase()

  // Self-referential FK (parent_post_id → posts): a CASCADE here means deleting
  // one row silently wipes its entire subtree (delete a post → lose the whole
  // reply thread). Prefer SET NULL (orphan the children, fully reversible) when
  // the column is nullable — which self-reference columns virtually always are,
  // since root rows have no parent. Fall back to CASCADE only when the column is
  // NOT NULL and SET NULL is physically impossible.
  if (opts?.selfRef) {
    return opts.nullable === false
      ? { onDelete: otherwise, onUpdate: 'CASCADE' }
      : { onDelete: 'SET NULL', onUpdate: 'CASCADE' }
  }

  // Audit/log tables: SET NULL (preserve history)
  if (tableLower.includes('log') || tableLower.includes('audit') || tableLower.includes('history')) {
    if (colLower.includes('actor') || colLower.includes('user_id')) {
      return { onDelete: 'SET NULL', onUpdate: 'CASCADE' }
    }
  }

  // Optional assignment columns: SET NULL
  if (SET_NULL_COLUMNS.some(c => colLower === c || colLower.endsWith(c))) {
    return { onDelete: 'SET NULL', onUpdate: 'CASCADE' }
  }

  // Default: `otherwise` (CASCADE for a build's keys, NO ACTION for a finding's)
  return { onDelete: otherwise, onUpdate: 'CASCADE' }
}

export interface FKRepairResult {
  repaired: number
  failed: number
  details: Array<{ table: string; column: string; refTable: string; cascadeRule: string; success: boolean }>
  summaryMessage: string
}

export async function repairForeignKeysGlobally(projectId: string): Promise<number> {
  const result = await repairForeignKeysWithDetails(projectId)
  return result.repaired
}

/**
 * Derive the FK "base" name from a column: user_id → user, postId → post,
 * sellerId → seller. Returns null when the column is not FK-shaped (or is the
 * primary key `id`). Shared by the autonomy drift-detector and the single-column
 * repair so both infer the referenced table with identical rules.
 */
// Re-exported, not redefined. The table editor needs the same rule to avoid
// offering a foreign key the executor will refuse, and a second copy of it in
// the UI is exactly the hand-synced drift this repo has paid for before.
export { deriveFkBase } from '@/lib/db/fk-shape'

/**
 * Build a case-insensitive map (lowercase → actual DB name) of every base table
 * in a workspace schema. Used to resolve a column's referenced table.
 */
export async function buildWorkspaceTableNameMap(projectId: string): Promise<Map<string, string>> {
  const db = await workspaceRawClient(projectId)
  const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
  const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
  const rows = await db.$queryRawUnsafe<{ table_name: string }[]>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
    postgresSchema,
  )
  const map = new Map<string, string>()
  for (const { table_name } of rows) map.set(table_name.toLowerCase(), table_name)
  return map
}

/**
 * Resolve the table a FK-shaped column references, using the same precedence as
 * the global repair: plural match → exact match → semantic-role map (sellerId →
 * users). Returns the actual (correctly-cased) table name, or null.
 *
 * `hostTable` is the table the column lives on. It lets bare qualifier columns
 * (`parent_id`, `child_id`) resolve to a self-reference, and lets qualified
 * columns (`parent_post_id`) resolve to their real target even when that target
 * is their own table. Optional so existing callers keep working.
 */
export function resolveReferencedTable(
  columnName: string,
  tableNameMap: Map<string, string>,
  hostTable?: string,
): string | null {
  const base = deriveFkBase(columnName)
  if (!base) return null

  const lookup = (b: string): string | null =>
    tableNameMap.get(`${b}s`) ??
    tableNameMap.get(b) ??
    (ROLE_TO_TABLE[b] ? tableNameMap.get(ROLE_TO_TABLE[b]) ?? null : null) ??
    null

  // 1) Direct resolution (unchanged behaviour): parent_post → parent_posts?
  const direct = lookup(base)
  if (direct) return direct

  // 2) Role-qualifier resolution: parent_post → post → posts (a self-reference
  //    when it lands back on the host table); parent_category on products →
  //    categories (a normal cross-table FK).
  const stripped = stripLeadingQualifier(base)
  if (stripped === '') {
    // Bare qualifier (parent_id / child_id) → references the host table itself.
    if (!hostTable) return null
    return tableNameMap.get(hostTable.toLowerCase()) ?? hostTable
  }
  if (stripped) {
    const viaQualifier = lookup(stripped)
    if (viaQualifier) return viaQualifier
  }

  // 3) `<anything>_user` (blocked_user, invited_user, mentioned_user, …)
  //    conventionally references the auth users table — AI-built social/
  //    messaging schemas produce these constantly. `external_*` is excluded:
  //    external_user_id is an identifier from another system, not a row here.
  if (base.endsWith('_user') && !base.startsWith('external')) {
    return tableNameMap.get('users') ?? tableNameMap.get('user') ?? null
  }

  return null
}

/**
 * Add a FOREIGN KEY constraint for a SINGLE column — the per-finding repair the
 * autonomy auto-fix engine calls (via the ADD_CONSTRAINT executor) when it
 * detects a `*_id` column with no FK constraint.
 *
 * Reuses the global repair's cascade rules and `fk_<table>_<base>` naming so a
 * column fixed here is identical to one fixed in a batch pass. Idempotent: a
 * column that already has the FK reports success without re-applying.
 */
export async function repairForeignKeyColumn(
  projectId: string,
  tableName: string,
  columnName: string,
  referencedTable?: string,
): Promise<{ success: boolean; message: string; referencedTable?: string; code?: string }> {
  const db = await workspaceRawClient(projectId)
  const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
  const { postgresSchema } = getWorkspaceDatabaseNames(projectId)

  const base = deriveFkBase(columnName)
  if (!base) {
    return { success: false, message: `Column "${columnName}" is not a foreign-key-shaped column — nothing to constrain.` }
  }

  // Resolve the referenced table when the caller did not supply one. Pass the
  // host table so self-referential columns (parent_post_id → posts) resolve
  // instead of falling through as "unknown target".
  let refTable = referencedTable
  if (!refTable) {
    const map = await buildWorkspaceTableNameMap(projectId)
    refTable = resolveReferencedTable(columnName, map, tableName) ?? undefined
  }
  if (!refTable) {
    return {
      success: false,
      message: `Could not determine which table "${tableName}.${columnName}" should reference — no matching table found. Leave it, or ask your coding agent to add the relation explicitly.`,
    }
  }
  // The names become part of a statement run as the platform's own role: each
  // must be a plain identifier, and the table referenced must be one of this
  // project's own. Nothing runs otherwise.
  if (!plainIdentifiers(tableName, columnName, refTable)) {
    return {
      success: false,
      code: 'INVALID_IDENTIFIER',
      message: 'A table or column name is not a plain identifier (letters, digits and underscores), so no foreign key was added.',
    }
  }
  const refExists = await db.$queryRawUnsafe<{ one: number }[]>(
    `SELECT 1 AS one FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2 LIMIT 1`,
    postgresSchema, refTable,
  ).catch(() => [])
  if (refExists.length === 0) {
    return {
      success: false,
      code: 'REFERENCED_TABLE_NOT_FOUND',
      message: `There is no table "${refTable}" in this project, so no foreign key was added.`,
    }
  }

  // The two columns' types must be ones PostgreSQL can link. Asked here, so the
  // answer is a sentence about the two columns rather than PostgreSQL's refusal
  // of the statement.
  const types = await loadWorkspaceColumnTypes(projectId).catch(() => null)
  const linkable = types ? keyCanBeMade(types, tableName, columnName, refTable) : null
  if (linkable !== null && linkable.ok === false) {
    return { success: false, code: linkable.code, message: linkable.message, referencedTable: refTable }
  }

  // Self-references (parent_post_id → posts) are a legitimate, common shape for
  // threaded / hierarchical data — no longer skipped. The cascade rule below is
  // chosen to keep them non-destructive.
  const isSelfRef = refTable.toLowerCase() === tableName.toLowerCase()

  // Idempotency: skip if a FK already exists on this column.
  const existing = await db.$queryRawUnsafe<{ one: number }[]>(
    `SELECT 1 AS one
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema AND tc.table_name = kcu.table_name
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = $1 AND tc.table_name = $2 AND kcu.column_name = $3
      LIMIT 1`,
    postgresSchema, tableName, columnName,
  ).catch(() => [])
  if (existing.length > 0) {
    return { success: true, message: `Foreign key on "${tableName}.${columnName}" already exists.`, referencedTable: refTable }
  }

  // A self-referential SET NULL rule needs a nullable column; check before choosing.
  let nullable = true
  if (isSelfRef) {
    const nn = await db.$queryRawUnsafe<{ is_nullable: string }[]>(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2 AND column_name = $3 LIMIT 1`,
      postgresSchema, tableName, columnName,
    ).catch(() => [])
    nullable = nn[0]?.is_nullable !== 'NO'
  }

  const cascade = getCascadeRule(columnName, tableName, { selfRef: isSelfRef, nullable, otherwise: 'NO ACTION' })
  const cascadeStr = `ON DELETE ${cascade.onDelete} ON UPDATE ${cascade.onUpdate}`
  const constraintName = `fk_${tableName}_${base}`.replace(/[^a-z0-9_]/gi, '_').slice(0, 63)

  try {
    // With every row in view (lib/data-plane/as-owner.ts): PostgreSQL checks a
    // key added to existing rows with one query under the tables' row-level
    // security, so as nobody `users` was empty and every key failed with 23503.
    await asWorkspaceOwner(
      db,
      (tx) => tx.$executeRawUnsafe(
        `ALTER TABLE ${quoteIdent(postgresSchema)}.${quoteIdent(tableName)}
         ADD CONSTRAINT ${quoteIdent(constraintName)}
         FOREIGN KEY (${quoteIdent(columnName)}) REFERENCES ${quoteIdent(postgresSchema)}.${quoteIdent(refTable)}(id) ${cascadeStr}`,
      ),
      { timeoutMs: KEY_TIMEOUT_MS },
    )
    return {
      success: true,
      message: `Foreign key added: ${tableName}.${columnName} → ${refTable}.id (${cascadeStr})`,
      referencedTable: refTable,
    }
  } catch (err: any) {
    const words = postgresWords(err)
    if (words.includes('already exists')) {
      return { success: true, message: `Foreign key on "${tableName}.${columnName}" already exists.`, referencedTable: refTable }
    }
    if (refusedByExistingRows(err)) {
      return {
        success: false,
        code: 'EXISTING_ROWS_VIOLATE',
        message:
          `Some rows in ${tableName} have a ${columnName} that matches no row in ${refTable}, so the foreign key ` +
          `was not added and nothing changed. Correct or remove those rows first (PostgreSQL: ${words}).`,
      }
    }
    // 42804: PostgreSQL's own word that the two types cannot be linked, for a
    // pair the check above let through.
    if (sqlStateOf(err) === '42804') {
      return {
        success: false,
        code: 'INCOMPATIBLE_TYPES',
        message:
          `PostgreSQL cannot link "${tableName}"."${columnName}" to "${refTable}"."id" with a foreign key, because their ` +
          `types differ, so none was added and nothing changed (PostgreSQL: ${words}).`,
        referencedTable: refTable,
      }
    }
    return { success: false, message: `Could not add the foreign key ${tableName}.${columnName} → ${refTable}.id: ${words}` }
  }
}

export async function repairForeignKeysWithDetails(projectId: string): Promise<FKRepairResult> {
  const db = await workspaceRawClient(projectId)
  const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
  const { postgresSchema } = getWorkspaceDatabaseNames(projectId)

  const details: FKRepairResult['details'] = []
  let repaired = 0
  let failed = 0

  try {
    // Get all tables in this workspace
    const tableRows = await db.$queryRawUnsafe<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
      postgresSchema
    )
    // Use case-insensitive Map: lowercase key → actual quoted table name in DB
    // This fixes the silent bug where tables created as "Tasks" (PascalCase) were
    // never matched by lookups for "tasks" (lowercase), producing 0 FK constraints.
    const tableNameMap = new Map<string, string>() // lowercase → actual name
    for (const { table_name } of tableRows) {
      tableNameMap.set(table_name.toLowerCase(), table_name)
    }

    // Get all columns across all tables (is_nullable drives the self-ref rule)
    const allCols = await db.$queryRawUnsafe<{ table_name: string; column_name: string; is_nullable: string }[]>(
      `SELECT table_name, column_name, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND column_name != 'id'`,
      postgresSchema
    )

    // Get all existing FK constraints
    const existingFKs = await db.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
      `SELECT kcu.table_name, kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema AND tc.table_name = kcu.table_name
       WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1`,
      postgresSchema
    )
    const fkSet = new Set(existingFKs.map(r => `${r.table_name}.${r.column_name}`))
    // Every column's type, so a key PostgreSQL would refuse is not attempted.
    const columnTypes = await loadWorkspaceColumnTypes(projectId)
    // Tables declared in SQL keep exactly the keys their statement declared
    // (lib/db/declared-tables.ts). If that cannot be read, nothing is repaired
    // this time: the repair runs again after the next table is created.
    const { tablesDeclaredInSql } = await import('@/lib/db/declared-tables')
    const declared = await tablesDeclaredInSql(projectId).catch(() => null)
    if (!declared) {
      return { repaired: 0, failed: 0, details: [], summaryMessage: 'Foreign-key repair skipped: the tables declared in SQL could not be read.' }
    }

    for (const { table_name, column_name, is_nullable } of allCols) {
      if (declared.has(table_name)) continue
      const base = deriveFkBase(column_name)
      if (!base) continue

      // Single source of resolution (shared with the per-column repair and the
      // drift detector): plural/exact/role match, plus role-qualifier stripping
      // so parent_post_id → posts resolves as a self-reference.
      const refTable = resolveReferencedTable(column_name, tableNameMap, table_name)
      if (!refTable) continue

      // Skip if FK already exists (checked by table.column, not constraint name)
      if (fkSet.has(`${table_name}.${column_name}`)) continue
      // A name a project's own SQL gave a table or column can hold anything; the
      // key is added as the platform's own role, so only plain identifiers are keyed.
      if (!plainIdentifiers(table_name, column_name, refTable)) continue
      // A column whose type cannot be linked to the key's is not a key waiting
      // to be added: user_id text beside users.id uuid, say.
      if (!keyCanBeMade(columnTypes, table_name, column_name, refTable).ok) continue

      const isSelfRef = refTable.toLowerCase() === table_name.toLowerCase()
      const cascadeRule = getCascadeRule(column_name, table_name, {
        selfRef: isSelfRef,
        nullable: is_nullable !== 'NO',
      })
      const cascadeStr = `ON DELETE ${cascadeRule.onDelete} ON UPDATE ${cascadeRule.onUpdate}`

      try {
        // Use fk_<table>_<base> naming to preserve semantic role and avoid conflicts
        // e.g. orders.sellerId → fk_orders_seller, orders.buyerId → fk_orders_buyer
        const constraintName = `fk_${table_name}_${base}`
        // One transaction per key, so one that fails leaves the next to run.
        await asWorkspaceOwner(
          db,
          (tx) => tx.$executeRawUnsafe(
            `ALTER TABLE ${quoteIdent(postgresSchema)}.${quoteIdent(table_name)}
             ADD CONSTRAINT ${quoteIdent(constraintName)}
             FOREIGN KEY (${quoteIdent(column_name)}) REFERENCES ${quoteIdent(postgresSchema)}.${quoteIdent(refTable)}(id) ${cascadeStr}`,
          ),
          { timeoutMs: KEY_TIMEOUT_MS },
        )
        console.log(`[FK Repair] ✅ ${table_name}.${column_name} → ${refTable}.id [${cascadeStr}]`)
        fkSet.add(`${table_name}.${column_name}`) // Prevent duplicates in same pass
        repaired++
        details.push({ table: table_name, column: column_name, refTable, cascadeRule: cascadeStr, success: true })
      } catch (err: any) {
        // Non-fatal: column type mismatch, constraint already exists, etc.
        console.warn(`[FK Repair] ⚠️ ${table_name}.${column_name}: ${postgresWords(err).slice(0, 160)}`)
        failed++
        details.push({ table: table_name, column: column_name, refTable, cascadeRule: cascadeStr, success: false })
      }
    }
  } catch (err: any) {
    console.warn(`[FK Repair] Error during scan:`, err?.message)
  }

  const summaryParts: string[] = []
  if (repaired > 0) summaryParts.push(`${repaired} FK constraint(s) auto-applied with CASCADE rules`)
  if (failed > 0) summaryParts.push(`${failed} constraint(s) could not be applied`)

  return {
    repaired,
    failed,
    details,
    summaryMessage: summaryParts.join('; ') || 'All FK constraints already in place',
  }
}

/**
 * MCP SCHEMA INTROSPECTION
 * ========================
 * The single highest-leverage thing an agent-facing backend can do: hand the
 * LLM a complete, structured, *current* view of the backend so it never has to
 * guess. This is the lesson from the MCPMark benchmark — richer context →
 * fewer retries, fewer tokens, higher pass rate.
 *
 *   getTableSchema(projectId, table)  — one table, everything:
 *       columns (type/nullable/default/pk), foreign keys, indexes,
 *       CHECK constraints (with the actual allowed values), triggers,
 *       rlsEnabled + forceRls + the live policies, and the exact record count.
 *
 *   getBackendMetadata(projectId)     — the whole backend at a glance:
 *       every table with record count + column count + rlsEnabled + policyCount,
 *       every foreign-key relationship, and auth/storage/realtime/function state.
 *
 * All reads run against the live PostgreSQL catalog (information_schema /
 * pg_catalog) so they can never drift from the real schema. Record counts run
 * with the service-role RLS context so FORCE-RLS'd tables report true totals.
 */

import { prisma } from '@/lib/db/prisma'
import { foreignKeysSql, type ForeignKeyRow } from '@/lib/db/foreign-keys'
import { isRegionError, workspaceRawClient, type WorkspaceRawClient } from '@/lib/data-plane/regional'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import { profileForBranchSchema } from '@/lib/postgrest/gateway'

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/i

/** Read a preview branch's schema instead of the project's main one. */
export interface IntrospectionScope {
  /** `workspace_<projectId>_br_<name>`, from the WorkspaceBranch row. */
  branchSchema?: string | null
}

function schemaFor(projectId: string, scope: IntrospectionScope = {}): string {
  if (!scope.branchSchema) return `workspace_${projectId}`
  // The gateway's own check: a branch schema is read only when it belongs to
  // this project, so a mis-scoped id can never point a read at another tenant.
  return profileForBranchSchema(projectId, scope.branchSchema)
}

/**
 * PostgREST-style exposure rule: the catalog is the single source of truth, but
 * internal plumbing tables (presence tracking, email-verification, migration
 * bookkeeping — anything `_`-prefixed) are not part of the developer's backend
 * and must not surface to the agent. Everything else a project created IS
 * exposed, the instant it exists — no separate "generated API" record required.
 */
export function isExposedTable(name: string): boolean {
  if (!name) return false
  if (name.startsWith('_')) return false
  if (name.startsWith('pg_') || name === 'spatial_ref_sys') return false
  return true
}

/**
 * The end-user auth identity table. It lives in the workspace schema but is
 * managed exclusively through /auth/* (signup/signin) — it holds password
 * hashes and MUST NEVER be reachable as a generic /db/users CRUD endpoint
 * (auth identity tables are kept out of the exposed API for this reason). It
 * stays VISIBLE in list_tables/metadata (it's a real table) but is never
 * CRUD-exposed and never auto-materialized into an API.
 */
export function isAuthManagedTable(name: string): boolean {
  return String(name || '').toLowerCase() === 'users'
}

/** A table an agent-built app may CRUD over REST (/api/v2, and the deprecated /db): exposed AND not auth-managed. */
export function isCrudExposable(name: string): boolean {
  return isExposedTable(name) && !isAuthManagedTable(name)
}

/**
 * `pg_policies.roles` → a plain string array.
 *
 * The column is `name[]`. Depending on how the driver maps it, it arrives either
 * already as an array or as PostgreSQL's array literal (`{authenticated,anon}`).
 * Returning the literal would hand an agent a string it has to parse, which is
 * the sort of thing that turns a fix into a new bug one layer down.
 */
function normalizeRoles(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((r) => String(r))
  if (typeof raw === 'string') {
    const inner = raw.replace(/^\{/, '').replace(/\}$/, '').trim()
    if (!inner) return []
    return inner.split(',').map((r) => r.trim().replace(/^"|"$/g, '')).filter(Boolean)
  }
  return []
}

/** Deep-convert BigInt → Number so the payload is always JSON-safe. */
function jsonSafe<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)),
  )
}

/**
 * Runtime existence gate, catalog-truth. A workspace table is servable iff it
 * physically exists AND is exposed (not internal plumbing). This replaces the
 * prisma.table metadata gate in the v1 runtime so a table is servable the
 * instant it exists and stops the instant it's dropped — PostgREST semantics,
 * one source of truth. Validates the identifier defensively.
 */
export async function workspaceTableExists(projectId: string, tableName: string): Promise<boolean> {
  const t = String(tableName || '').toLowerCase()
  if (!IDENT.test(t) || !isExposedTable(t)) return false
  return tableExists(await workspaceRawClient(projectId), schemaFor(projectId), t)
}

/**
 * Asked of the project's own database, in its region (lib/data-plane/regional.ts):
 * any other database has no such schema and would answer "no table".
 */
async function tableExists(db: WorkspaceRawClient, schema: string, table: string): Promise<boolean> {
  const rows = await db.$queryRawUnsafe<Array<{ exists: boolean }>>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = $2
     ) AS exists`,
    schema,
    table,
  )
  return rows[0]?.exists === true
}

async function recordCount(projectId: string, schema: string, table: string): Promise<number> {
  try {
    // ::int keeps count() out of BigInt land; service-role sees FORCE-RLS rows.
    const rows = await executeWithUserContext<{ c: number }>(
      projectId,
      '',
      true,
      `SELECT count(*)::int AS c FROM "${schema}"."${table}"`,
    )
    return Number(rows[0]?.c ?? 0)
  } catch (err) {
    // An unreachable region is not an empty table.
    if (isRegionError(err)) throw err
    return 0
  }
}

export interface TableColumn {
  name: string
  /** information_schema's data_type: the type's family, without its length, precision or element type. */
  type: string
  /**
   * The type as SQL declares it (format_type): numeric(12,2), character
   * varying(80), text[], timestamp(3) with time zone, an enum's name. `type`
   * says only numeric, character varying or ARRAY, so an agent that changed a
   * column to numeric(12,2) could not read back the precision it asked for
   * (Hack Hour rehearsal on production, 2026-12-10).
   */
  sqlType: string
  nullable: boolean
  default: string | null
  primaryKey: boolean
  maxLength: number | null
}

export interface TableSchema {
  table: string
  schema: string
  recordCount: number
  rlsEnabled: boolean
  forceRls: boolean
  columns: TableColumn[]
  /**
   * Columns whose names are NOT lower-case and therefore MUST be double-quoted in
   * SQL, plus a ready-to-read note when a table mixes conventions.
   *
   * ── Why this is in the payload ──────────────────────────────────────────────
   *
   * Backenly provisions `createdAt` / `updatedAt` (camelCase) alongside
   * `deleted_at` (snake_case), and authors add snake_case columns of their own. So
   * a single table genuinely mixes conventions, and in PostgreSQL that is not
   * cosmetic: an unquoted `createdAt` folds to `createdat` and the query fails
   * with `column "createdat" does not exist`, while `deleted_at` needs no quoting
   * at all. An agent has to get this right per column, and reported the mix as a
   * real cost (defect #20).
   *
   * The column names themselves cannot be changed without a breaking migration on
   * every existing project — `"createdAt"` appears in generated SQL throughout the
   * platform, and `deleted_at` is what the soft-delete filters and autonomy probes
   * look for. Renaming either would trade a naming inconsistency for broken
   * queries on live backends.
   *
   * What CAN be removed is the guesswork, which is where the cost actually lands.
   * This states the rule for this table, computed from its real columns.
   */
  identifierQuoting: {
    /** Columns that must be written as "Name" in SQL. */
    mustQuote: string[]
    /** Present only when the table mixes conventions. */
    note?: string
  }
  primaryKey: string[]
  foreignKeys: Array<{ column: string; references: string; onDelete?: string }>
  /** `primary` marks the primary key's own index, so the rest of the unique ones can be told apart. */
  indexes: Array<{ name: string; definition: string; unique: boolean; primary: boolean }>
  checkConstraints: Array<{ name: string; definition: string }>
  triggers: Array<{ name: string; timing: string; event: string }>
  /**
   * Live RLS policies.
   *
   * ── Why `roles` is here ─────────────────────────────────────────────────────
   *
   * It was missing, and its absence made a correctly-scoped policy read as a
   * security hole. `bkn_direct_read USING (true)` looks like a wide-open SELECT
   * on every row until you know it is granted only to the direct-connection
   * role — and with `roles` absent there was no way to know that from this tool.
   * An agent reviewing the schema reported it as an exposure and only ruled it
   * out by noticing the same policy on a table it had never touched (defect #17).
   *
   * `run_query` refuses `pg_policies` for good reason — the catalogs are
   * instance-wide, not per-project — so there was no fallback either (defect #18).
   * The fix belongs here, in the tool that already reads the catalog server-side
   * and filters to the calling project, rather than in loosening that refusal.
   *
   * `permissive` is included for the same reason: a RESTRICTIVE policy ANDs with
   * the others instead of ORing, so two policies that look permissive in
   * isolation can combine into something much narrower.
   */
  policies: Array<{
    name: string
    command: string
    /** Database roles the policy applies to. `["public"]` means every role. */
    roles: string[]
    /** PERMISSIVE (ORed with other policies) or RESTRICTIVE (ANDed). */
    permissive: string
    using: string | null
    withCheck: string | null
    /**
     * ── The same rule, in the form you can send BACK to set_rls ──────────────
     *
     * `using` / `withCheck` above are PostgreSQL's rendering, and it is not
     * round-trippable. Postgres stores what Backenly installed, which wraps the
     * author's predicate in the service-role escape and schema-qualifies the
     * claim reader:
     *
     *   ((backenly_jwt_claim('role') = 'service_role')
     *     OR (sender_id::text = "workspace_x"."backenly_jwt_claim"('sub')))
     *
     * Feeding that back to set_rls fails twice over — the predicate grammar
     * refuses a quoted function name, and the service-role clause would be
     * double-wrapped by the installer that adds it.
     *
     * So an agent told to "read the current policy and re-send the commands you
     * are not changing" could not actually do it, and would fall back to
     * rewriting the predicate from its own understanding — which is the
     * re-derivation this whole surface exists to stop.
     *
     * These fields are that predicate as the author would write it: service-role
     * clause removed, claim reader unqualified. Copy them verbatim into
     * set_rls. Null when the policy is not one Backenly installed.
     */
    editableUsing: string | null
    editableCheck: string | null
  }>
}

/**
 * Turn PostgreSQL's rendering of a Backenly policy back into the predicate an
 * author would write — the exact string that can be sent to `set_rls`.
 *
 * Two transformations, both the inverse of what the installer did:
 *
 *   1. Drop the leading service-role escape. `installCustomPolicySet` emits
 *      `(<service-role check> OR (<author predicate>))`, and that clause is
 *      Backenly's, not the caller's: it is re-added on every install, so
 *      returning it here would double-wrap on the next write.
 *   2. Unqualify the claim reader. Postgres renders it as
 *      `"workspace_x"."backenly_jwt_claim"('sub')`, and the predicate grammar
 *      refuses a quoted function name outright.
 *
 * Returns null when the shape is not one Backenly installed — a hand-written or
 * direct-connection policy is reported as-is rather than guessed at, because a
 * wrong "editable" form is worse than none: it invites an agent to send back a
 * predicate that does not mean what the live one means.
 */
export function toAuthorForm(raw: string | null | undefined, schema: string): string | null {
  if (!raw || typeof raw !== 'string') return null

  // Not a Backenly-installed policy: no service-role escape to peel. Reported
  // as-is by the caller rather than guessed at.
  if (!/service_role/i.test(raw)) return null

  let s = stripWrappingParens(raw.trim())

  // Split on the FIRST top-level OR. Everything left of it is Backenly's
  // service-role escape; everything right of it is the author's predicate.
  // Done by paren depth rather than by matching the escape's exact text, which
  // varies with how PostgreSQL chooses to render casts ('role' vs 'role'::text)
  // and parenthesise the comparison.
  const split = splitFirstTopLevelOr(s)
  if (!split) return null
  const [head, tail] = split
  if (!/service_role/i.test(head)) return null   // OR was the author's, not ours

  s = stripWrappingParens(tail.trim())

  // Unqualify the claim reader back to its callable, grammar-legal spelling.
  // Quoted and unquoted renderings both occur depending on the catalog.
  s = s.replace(
    new RegExp(`"?${schema}"?\\s*\\.\\s*"?backenly_jwt_claim"?\\s*\\(`, 'gi'),
    'backenly_jwt_claim(',
  )
  // The EXISTS clause carries a schema-qualified table; set_rls re-qualifies it
  // from the project's own schema name, so it goes back to a bare table name.
  s = s.replace(new RegExp(`"?${schema}"?\\s*\\.\\s*(?=")`, 'gi'), '')

  return s.trim() || null
}

/** Remove redundant paren pairs that wrap the WHOLE expression. */
function stripWrappingParens(input: string): string {
  let s = input.trim()
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0
    let wraps = true
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]
      if (ch === "'") { i++; while (i < s.length && s[i] !== "'") i++; continue }
      if (ch === '(') depth++
      else if (ch === ')') { depth--; if (depth === 0 && i < s.length - 1) { wraps = false; break } }
    }
    if (!wraps) break
    s = s.slice(1, -1).trim()
  }
  return s
}

/** `[before, after]` around the first depth-0 `OR`, or null if there is none. */
function splitFirstTopLevelOr(s: string): [string, string] | null {
  let depth = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === "'") { i++; while (i < s.length && s[i] !== "'") i++; continue }
    if (ch === '(') { depth++; continue }
    if (ch === ')') { depth--; continue }
    if (
      depth === 0 &&
      (ch === 'o' || ch === 'O') &&
      /^or\b/i.test(s.slice(i)) &&
      (i === 0 || /[\s)]/.test(s[i - 1]))
    ) {
      return [s.slice(0, i), s.slice(i + 2)]
    }
  }
  return null
}

/**
 * What an index covers, from its definition: `(email)`, `(lower(email))`,
 * `(code, quantity) WHERE (deleted_at IS NULL)`. The name, schema and method
 * before it say nothing a reader of one table needs.
 */
export function indexCoverage(definition: string): string {
  return / USING \w+ (\(.*)$/.exec(definition)?.[1] ?? definition
}

/** Full, RLS-aware schema for a single workspace table. */
export async function getTableSchema(
  projectId: string,
  tableNameRaw: string,
  scope: IntrospectionScope = {},
): Promise<TableSchema> {
  const table = String(tableNameRaw || '').toLowerCase()
  if (!IDENT.test(table)) throw new Error(`Invalid table name "${tableNameRaw}".`)
  const schema = schemaFor(projectId, scope)
  const db = await workspaceRawClient(projectId)
  if (!(await tableExists(db, schema, table))) {
    throw new Error(
      scope.branchSchema
        ? `Table "${table}" does not exist on this preview branch.`
        : `Table "${table}" does not exist in this project.`,
    )
  }

  const [colsRaw, pkRaw, fksRaw, idxRaw, checksRaw, trigRaw, rlsRaw, polRaw, count] =
    await Promise.all([
      db.$queryRawUnsafe<Array<any>>(
        `SELECT c.column_name, c.data_type, c.is_nullable, c.column_default, c.character_maximum_length,
                format_type(a.atttypid, a.atttypmod) AS sql_type
           FROM information_schema.columns c
           JOIN pg_namespace n ON n.nspname = c.table_schema
           JOIN pg_class r ON r.relnamespace = n.oid AND r.relname = c.table_name
           JOIN pg_attribute a ON a.attrelid = r.oid AND a.attname = c.column_name AND NOT a.attisdropped
          WHERE c.table_schema = $1 AND c.table_name = $2
          ORDER BY c.ordinal_position`,
        schema, table,
      ),
      db.$queryRawUnsafe<Array<{ column_name: string }>>(
        `SELECT kcu.column_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
          WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1 AND tc.table_name = $2`,
        schema, table,
      ),
      // From pg_constraint, one row per column pair (lib/db/foreign-keys.ts):
      // a name another table's foreign key also has listed both tables' keys.
      db.$queryRawUnsafe<ForeignKeyRow[]>(foreignKeysSql('table'), schema, table),
      db.$queryRawUnsafe<Array<{ indexname: string; indexdef: string; indisprimary: boolean | null }>>(
        `SELECT i.indexname, i.indexdef, x.indisprimary
           FROM pg_indexes i
           LEFT JOIN pg_namespace n ON n.nspname = i.schemaname
           LEFT JOIN pg_class ic ON ic.relnamespace = n.oid AND ic.relname = i.indexname
           LEFT JOIN pg_index x ON x.indexrelid = ic.oid
          WHERE i.schemaname = $1 AND i.tablename = $2`,
        schema, table,
      ),
      db.$queryRawUnsafe<Array<{ conname: string; def: string }>>(
        `SELECT con.conname, pg_get_constraintdef(con.oid) AS def
           FROM pg_constraint con
           JOIN pg_class rel ON rel.oid = con.conrelid
           JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
          WHERE con.contype = 'c' AND nsp.nspname = $1 AND rel.relname = $2`,
        schema, table,
      ),
      db.$queryRawUnsafe<Array<any>>(
        `SELECT trigger_name, action_timing, event_manipulation
           FROM information_schema.triggers
          WHERE trigger_schema = $1 AND event_object_table = $2`,
        schema, table,
      ),
      db.$queryRawUnsafe<Array<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
          WHERE relname = $2 AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)`,
        schema, table,
      ),
      db.$queryRawUnsafe<Array<any>>(
        `SELECT policyname, cmd, roles, permissive, qual, with_check
           FROM pg_policies WHERE schemaname = $1 AND tablename = $2`,
        schema, table,
      ),
      recordCount(projectId, schema, table),
    ])

  const pkCols = new Set(pkRaw.map((r) => r.column_name))
  const columns: TableColumn[] = colsRaw.map((c) => ({
    name: c.column_name,
    type: c.data_type,
    sqlType: c.sql_type ?? c.data_type,
    nullable: c.is_nullable === 'YES',
    default: c.column_default ?? null,
    primaryKey: pkCols.has(c.column_name),
    maxLength: c.character_maximum_length ?? null,
  }))

  // Anything not already lower-case folds when unquoted, so it must be quoted.
  const mustQuote = columns.map((c) => c.name).filter((n) => n !== n.toLowerCase())
  const hasSnake = columns.some((c) => c.name.includes('_') && c.name === c.name.toLowerCase())

  return jsonSafe({
    table,
    schema,
    recordCount: count,
    rlsEnabled: rlsRaw[0]?.relrowsecurity ?? false,
    forceRls: rlsRaw[0]?.relforcerowsecurity ?? false,
    columns,
    identifierQuoting: {
      mustQuote,
      ...(mustQuote.length && hasSnake
        ? {
            note:
              `This table mixes naming conventions. ${mustQuote.map((n) => `"${n}"`).join(', ')} ` +
              `${mustQuote.length === 1 ? 'is' : 'are'} camelCase and MUST be double-quoted in SQL — ` +
              `unquoted, PostgreSQL folds ${mustQuote.length === 1 ? 'it' : 'them'} to lower case and the ` +
              `query fails with \`column "${mustQuote[0].toLowerCase()}" does not exist\`. The snake_case ` +
              `columns need no quoting. Backenly provisions createdAt/updatedAt in camelCase and deleted_at ` +
              `in snake_case; the names cannot be unified without breaking existing backends, so quote by ` +
              `this list rather than by convention.`,
          }
        : {}),
    },
    primaryKey: Array.from(pkCols),
    foreignKeys: fksRaw.map((f) => ({
      column: f.column_name,
      references: `${f.foreign_table_name}.${f.foreign_column_name}`,
      onDelete: f.delete_rule,
    })),
    indexes: idxRaw.map((i) => ({
      name: i.indexname,
      definition: i.indexdef,
      unique: /CREATE UNIQUE/i.test(i.indexdef),
      primary: i.indisprimary === true,
    })),
    checkConstraints: checksRaw.map((c) => ({ name: c.conname, definition: c.def })),
    triggers: trigRaw.map((t) => ({
      name: t.trigger_name,
      timing: t.action_timing,
      event: t.event_manipulation,
    })),
    policies: polRaw.map((p) => ({
      name: p.policyname,
      command: p.cmd,
      // pg_policies.roles is a name[]; the pg driver may hand it back as an
      // array or as the literal `{a,b}` text form depending on the type mapping.
      // Both are normalised here so the field is never a raw `{...}` string an
      // agent has to parse.
      roles: normalizeRoles(p.roles),
      permissive: String(p.permissive ?? 'PERMISSIVE'),
      using: p.qual ?? null,
      withCheck: p.with_check ?? null,
      editableUsing: toAuthorForm(p.qual, schema),
      editableCheck: toAuthorForm(p.with_check, schema),
    })),
  })
}

/** A row-level security rule as PostgreSQL holds it now (pg_policies). */
export interface LivePolicy {
  table: string
  name: string
  /** ALL, SELECT, INSERT, UPDATE or DELETE. */
  command: string
  roles: string[]
  permissive: boolean
  using: string | null
  withCheck: string | null
  /** The predicate as its author would send it to set_rls (toAuthorForm); null when Backenly did not install it. */
  editableUsing: string | null
  editableCheck: string | null
}

/**
 * Every live row-level security rule on the project's exposed tables, and
 * whether each exposed table has row security on, read from the catalog.
 *
 * read_backend_state's rules section listed Backenly's own registry of the
 * rules it installed, with a description written from the template's name: a
 * public_read table with no owner column read "only the owner (via "user_id")
 * can write" though only server keys may write, and a rule replaced since by
 * set_rls stayed listed (production audit, 2026-12-05). This is what
 * get_table_schema reads, for every table at once.
 */
export async function listLivePolicies(projectId: string): Promise<{
  tables: Array<{ table: string; rlsEnabled: boolean; forceRls: boolean }>
  policies: LivePolicy[]
}> {
  const schema = schemaFor(projectId)
  const db = await workspaceRawClient(projectId)
  const [polRows, relRows] = await Promise.all([
    db.$queryRawUnsafe<Array<any>>(
      `SELECT tablename, policyname, cmd, roles, permissive, qual, with_check
         FROM pg_policies WHERE schemaname = $1
        ORDER BY tablename, cmd, policyname`,
      schema,
    ),
    db.$queryRawUnsafe<Array<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>>(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1) AND relkind IN ('r', 'p')
        ORDER BY relname`,
      schema,
    ),
  ])
  return jsonSafe({
    tables: relRows
      .filter((r) => isExposedTable(r.relname))
      .map((r) => ({ table: r.relname, rlsEnabled: r.relrowsecurity, forceRls: r.relforcerowsecurity })),
    policies: polRows
      .filter((p) => isExposedTable(p.tablename))
      .map((p) => ({
        table: p.tablename,
        name: p.policyname,
        command: String(p.cmd ?? 'ALL'),
        roles: normalizeRoles(p.roles),
        permissive: String(p.permissive ?? 'PERMISSIVE') !== 'RESTRICTIVE',
        using: p.qual ?? null,
        withCheck: p.with_check ?? null,
        editableUsing: toAuthorForm(p.qual, schema),
        editableCheck: toAuthorForm(p.with_check, schema),
      })),
  })
}

/**
 * Catalog-truth table list: exactly the tables that physically exist and are
 * exposed, with live column + record counts. Replaces the old metadata read
 * (prisma.table) that could disagree with the real schema — the exact read-drift
 * that made an agent query tables that no longer existed.
 */
export async function listExposedTables(
  projectId: string,
  scope: IntrospectionScope = {},
): Promise<Array<{ name: string; columns: number; recordCount: number; rlsEnabled: boolean }>> {
  const schema = schemaFor(projectId, scope)
  const db = await workspaceRawClient(projectId)
  const [tableRows, colCounts, rlsRows] = await Promise.all([
    db.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      schema,
    ),
    db.$queryRawUnsafe<Array<{ table_name: string; c: number }>>(
      `SELECT table_name, count(*)::int AS c FROM information_schema.columns
        WHERE table_schema = $1 GROUP BY table_name`,
      schema,
    ),
    db.$queryRawUnsafe<Array<{ relname: string; relrowsecurity: boolean }>>(
      `SELECT relname, relrowsecurity FROM pg_class
        WHERE relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1) AND relkind = 'r'`,
      schema,
    ),
  ])
  const colMap = new Map(colCounts.map((r) => [r.table_name, Number(r.c)]))
  const rlsMap = new Map(rlsRows.map((r) => [r.relname, r.relrowsecurity]))
  return Promise.all(
    tableRows
      .filter((t) => isExposedTable(t.table_name))
      .map(async (t) => ({
        name: t.table_name,
        columns: colMap.get(t.table_name) ?? 0,
        recordCount: await recordCount(projectId, schema, t.table_name),
        rlsEnabled: rlsMap.get(t.table_name) ?? false,
      })),
  )
}

export interface BackendMetadata {
  projectId: string
  tables: Array<{ name: string; recordCount: number; columns: number; rlsEnabled: boolean; policyCount: number }>
  relationships: Array<{ from: string; column: string; to: string; toColumn: string }>
  auth: { enabled: boolean; providers: string[] }
  storage: { buckets: string[] }
  realtime: { tables: string[] }
  functions: { count: number; names: string[] }
  /**
   * The extensions on Backenly's allowlist, from the live catalog
   * (lib/services/extensions.ts). Database-wide, so the same for every project
   * on the database and for a branch.
   */
  extensions: {
    installed: Array<{ name: string; version: string | null; schema: string | null }>
    /** What CREATE EXTENSION in apply_migration installs here. */
    installable: Array<{ name: string; purpose: string }>
    /** On the allowlist, and not installable on this server: why. */
    unavailable: Array<{ name: string; reason: string }>
  }
}

/**
 * One-call structured view of the entire backend. With a branch scope, the
 * tables and relationships are the branch's; auth, storage, realtime and
 * functions stay the project's, since none of them is branch-scoped.
 */
export async function getBackendMetadata(projectId: string, scope: IntrospectionScope = {}): Promise<BackendMetadata> {
  const schema = schemaFor(projectId, scope)
  const db = await workspaceRawClient(projectId)

  const [tableRows, colCounts, policyCounts, rlsRows, fkRows] = await Promise.all([
    db.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_type = 'BASE TABLE'
        ORDER BY table_name`,
      schema,
    ),
    db.$queryRawUnsafe<Array<{ table_name: string; c: number }>>(
      `SELECT table_name, count(*)::int AS c FROM information_schema.columns
        WHERE table_schema = $1 GROUP BY table_name`,
      schema,
    ),
    db.$queryRawUnsafe<Array<{ tablename: string; c: number }>>(
      `SELECT tablename, count(*)::int AS c FROM pg_policies WHERE schemaname = $1 GROUP BY tablename`,
      schema,
    ),
    db.$queryRawUnsafe<Array<{ relname: string; relrowsecurity: boolean }>>(
      `SELECT relname, relrowsecurity FROM pg_class
        WHERE relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1) AND relkind = 'r'`,
      schema,
    ),
    // One row per column pair, from pg_constraint (lib/db/foreign-keys.ts).
    db.$queryRawUnsafe<ForeignKeyRow[]>(foreignKeysSql(), schema),
  ])

  const colMap = new Map(colCounts.map((r) => [r.table_name, Number(r.c)]))
  const polMap = new Map(policyCounts.map((r) => [r.tablename, Number(r.c)]))
  const rlsMap = new Map(rlsRows.map((r) => [r.relname, r.relrowsecurity]))

  const tables = await Promise.all(
    tableRows
      .filter((t) => isExposedTable(t.table_name))
      .map(async (t) => ({
        name: t.table_name,
        recordCount: await recordCount(projectId, schema, t.table_name),
        columns: colMap.get(t.table_name) ?? 0,
        rlsEnabled: rlsMap.get(t.table_name) ?? false,
        policyCount: polMap.get(t.table_name) ?? 0,
      })),
  )

  // Auth / storage / realtime / functions from the platform side.
  const { collectProof } = await import('@/lib/ai/proof-system')
  const proof = await collectProof(projectId).catch(() => null)
  const fnRows = await prisma.aiFunction
    .findMany({ where: { projectId }, select: { name: true } })
    .catch(() => [] as Array<{ name: string }>)
  const { listExtensions } = await import('@/lib/services/extensions')
  const extensions = await listExtensions(projectId)

  return jsonSafe({
    projectId,
    tables,
    relationships: fkRows.map((f) => ({
      from: f.table_name,
      column: f.column_name,
      to: f.foreign_table_name,
      toColumn: f.foreign_column_name,
    })),
    auth: {
      enabled: proof?.authEnabled ?? false,
      providers: proof?.authProviders ?? [],
    },
    storage: { buckets: (proof?.buckets as string[]) ?? [] },
    realtime: { tables: (proof?.realtimeTables as string[]) ?? [] },
    functions: { count: fnRows.length, names: fnRows.map((f) => f.name) },
    extensions: {
      installed: extensions.filter((e) => e.installed).map((e) => ({ name: e.name, version: e.installedVersion, schema: e.schema })),
      installable: extensions.filter((e) => e.installable).map((e) => ({ name: e.name, purpose: e.purpose })),
      unavailable: extensions
        .filter((e) => !e.installed && !e.installable)
        .map((e) => ({ name: e.name, reason: e.blockedReason ?? 'Not installable on this server.' })),
    },
  })
}

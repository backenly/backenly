/**
 * Governed read-only SQL for the MCP data plane.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 *
 * Backenly's rule was "never expose raw SQL". For WRITES that rule is the
 * product: every mutation goes through the governance kernel so it can be
 * planned, approved, verified and reversed. For READS it bought nothing, and
 * cost a great deal:
 *
 *   1. It was already false. `get_database_credentials(mode=READ_ONLY)`
 *      provisions a SELECT-only Postgres role instantly, with no human consent
 *      step. Any agent could already run arbitrary SQL — just outside the
 *      governed channel, where Backenly could neither see it nor bound it.
 *   2. `db_query`'s filter DSL cannot express a join, an aggregate, or a
 *      projection. Measured against 21 realistic database tasks, 17 needed
 *      set-based SQL. Agents hit that wall constantly.
 *   3. A model has seen millions of lines of SQL and zero lines of Backenly's
 *      DSL. Standard grammar is the single largest reliability lever available
 *      to us; a proprietary dialect must be taught in-context, every session.
 *
 * So reads move onto standard SQL, and the escape hatch becomes a front door:
 * bounded, audited, and observable. Writes are untouched and stay typed.
 *
 * ── How isolation is enforced ───────────────────────────────────────────────
 *
 * The query runs as the project's own `bkn_ro_<hex>` role — the same role
 * `get_database_credentials` hands out, whose grants are exactly
 * `USAGE ON SCHEMA workspace_<projectId>` + `SELECT`. Cross-tenant reads are
 * therefore refused by POSTGRES, not by inspecting the SQL. That distinction is
 * the whole design: a schema-qualified `SELECT * FROM workspace_other.users`
 * fails on a missing grant, and no parser has to be clever enough to catch it.
 * `search_path` is a convenience, never the boundary.
 *
 * The syntactic guards below are defence in depth for clearer errors and to
 * refuse statement smuggling. For table data they are NOT the security
 * boundary, and must never be relied on as one.
 *
 * Catalog METADATA is the one exception, because no grant scopes it: the
 * catalogs are readable by PUBLIC and describe every project in the database
 * (see CATALOG_REFERENCE below). There the statement is the boundary, so it is
 * read with PostgreSQL's own parser (lib/mcp/read-query-ast.ts) before anything
 * runs, never with a pattern alone.
 */

import { Client } from 'pg'
import { projectDatabaseUrl } from '@/lib/data-plane/regional'
import { checkReadQuery, type RefusalHint, type StatementKind, type StatementRefusal } from '@/lib/mcp/read-query-ast'
import { readOnlyLogin } from '@/lib/services/direct-access'
import { workspaceSchemaName } from '@/lib/security/workspace-schema'

export const MAX_ROWS = 1000
export const DEFAULT_ROWS = 200
/** Well under the role's own 60s ceiling — an agent should fail fast, not hang. */
const STATEMENT_TIMEOUT_MS = 15_000

export interface ReadQueryResult {
  rows: Record<string, unknown>[]
  rowCount: number
  /** True when the cap clipped the result — the agent must know it is partial. */
  truncated: boolean
  fields: { name: string; dataType: string }[]
  redactedColumns: string[]
  ms: number
}

export class ReadQueryError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly hint?: string,
    /** The HTTP status a route answers with: the caller's statement (400), or Backenly's side (503). */
    readonly status: number = 400,
  ) {
    super(message)
    this.name = 'ReadQueryError'
  }
}

/**
 * The read-only connection could not be opened or was lost. Nothing ran.
 *
 * Its message is the only part a caller sees, so it names no host, address,
 * role or database: PostgreSQL's own text does ("no pg_hba.conf entry for host
 * "10.0.x.x", user "bkn_ro_…", database "backenly", no encryption"), and
 * that text reached customers and their agents verbatim (production,
 * 2026-11-02 to 2026-11-09). The original is logged for operators.
 */
export const READ_CONNECTION_FAILED =
  "Backenly couldn't open the read-only connection to this project's database, so the query didn't run. " +
  'Try again in a minute. If it keeps failing, contact support.'

/**
 * The read-only login already holds as many connections as the project's plan
 * lets each login hold (scripts/setup-direct-access.sql, 3b): psql, a BI tool
 * or an app is connected with it. run_query connects as that same login, so
 * PostgreSQL refuses it too ("too many connections for role"). Said as that,
 * not as the database being down.
 */
export const READ_CONNECTION_LIMIT_REACHED =
  "This project's read-only Postgres login already has as many connections open as its plan allows (psql, a BI tool " +
  'or an app connected with it). run_query connects as that login, so the query runs once one of them closes.'

/**
 * Failures of the connection rather than of the statement: SQLSTATE class 08
 * (connection exception), 28 (authorization, where pg_hba refusals land),
 * 53300 (too many connections), 57P01–57P05 (the server shutting down,
 * recovering or refusing new sessions), and Node's own socket errors. A
 * statement timeout (57014) is the caller's query and stays theirs, and so is
 * the rest of class 53, the statement running out of disk, memory or
 * temp_file_limit (resourceRefusal).
 */
export function isConnectionFailure(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code
  if (typeof code === 'string') {
    if (/^(08|28)[0-9A-Z]{3}$/.test(code) || code === '53300' || /^57P0[1-5]$/.test(code)) return true
    if (/^E[A-Z]+$/.test(code)) return true // ECONNREFUSED, ETIMEDOUT, ENOTFOUND, …
    if (/CERT|^ERR_(TLS|SSL)/.test(code)) return true // certificate and handshake failures
  }
  const message = err instanceof Error ? err.message : ''
  return /Connection terminated|timeout expired|Connection ended unexpectedly|does not support SSL/i.test(message)
}

/**
 * How the read-only client connects: the project's own database URL with the
 * read-only role's credentials in it.
 *
 * Built from the URL, never from its parts, so TLS is exactly what the
 * platform's own connections to that database use: `sslmode` and the other
 * TLS parameters in the URL, or PGSSLMODE when the URL names none. This used
 * to pass host, port and database separately with `ssl: false`, a choice made
 * when the database ran on the same machine. On RDS, where every connection
 * must be encrypted, PostgreSQL then refused every read-only query, so
 * run_query and the console's SQL tab both failed for every project.
 */
export function readOnlyConnection(
  projectUrl: string,
  cred: { roleName: string; password: string },
): { connectionString: string } {
  const url = new URL(projectUrl)
  url.username = cred.roleName
  url.password = cred.password
  return { connectionString: url.toString() }
}

// ── Guards ───────────────────────────────────────────────────────────────────

/**
 * Strip string literals, dollar-quoted blocks and comments before keyword
 * checks, so a row containing the word "delete" can never look like a DELETE.
 * Analysing raw text without this is how naive SQL guards produce both false
 * positives and false negatives.
 *
 * Double-quoted IDENTIFIERS are blanked too by default, which is right for the
 * keyword checks: a column named "delete_flag" or "order" is not a verb. It is
 * wrong for anything that asks what a statement NAMES: `"pg_proc"` is the same
 * relation as `pg_proc`, not a string. `keepIdentifiers` emits a quoted
 * identifier's text instead (a doubled `""` read as one quote), for the
 * catalog check.
 */
export function stripSqlNoise(sql: string, options: { keepIdentifiers?: boolean } = {}): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const two = sql.slice(i, i + 2)
    if (two === '--') {
      const nl = sql.indexOf('\n', i)
      i = nl === -1 ? sql.length : nl
      continue
    }
    if (two === '/*') {
      // Block comments nest in PostgreSQL: `/* /* */ show */ SELECT ...` is one
      // comment and then a SELECT, not a comment and then SHOW.
      let depth = 1
      i += 2
      while (i < sql.length && depth > 0) {
        const pair = sql.slice(i, i + 2)
        if (pair === '/*') { depth++; i += 2; continue }
        if (pair === '*/') { depth--; i += 2; continue }
        i++
      }
      out += ' '
      continue
    }
    const ch = sql[i]
    if (ch === "'" || ch === '"') {
      const quote = ch
      let text = ''
      i++
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { text += quote; i += 2; continue } // escaped quote
          i++
          break
        }
        text += sql[i]
        i++
      }
      out += quote === '"' && options.keepIdentifiers ? ` ${text} ` : ' '
      continue
    }
    if (ch === '$') {
      const tag = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i))
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length)
        i = close === -1 ? sql.length : close + tag[0].length
        out += ' '
        continue
      }
    }
    out += ch
    i++
  }
  return out
}

/** Verbs that may begin a statement. EXPLAIN is allowed; ANALYZE is not. */
const READ_VERBS = /^(select|with|explain|show|table|values)\b/i

/**
 * Write verbs. Checked across the WHOLE statement, not just the start, because
 * `WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x` begins with WITH and
 * is a data-modifying statement.
 *
 * Most of these are also words PostgreSQL lets a column, a table or an alias
 * be called without quotes: comment, update, delete, lock, copy, call, reset
 * and the rest are not reserved (only CREATE, GRANT and DO are). So a match is
 * a verb only where the statement's own parse tree does not use the word as a
 * name (assertReadOnlySql).
 */
const WRITE_VERBS =
  /\b(insert|update|delete|merge|truncate|drop|alter|create|grant|revoke|comment|reindex|vacuum|refresh|call|do|copy|import|lock|listen|notify|prepare|execute|reset|discard|security\s+label)\b/i

/**
 * What a refused caller is told to do instead, shared by the text checks below
 * and the parsed-statement check (lib/mcp/read-query-ast.ts), so both layers
 * send an agent to the same place.
 */
const HINTS: Record<RefusalHint | 'ownCode', string> = {
  // Name the ADVERTISED doors. This used to say "create_table, add_column"
  // — real brain tools that the MCP manifest does not list, so an agent
  // reading this refusal was sent to two tools it could not call, inside the
  // message explaining what it did wrong. `apply_migration` takes the DDL
  // the agent already wrote and translates it into those same governed
  // actions, which is the answer it was looking for.
  verb: 'To change the SCHEMA, send the same DDL to apply_migration — it translates CREATE TABLE / ALTER TABLE / CREATE INDEX into governed, reversible actions. To change ROWS use db_insert, db_update or db_delete. For anything else, describe it to backend_chat.',
  write: 'Mutations go through the governed tools so they are reversible and auditable: apply_migration for schema (send the DDL as written), db_insert / db_update / db_delete for rows.',
  multi: 'Run statements one at a time so each result is attributable.',
  catalog:
    'The catalogs are shared by every project on the instance, so a query against ' +
    'them is not scoped to yours. To inspect YOUR schema use read_backend_state ' +
    '{section:"tables"} or get_table_schema {tableName} — those answer the same questions ' +
    'and only ever describe this project. In particular get_table_schema returns the live ' +
    'RLS policies with their command, ROLES, permissive/restrictive flag and both ' +
    'predicates, so pg_policies is not needed to audit a policy\'s scope.',
  systemColumn:
    'Select the table\'s own columns. To see what changed when, use a timestamp column such as updated_at.',
  schema:
    'Leave table and function names unqualified: run_query resolves them in this project\'s schema, ' +
    'the only one it reads. To see what is there use read_backend_state {section:"tables"}.',
  function:
    'Rewrite the query with the listed built-ins: count, sum, avg, min, max, string_agg, array_agg, ' +
    'row_number, rank, lag, lead, round, abs, lower, upper, substring, replace, regexp_replace, split_part, ' +
    'concat, date_trunc, extract, now, to_char, generate_series, unnest, jsonb_build_object, jsonb_agg, ' +
    'jsonb_array_elements, to_tsvector and the like. lpad, rpad and repeat take literal lengths, format() a ' +
    'literal format string, and the text search functions a built-in configuration as a literal (\'english\'). ' +
    'To learn about the schema, column types included, use read_backend_state {section:"tables"} or ' +
    'get_table_schema {tableName}.',
  operator:
    'Use PostgreSQL\'s built-in operators (=, <>, <, ||, ->>, @>, &&, ~~ and the rest). Extension operators ' +
    'such as pgvector\'s <=> or pg_trgm\'s % live in public, which run_query does not read.',
  type:
    'Cast to one of the listed types. A literal compared with a column needs no cast: status = \'paid\' reads ' +
    '\'paid\' as the column\'s own type, an enum included. To compare as text, cast the column: status::text. ' +
    'Extension types such as vector and citext live in public, which run_query does not read; compare a citext ' +
    'column as lower(email) = lower(\'A@B.COM\').',
  setting:
    'Use SHOW with one of the listed settings, one at a time.',
  explain: 'Use EXPLAIN, EXPLAIN (COSTS false) or EXPLAIN (FORMAT JSON).',
  expensive:
    'Narrow the statement: filter or aggregate earlier, keep widths and lengths small, and give generate_series ' +
    'in FROM literal bounds, or call it in the select list, where rows stream under the row cap.',
  ownCode:
    'run_query runs PostgreSQL\'s built-ins only. Rename or drop the project\'s own function, operator or cast ' +
    'that shares the name, or write the query without that name.',
}

/**
 * A statement longer than any read query an agent writes. The parser's memory
 * grows with the statement and is not given back, so this bounds it.
 */
export const MAX_SQL_LENGTH = 100_000

/** What admitReadQuery answers: the statement's kind, and the names it leaves to search_path. */
export interface AdmittedStatement {
  kind: StatementKind
  calls: string[]
  operators: string[]
}

/** The words a statement uses as names, for the text check (StatementVerdict.names). */
export type NamesUsed = ReadonlySet<string> | readonly string[]

/**
 * Everything a statement must pass before it runs, in order:
 *
 *   1. PostgreSQL's own parser (lib/mcp/read-query-ast.ts): exactly one
 *      SELECT / EXPLAIN SELECT / SHOW, using only allowlisted functions,
 *      operators, types and settings, with the arguments those take, naming no
 *      catalog, no system column and no schema but this project's. This is the
 *      boundary for catalog METADATA, which grants cannot hide.
 *   2. The text checks (assertReadOnlySql), an independent second layer.
 *
 * A statement that does not parse is refused. If the parser cannot be loaded,
 * nothing runs (SQL_PARSER_UNAVAILABLE, 503). Neither falls back to the text
 * checks alone.
 *
 * Answers what the statement is, from its parse tree, for the row cap, and the
 * names it leaves to search_path, which execute() checks against the project's
 * own schema just before the statement runs (ownCodeRefusal).
 */
export async function admitReadQuery(sqlRaw: string, projectId: string): Promise<AdmittedStatement> {
  const sql = typeof sqlRaw === 'string' ? sqlRaw.trim() : ''
  if (!sql) throw new ReadQueryError('Empty query.', 'EMPTY_QUERY')
  if (sql.length > MAX_SQL_LENGTH) {
    throw new ReadQueryError(
      `The statement is ${sql.length} characters long; run_query accepts at most ${MAX_SQL_LENGTH}.`,
      'QUERY_TOO_LONG',
    )
  }
  const verdict = await checkReadQuery(sql, workspaceSchemaName(projectId))
  if (verdict.refusal) throw refusalError(verdict.refusal)
  assertReadOnlySql(sql, verdict.names)
  return { kind: verdict.kind, calls: verdict.calls, operators: verdict.operators }
}

function refusalError(refusal: StatementRefusal): ReadQueryError {
  return new ReadQueryError(
    refusal.message,
    refusal.code,
    refusal.hint ? HINTS[refusal.hint] : undefined,
    refusal.status ?? 400,
  )
}

/**
 * The text checks: the second layer behind the parser (see admitReadQuery),
 * and the shape and keyword refusals agents have always been given.
 *
 * `names` are the words the statement's parse tree uses as names
 * (StatementVerdict.names). A write verb among them is a column, a table or an
 * alias, not a verb: `SELECT comment FROM reviews` was refused for "the keyword
 * COMMENT" until this read them, and an agent had to leave the column out
 * (production QA, 2026-11-27). Without them every match is refused, as before,
 * so a caller with no parse tree gets the stricter answer.
 */
export function assertReadOnlySql(sqlRaw: string, names: NamesUsed = []): void {
  const sql = sqlRaw.trim()
  if (!sql) {
    throw new ReadQueryError('Empty query.', 'EMPTY_QUERY')
  }

  const bare = stripSqlNoise(sql).trim().replace(/;\s*$/, '')

  if (bare.includes(';')) {
    throw new ReadQueryError(
      'Only a single statement is allowed. Remove the ";" and send one query per call.',
      'MULTI_STATEMENT',
      HINTS.multi,
    )
  }

  if (!READ_VERBS.test(bare)) {
    throw new ReadQueryError(
      `run_query executes read-only SQL. A statement must begin with SELECT, WITH, EXPLAIN, SHOW, TABLE or VALUES.`,
      'NOT_READ_ONLY',
      HINTS.verb,
    )
  }

  const named = new Set<string>(names)
  for (const write of bare.matchAll(new RegExp(WRITE_VERBS.source, 'gi'))) {
    const word = write[1].toLowerCase().replace(/\s+/g, ' ')
    // The word as a name the statement uses, which the parser has already read
    // as one. Anything else is the verb, and is refused whatever layer one said.
    if (named.has(word)) continue
    throw new ReadQueryError(
      `run_query is read-only and rejected the keyword "${word.toUpperCase()}".`,
      'NOT_READ_ONLY',
      HINTS.write,
    )
  }

  // EXPLAIN ANALYZE actually EXECUTES the plan. Harmless for a SELECT under a
  // read-only role, but it would run a data-modifying statement for real if one
  // ever slipped past the checks above, so refuse it rather than depend on them.
  // PostgreSQL accepts the British spelling, EXPLAIN ANALYSE, as the same option.
  if (/^explain\b/i.test(bare) && /\banaly[sz]e\b/i.test(bare)) {
    throw new ReadQueryError(
      'EXPLAIN ANALYZE executes the statement. Use plain EXPLAIN for the plan.',
      'NOT_READ_ONLY',
    )
  }

  // With quoted identifiers kept: `"pg_proc"` names pg_proc exactly as the bare
  // word does, and blanking it like a string literal let
  // `SELECT proname, prosrc FROM "pg_proc"` read every project's function source.
  const catalog = CATALOG_REFERENCE.exec(stripSqlNoise(sql, { keepIdentifiers: true }))
  if (catalog) {
    throw new ReadQueryError(
      `run_query does not read the PostgreSQL system catalogs (matched "${catalog[0]}").`,
      'CATALOG_NOT_READABLE',
      HINTS.catalog,
    )
  }
}

/**
 * System-catalog and information_schema references, which `run_query` refuses.
 *
 * ── Why a syntactic refusal here, when grants are the boundary everywhere else ─
 *
 * This module's own header says the guards are defence in depth and "must never
 * be relied on" as the security boundary — because for TENANT ROWS they are not.
 * A `SELECT * FROM workspace_other.orders` fails on a missing grant, and that is
 * a guarantee no parser bug can undo.
 *
 * The catalogs are the one place where that argument does not hold, and the
 * documentation claimed otherwise. `pg_catalog` is readable by PUBLIC by
 * default and is INSTANCE-WIDE, not per-schema: a plain
 * `SELECT proname, prosrc FROM pg_proc` from a project's read-only role returned
 * the full source of ~10 other tenants' functions, and `pg_namespace` enumerates
 * every customer's schema — hence every customer's project id. Reported from a
 * real session on 2026-07-22 against the claim that run_query "cannot read
 * another project."
 *
 * There is no grant that fixes this proportionately. Revoking the catalogs from
 * PUBLIC instance-wide would break `pg_dump` and `\d` for the read-only
 * credentials this platform deliberately hands out (see lib/services/
 * direct-access.ts) — a shipped feature traded away to close a metadata leak.
 * So this boundary IS the statement, and saying so plainly is part of the fix:
 * the claim in the docs has been corrected to match rather than the other way
 * round.
 *
 * That boundary is now decided by PostgreSQL's own parser
 * (lib/mcp/read-query-ast.ts, run first by admitReadQuery), because this
 * pattern could not decide it: it missed `"pg_proc"` until quoted identifiers
 * were kept for it, and it still cannot see `U&"\0070g_proc"`, an object id cast
 * to `regnamespace`, or a query passed to `query_to_xml` as a string. It stays
 * as a second layer, independent of the first.
 *
 * What the refusal costs is nothing an agent needs: schema introspection is
 * served by read_backend_state and get_table_schema, which read the live catalog
 * server-side and filter to the calling project. The hint names them, because a
 * refusal that does not say where to go instead costs a whole turn of guessing.
 *
 * ── Why the rule is a PREFIX and not a list of catalog names ─────────────────
 *
 * Every catalog schema and every relation in pg_catalog and pg_toast begins
 * with `pg_`, and PostgreSQL reserves the prefix for schema, tablespace and role
 * names. So "any identifier beginning with pg_" is exhaustive over the catalogs,
 * in this version of Postgres or any later one that adds new catalogs. An
 * enumerated list would have to be maintained forever and would be wrong the
 * first time it was not. The prefix is NOT reserved for tables and columns: a
 * project may create a table named pg_notes, and run_query refuses it too.
 *
 * Matched after `stripSqlNoise` with quoted identifiers kept, so a row whose
 * TEXT contains "pg_proc" cannot trip it while `"pg_proc"`, an identifier, does;
 * and on word boundaries, so a column named `information_schema_notes` is not a
 * false positive.
 */
const CATALOG_REFERENCE = /\b(?:information_schema|pg_[a-z0-9_]+)\b/i

// ── Redaction ────────────────────────────────────────────────────────────────

/**
 * Secret-bearing columns are blanked before the rows leave the process.
 *
 * The read-only role can legitimately SELECT the end-user `users` table (a
 * deliberate direct-access decision: an owner may read their own project's
 * data). That is defensible for a human at a psql prompt. It is NOT the same
 * risk for an agent, whose results land in an LLM context window, a host
 * transcript, and quite possibly a log the user never reads. `/db/users` is
 * locked for exactly this reason, and this surface must not quietly reopen it.
 *
 * Values are replaced, not dropped, so the shape of the result still tells the
 * agent the column exists.
 */
const SECRET_COLUMN = /(password|passwd|pwd|secret|token|api_?key|private_?key|salt|cipher|credential)/i

export function redactRows(
  rows: Record<string, unknown>[],
): { rows: Record<string, unknown>[]; redactedColumns: string[] } {
  if (rows.length === 0) return { rows, redactedColumns: [] }
  const redacted = Object.keys(rows[0]).filter((c) => SECRET_COLUMN.test(c))
  if (redacted.length === 0) return { rows, redactedColumns: [] }
  return {
    rows: rows.map((r) => {
      const copy = { ...r }
      for (const c of redacted) if (copy[c] !== null && copy[c] !== undefined) copy[c] = '[redacted]'
      return copy
    }),
    redactedColumns: redacted,
  }
}

// ── Execution ────────────────────────────────────────────────────────────────

export async function runReadQuery(
  projectId: string,
  sql: string,
  limit: number = DEFAULT_ROWS,
): Promise<ReadQueryResult> {
  const statement = await admitReadQuery(sql, projectId)
  try {
    return await execute(projectId, sql, limit, statement)
  } catch (err) {
    // 42501 = insufficient_privilege. A table created outside the governed DDL
    // path has no grant for the read-only role yet, and the agent would see a
    // baffling "permission denied" for a table it can plainly see in
    // list_tables. Re-syncing is idempotent and only ever grants THIS project's
    // own schema, so a genuine cross-tenant attempt still fails after the retry.
    // Brief, and its failure is not the answer: with a table held by another
    // session the retry says again what was refused.
    if ((err as { code?: string })?.code !== '42501') throw err
    const { syncDirectAccessGrants } = await import('@/lib/services/direct-access')
    await syncDirectAccessGrants(projectId, { brief: true }).catch(() => {})
    return execute(projectId, sql, limit, statement)
  }
}

/**
 * The functions, operators and casts in the project's own schema, which
 * search_path puts beside pg_catalog when the statement runs.
 */
const OWN_CODE = `
  SELECT 'function' AS kind, p.proname AS name
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = $1
  UNION ALL
  SELECT 'operator', o.oprname
    FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid = o.oprnamespace
   WHERE n.nspname = $1
  UNION ALL
  SELECT 'cast', p.proname
    FROM pg_catalog.pg_cast c JOIN pg_catalog.pg_proc p ON p.oid = c.castfunc
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = $1`

/**
 * The project's own code a statement would reach.
 *
 * PostgreSQL resolves an unqualified function or operator through search_path,
 * which holds the project's schema, and picks the best match among pg_catalog's
 * and that schema's: lower(1) runs a lower(int) defined there, `'a'::text +
 * 'b'::text` an operator + defined there, and a cast through the schema's own
 * function runs wherever a value of its type is converted. Such objects come
 * from a read-write login the project's admin allowed schema changes on
 * (lib/services/direct-access.ts); apply_migration creates none
 * (lib/mcp/migration-parser.ts refuses CREATE FUNCTION, TYPE and the rest).
 * run_query runs PostgreSQL's built-ins only, so a statement that leaves one of
 * those names to search_path is refused, and while the schema defines such a
 * cast, every statement is.
 */
export function ownCodeRefusal(
  defined: Array<{ kind: string; name: string }>,
  statement: { calls: string[]; operators: string[] },
): ReadQueryError | null {
  const cast = defined.find((d) => d.kind === 'cast')
  if (cast) {
    return new ReadQueryError(
      `run_query does not run statements in this project while its schema defines a cast through its own ` +
        `function ${cast.name}(): PostgreSQL may call it wherever a value is converted, and run_query runs only ` +
        `PostgreSQL's built-ins.`,
      'FUNCTION_NOT_ALLOWED',
      HINTS.ownCode,
    )
  }
  const functions = new Set(defined.filter((d) => d.kind === 'function').map((d) => d.name))
  const call = statement.calls.find((name) => functions.has(name))
  if (call) {
    return new ReadQueryError(
      `run_query does not call ${call}() here: this project's schema defines a function named ${call}, which ` +
        'PostgreSQL may pick over the built-in one.',
      'FUNCTION_NOT_ALLOWED',
      HINTS.ownCode,
    )
  }
  const operators = new Set(defined.filter((d) => d.kind === 'operator').map((d) => d.name))
  const operator = statement.operators.find((name) => operators.has(name))
  if (operator) {
    return new ReadQueryError(
      `run_query does not apply ${operator} here: this project's schema defines an operator ${operator}, which ` +
        'PostgreSQL may pick over the built-in one.',
      'OPERATOR_NOT_ALLOWED',
      HINTS.ownCode,
    )
  }
  return null
}

/**
 * PostgreSQL stopping a statement for what it used: SQLSTATE 53100 (disk
 * full), 53200 (out of memory) and 53400 (a configured limit, such as
 * temp_file_limit on temporary files). The statement is the caller's to
 * narrow, so it is answered as theirs, never as a lost connection: only
 * 53300, too many connections, is Backenly's (isConnectionFailure).
 */
const RESOURCE_LIMITS: { [sqlstate: string]: string } = {
  '53100': 'PostgreSQL ran out of disk space for the query\'s temporary files and stopped it.',
  '53200': 'PostgreSQL ran out of memory for the query and stopped it.',
  '53400': 'The query went past a limit PostgreSQL sets on one statement (temp_file_limit, for temporary files) and was stopped.',
}

export function resourceRefusal(err: unknown): ReadQueryError | null {
  const code = (err as { code?: unknown })?.code
  if (typeof code !== 'string' || !Object.prototype.hasOwnProperty.call(RESOURCE_LIMITS, code)) return null
  return new ReadQueryError(`${RESOURCE_LIMITS[code]} Nothing was changed.`, 'QUERY_TOO_EXPENSIVE', HINTS.expensive)
}

async function execute(
  projectId: string,
  sql: string,
  limit: number,
  statement: AdmittedStatement,
): Promise<ReadQueryResult> {
  const cap = Math.min(Math.max(1, Math.floor(limit)), MAX_ROWS)
  const schema = workspaceSchemaName(projectId)
  // The project's own database, in its region, where its read-only role
  // exists. The developer-facing credential carries a PUBLIC host built for
  // psql; the server dials the database the way it reaches it itself. A region
  // this process has no connection for is refused (REGION_NOT_CONFIGURED),
  // never tried against another region.
  const projectUrl = await projectDatabaseUrl(projectId)
  // Provisioning is idempotent and instant; a read tool should never make the
  // agent go and arrange its own access first.
  const cred = await readOnlyLogin(projectId)

  const client = new Client({
    ...readOnlyConnection(projectUrl, cred),
    connectionTimeoutMillis: 10_000,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  } as any)
  // A connection lost while idle is reported here; unhandled, it ends the process.
  client.on('error', () => {})

  const started = Date.now()
  try {
    try {
      await client.connect()
    } catch (err) {
      throw connectionFailed(projectId, err)
    }
    // Read-only transaction: a second, independent guarantee alongside the
    // role's grants and its default_transaction_read_only setting.
    await client.query('BEGIN READ ONLY')
    await client.query(`SET LOCAL search_path TO ${quoteIdent(schema)}`)
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`)
    // The statement was checked as PostgreSQL parses it with
    // standard_conforming_strings on, the server default, where a backslash in
    // '...' is an ordinary character. A role or database that turned it off
    // would end a literal later than the check did: in
    // SELECT 'x\' || ' AS c, (SELECT count(*) FROM pg_proc) AS leak --'
    // the check sees two string literals and the server would run a subquery
    // on pg_proc. Pinned for this transaction, so both read the same statement.
    await client.query('SET LOCAL standard_conforming_strings = on')
    // The project's own functions, operators and casts, read in this
    // transaction as the role the statement runs as, just before it runs.
    const own = await client.query({ text: OWN_CODE, values: [schema] })
    const ownCode = ownCodeRefusal(own.rows as Array<{ kind: string; name: string }>, statement)
    if (ownCode) throw ownCode
    const res = await client.query({ text: capped(sql, cap, statement.kind), rowMode: 'array' })
    await client.query('ROLLBACK')

    const fields = (res.fields ?? []).map((f: any) => ({ name: f.name, dataType: String(f.dataTypeID) }))
    const all = materialise(res.rows as unknown as unknown[][], fields)
    const truncated = all.length > cap
    const { rows, redactedColumns } = redactRows(truncated ? all.slice(0, cap) : all)

    return {
      rows,
      rowCount: rows.length,
      truncated,
      fields,
      redactedColumns,
      ms: Date.now() - started,
    }
  } catch (err) {
    // The statement's own errors (a typo, a missing column, a timeout) are the
    // caller's to read, and so is running out of disk, memory or
    // temp_file_limit, said plainly. A connection lost part-way is Backenly's.
    if (!(err instanceof ReadQueryError)) {
      const resource = resourceRefusal(err)
      if (resource) {
        const e = err as { code?: unknown; message?: unknown }
        console.error(`[read-query] project ${projectId}: statement stopped, ${String(e?.code)} ${String(e?.message)}`)
        throw resource
      }
      if (isConnectionFailure(err)) throw connectionFailed(projectId, err)
    }
    throw err
  } finally {
    await client.end().catch(() => {})
  }
}

function connectionFailed(projectId: string, err: unknown): ReadQueryError {
  const e = err as { code?: unknown; message?: unknown }
  // 53300 is also the server's own max_connections; only the login's limit says "for role".
  if (e?.code === '53300' && /too many connections for role/i.test(String(e?.message ?? ''))) {
    return new ReadQueryError(READ_CONNECTION_LIMIT_REACHED, 'CONNECTION_LIMIT_REACHED', undefined, 429)
  }
  console.error(
    `[read-query] read-only connection failed for project ${projectId}: ${String(e?.code ?? '')} ${String(e?.message ?? err)}`,
  )
  return new ReadQueryError(READ_CONNECTION_FAILED, 'DATABASE_UNAVAILABLE', undefined, 503)
}

/**
 * Enforce the row cap IN POSTGRES rather than by slicing what came back.
 *
 * Truncating after the fact still transfers and materialises every row, so a
 * `SELECT * FROM a_million_rows` would exhaust memory before the cap ever
 * applied — the cap would look like it worked while protecting nothing.
 *
 * One extra row is requested so truncation can be reported honestly instead of
 * returning exactly `cap` rows and leaving the agent to guess whether more
 * exist. Postgres permits duplicate output column names in a subquery, so a
 * join selecting `a.id` and `b.id` wraps without complaint.
 *
 * EXPLAIN / SHOW cannot be wrapped in a subquery and return trivially few rows,
 * so they are passed through untouched. Which one a statement is comes from its
 * parse tree (admitReadQuery), never from its text: reading the text, a nested
 * comment (`/* /* *\/ show *\/ SELECT ...`) made a SELECT look like SHOW, and it
 * ran unwrapped, every row materialised.
 */
export function capped(sql: string, cap: number, kind: StatementKind): string {
  const bare = sql.trim().replace(/;\s*$/, '')
  if (kind !== 'select') return bare
  return `SELECT * FROM (\n${bare}\n) AS _bkn_read_query LIMIT ${cap + 1}`
}

/**
 * `rowMode: 'array'` is used so duplicate column names from a join survive as
 * distinct columns. Object mode silently collapses `a.id` and `b.id` into one
 * key — a wrong answer with no error, which is exactly the failure class this
 * whole change exists to remove.
 */
function materialise(rows: unknown[][], fields: { name: string }[]): Record<string, unknown>[] {
  const seen = new Map<string, number>()
  const names = fields.map((f) => {
    const n = seen.get(f.name) ?? 0
    seen.set(f.name, n + 1)
    return n === 0 ? f.name : `${f.name}__${n + 1}`
  })
  return rows.map((r) => {
    const o: Record<string, unknown> = {}
    names.forEach((name, i) => { o[name] = r[i] })
    return o
  })
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/**
 * Migration SQL → governed typed actions.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 *
 * Backenly's write governance requires typed actions: every mutation is planned,
 * verified and reversible because the kernel knows what it MEANS, not just what
 * text was executed. That is the product, and it is not negotiable.
 *
 * But it produced a reliability tax we were paying every single session. An
 * agent connecting over MCP has seen millions of lines of SQL and zero lines of
 * our tool vocabulary. Its prior — formed on `execute_sql` / `apply_migration`
 * style database tools, on psql, on every ORM — is "a database tool takes SQL".
 * Ours did not, so the agent guessed, and `run_query` refused it as NOT_READ_ONLY
 * over and over. Measured on the live key: writes-sent-to-the-read-tool were the
 * single largest error class.
 *
 * The fix is not to abandon typed actions. It is to stop making the agent speak
 * them. This module accepts the grammar the model already knows and TRANSLATES
 * it into the grammar the kernel already enforces. Familiar SQL ergonomics on
 * the outside; Backenly's governance underneath.
 *
 * ── Why a parser and not an LLM ─────────────────────────────────────────────
 *
 * Translating SQL→actions with a model would reintroduce exactly the
 * nondeterminism this exists to remove: the same migration could parse two ways
 * on two days, and a mis-parse would be a silent wrong write rather than a loud
 * refusal. Parsing is deterministic, testable, and fails closed.
 *
 * ── The refusal contract ────────────────────────────────────────────────────
 *
 * Anything this parser cannot map is REFUSED, never guessed — and every refusal
 * names the specific way forward. A dead-end error costs an agent a whole turn
 * of blind retrying; a refusal that names the alternative costs it one call.
 * That difference is most of the reliability gap we are closing.
 */

import { isEveryRowPredicate, validateBooleanExpression, validateConversionExpression } from '@/lib/db/sql-expression'
import { describeTarget, type DeclaredForeignKey, type ReferentialAction } from '@/lib/db/declared-foreign-key'
import { ALLOWED_EXTENSIONS, EXTENSION_SCHEMA, isAllowedExtension, notAllowedReason } from '@/lib/services/extension-allowlist'

/**
 * The typed-action vocabulary the governance kernel accepts.
 *
 * `args` must match the dispatch contract in lib/ai/brain/tools.ts EXACTLY —
 * these are handed straight to `dispatchTool`. Emitting a plausible-looking but
 * wrong shape here (`{from, to}` where the tool wants `{oldName, newName}`) is
 * the worst bug this module can have: it type-checks, it reads correctly, and
 * it silently does nothing or the wrong thing. Tests assert against the real
 * contract for that reason, not against this parser's own idea of it.
 */
export interface PlannedAction {
  tool: string
  args: Record<string, unknown>
  /** The statement this came from, for the receipt and for error attribution. */
  source: string
  /** Anything the agent should know that isn't an error — e.g. skipped columns. */
  notes?: string[]
}

export class MigrationParseError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly hint?: string,
    readonly statement?: string,
  ) {
    super(message)
    this.name = 'MigrationParseError'
  }
}

// ── Statement splitting ──────────────────────────────────────────────────────

/**
 * Split on semicolons that are real statement terminators — not ones inside a
 * string literal, quoted identifier, comment, or dollar-quoted body.
 *
 * Unlike `run_query`, multi-statement input is WELCOME here: a migration is
 * naturally several statements, and forcing one call per statement would make a
 * five-column table take five round trips (and leave the schema half-built if
 * the agent stopped early).
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = []
  let cur = ''
  let i = 0
  while (i < sql.length) {
    const two = sql.slice(i, i + 2)
    if (two === '--') {
      const nl = sql.indexOf('\n', i)
      i = nl === -1 ? sql.length : nl
      continue
    }
    if (two === '/*') {
      const end = sql.indexOf('*/', i + 2)
      i = end === -1 ? sql.length : end + 2
      continue
    }
    const ch = sql[i]
    if (ch === "'" || ch === '"') {
      const quote = ch
      cur += ch
      i++
      while (i < sql.length) {
        cur += sql[i]
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { cur += sql[i + 1]; i += 2; continue }
          i++
          break
        }
        i++
      }
      continue
    }
    if (ch === '$') {
      const tag = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i))
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length)
        const end = close === -1 ? sql.length : close + tag[0].length
        cur += sql.slice(i, end)
        i = end
        continue
      }
    }
    if (ch === ';') {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
      i++
      continue
    }
    cur += ch
    i++
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/**
 * Split a comma-separated list at depth 0 only, so `numeric(10,2)` stays one
 * item. Splitting naively on "," is the classic way a hand-rolled DDL parser
 * silently mangles precision types.
 */
function splitTopLevel(s: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === "'" || ch === '"') {
      const quote = ch
      cur += ch
      i++
      while (i < s.length) {
        cur += s[i]
        if (s[i] === quote) {
          if (s[i + 1] === quote) { cur += s[i + 1]; i += 2; continue }
          i++
          break
        }
        i++
      }
      continue
    }
    // Brackets too: a comma inside ARRAY['a','b'] separates elements, not items.
    if (ch === '(' || ch === '[') depth++
    if (ch === ')' || ch === ']') depth--
    if (ch === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
      i++
      continue
    }
    cur += ch
    i++
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/** Extract the (...) body at the first top-level paren, with its bounds. */
function parenBody(s: string): { body: string; before: string } | null {
  const start = s.indexOf('(')
  if (start === -1) return null
  let depth = 0
  for (let i = start; i < s.length; i++) {
    if (s[i] === '(') depth++
    else if (s[i] === ')') {
      depth--
      if (depth === 0) return { body: s.slice(start + 1, i), before: s.slice(0, start) }
    }
  }
  return null
}

function unquoteIdent(raw: string): string {
  const t = raw.trim().replace(/;$/, '').trim()
  if (t.startsWith('"') && t.endsWith('"') && t.length > 1) {
    return t.slice(1, -1).replace(/""/g, '"')
  }
  return t.toLowerCase()
}

/**
 * Reject a schema-qualified name. The MCP key already scopes every call to one
 * project, and the workspace schema is on the search_path — so a qualified name
 * is either redundant or an attempt to reach outside the tenant. Postgres grants
 * would refuse the latter anyway, but refusing it HERE gives the agent a message
 * it can act on instead of an opaque permission error.
 */
function assertUnqualified(name: string, stmt: string): void {
  if (name.includes('.')) {
    throw new MigrationParseError(
      `Schema-qualified name "${name}" is not allowed.`,
      'QUALIFIED_NAME',
      'Write the bare table name — your project schema is already in scope. Use `posts`, not `workspace_x.posts`.',
      stmt,
    )
  }
}

// ── Type mapping ─────────────────────────────────────────────────────────────

/**
 * PostgreSQL type → Backenly's column vocabulary.
 *
 * Aliases matter more than they look: an agent writes `VARCHAR(255)`, `SERIAL`,
 * `TIMESTAMPTZ` and `DOUBLE PRECISION` interchangeably, and every one of those
 * failing would just move the error from "wrong tool" to "wrong type name".
 */
const TYPE_MAP: Record<string, string> = {
  text: 'text', varchar: 'text', 'character varying': 'text', char: 'text',
  character: 'text', citext: 'text', name: 'text',
  int: 'int', integer: 'int', int4: 'int', smallint: 'int', int2: 'int', serial: 'int',
  bigint: 'bigint', int8: 'bigint', bigserial: 'bigint',
  boolean: 'boolean', bool: 'boolean',
  timestamp: 'timestamp', timestamptz: 'timestamp',
  'timestamp with time zone': 'timestamp', 'timestamp without time zone': 'timestamp',
  date: 'timestamp', 'time': 'timestamp',
  uuid: 'uuid',
  json: 'jsonb', jsonb: 'jsonb',
  numeric: 'numeric', decimal: 'numeric', real: 'numeric', float4: 'numeric',
  float8: 'numeric', 'double precision': 'numeric', money: 'numeric',
}

/**
 * Array types are a first-class column shape, not an exotic edge case.
 *
 * `text[]` was refused with "use backend_chat" — for a type that appears in
 * ordinary schemas (tags, role lists, image URLs) and that Postgres has
 * supported forever. The refusal pushed authors to `jsonb`, which silently
 * costs them the array operators (`&&`, `@>`, `ANY`) that were the reason to
 * choose an array in the first place. Reported as gap #9.
 *
 * Both spellings Postgres accepts are matched: the standard `text[]` suffix and
 * the SQL-standard `text ARRAY`. Multi-dimensional declarations (`text[][]`)
 * collapse to one dimension because Postgres does not actually enforce
 * dimensionality — pretending otherwise would be a promise the database does
 * not keep.
 */
function arrayElementOf(base: string): string | null {
  const suffix = /^(.*?)\s*(?:\[\s*\d*\s*\])+$/.exec(base)
  if (suffix) return suffix[1].trim()
  const kw = /^(.*?)\s+array(?:\s*\[\s*\d*\s*\])?$/.exec(base)
  if (kw) return kw[1].trim()
  return null
}

function mapType(rawType: string, stmt: string): string {
  // Strip precision/length — `numeric(10,2)` and `varchar(255)` map on the base.
  const base = rawType.replace(/\([^)]*\)/g, '').trim().toLowerCase().replace(/\s+/g, ' ')

  const element = arrayElementOf(base)
  if (element) {
    const mappedElement = TYPE_MAP[element]
    if (!mappedElement) {
      throw new MigrationParseError(
        `Unsupported array element type "${element}" in "${rawType.trim()}".`,
        'UNSUPPORTED_TYPE',
        `Arrays are supported over any scalar Backenly type: ${SUPPORTED_TYPE_LIST}. ` +
        `So text[], int[], uuid[] and numeric[] all work — "${element}[]" does not. ` +
        `If "${element}" is an enum or a custom domain, describe the column via backend_chat — ` +
        `it models the value domain as a CHECK constraint over text[], which get_table_schema then ` +
        `reports with its permitted values.`,
        stmt,
      )
    }
    return `${mappedElement}[]`
  }

  const mapped = TYPE_MAP[base]
  if (!mapped) {
    throw new MigrationParseError(
      `Unsupported column type "${rawType.trim()}".`,
      'UNSUPPORTED_TYPE',
      `Supported types: ${SUPPORTED_TYPE_LIST} ` +
      `(plus the usual aliases — varchar, serial, timestamptz, double precision), ` +
      `and an array of any of them (text[], int[], uuid[]). ` +
      `For enums, custom domains or PostGIS, use backend_chat and describe what you need.`,
      stmt,
    )
  }
  return mapped
}

/** Named once so the error text and the docs can never disagree. */
const SUPPORTED_TYPE_LIST = 'text, int, bigint, boolean, timestamp, uuid, jsonb, numeric'

/**
 * Declared types, each with the one spelling the executor creates.
 *
 * The vocabulary above (TYPE_MAP) is Backenly's eight column kinds, and it is
 * lossy: `timestamptz`, `date` and `time` all become `timestamp`, and
 * `numeric(10,2)` loses its scale. The executor then built the column from the
 * kind, and from the column's NAME where the kind was text, so on production
 * (2026-11-09) `session_id text` was created as uuid and a merge turned
 * `refunded_at timestamptz` into `timestamp without time zone`. A statement's
 * type is a declaration, so it is now carried exactly.
 *
 * Left on the vocabulary, as before: `serial`/`bigserial` (they are a sequence
 * and a default, not a type), `citext` (an extension) and `name`.
 */
const EXACT_TYPES: Record<string, string> = {
  text: 'text', varchar: 'varchar', 'character varying': 'varchar', char: 'char', character: 'char',
  int: 'integer', integer: 'integer', int4: 'integer', smallint: 'smallint', int2: 'smallint',
  bigint: 'bigint', int8: 'bigint',
  boolean: 'boolean', bool: 'boolean',
  timestamp: 'timestamp', 'timestamp without time zone': 'timestamp',
  timestamptz: 'timestamptz', 'timestamp with time zone': 'timestamptz',
  date: 'date', time: 'time', 'time without time zone': 'time',
  uuid: 'uuid', json: 'json', jsonb: 'jsonb',
  numeric: 'numeric', decimal: 'numeric', real: 'real', float4: 'real', float8: 'double precision',
  'double precision': 'double precision', money: 'money',
}

/** Length, precision or scale a declared type may carry through. */
const TYPE_MODIFIER: Record<string, RegExp> = {
  varchar: /^\d{1,5}$/,
  char: /^\d{1,4}$/,
  numeric: /^\d{1,4}(?:,\d{1,4})?$/,
  timestamp: /^[0-6]$/,
  timestamptz: /^[0-6]$/,
  time: /^[0-6]$/,
}

/**
 * The declared type in its canonical spelling, or undefined where the
 * vocabulary is kept. `rawType` has already passed mapType.
 */
export function exactSqlType(rawType: string): string | undefined {
  const trimmed = rawType.trim().toLowerCase().replace(/\s+/g, ' ')
  // The same array reading mapType applied, so the two cannot disagree.
  const element = arrayElementOf(trimmed)
  const array = element !== null
  const scalar = (element ?? trimmed).trim()
  const modifier = /\(([^)]*)\)/.exec(scalar)?.[1]?.replace(/\s+/g, '')
  // `timestamp(3) with time zone` puts the modifier before the words.
  const base = scalar.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim()
  const exact = EXACT_TYPES[base]
  if (!exact) return undefined
  let out = exact
  if (modifier !== undefined) {
    if (!TYPE_MODIFIER[exact]?.test(modifier)) return undefined
    out = `${exact}(${modifier})`
  }
  return array ? `${out}[]` : out
}

// ── Column definition parsing ────────────────────────────────────────────────

interface ParsedColumn {
  name: string
  type: string
  /**
   * The type exactly as the statement declared it, in one canonical spelling
   * (`timestamptz`, `date`, `numeric(10,2)`, `text`). The executor creates this
   * type and never one inferred from the column's name (exactSqlType).
   */
  sqlType?: string
  nullable?: boolean
  unique?: boolean
  /** The referenced table, as the executor's `fkTo` contract has always named it. */
  fkTo?: string
  /** The whole REFERENCES clause; with it the executor installs exactly this key. */
  references?: DeclaredForeignKey
  default?: string
}

/** Identifiers that begin a table-level constraint rather than a column. */
const TABLE_CONSTRAINT = /^(primary\s+key|foreign\s+key|unique|check|constraint|exclude)\b/i

// ── Foreign keys: the whole REFERENCES clause ────────────────────────────────
//
// This used to read the referenced table and nothing after it, and the executor
// chose the rest: `REFERENCES guilds(id) ON DELETE SET NULL` was installed as ON
// DELETE CASCADE, so deleting a guild deleted its members. The clause is now
// read to its end and carried whole (lib/db/declared-foreign-key.ts), and
// anything in it that cannot be installed exactly is refused, not dropped. What
// it does not say takes SQL's meaning: no ON DELETE is NO ACTION.

const REFERENTIAL_ACTION = /^on\s+(delete|update)\s+(no\s+action|restrict|cascade|set\s+null|set\s+default)\b/i
const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/

/**
 * Read the REFERENCES clause at the start of `text` (literals already masked)
 * and return the key it declares and how many characters it spans.
 */
function readReferences(text: string, stmt: string, name?: string): { fk: DeclaredForeignKey; length: number } {
  const head = /^references\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$.]*)\s*/i.exec(text)
  if (!head) {
    throw new MigrationParseError(
      'Malformed REFERENCES clause.',
      'BAD_STATEMENT',
      'e.g. `REFERENCES users(id) ON DELETE CASCADE`.',
      stmt,
    )
  }
  const table = unquoteIdent(head[1])
  assertUnqualified(table, stmt)
  let at = head[0].length
  // No column named: SQL's meaning is the referenced table's primary key, left
  // to PostgreSQL to resolve, as it is in the statement Backenly sends.
  let column: string | undefined
  if (text[at] === '(') {
    const close = text.indexOf(')', at)
    const cols = close === -1 ? [] : splitTopLevel(text.slice(at + 1, close)).map((c) => unquoteIdent(c))
    if (cols.length !== 1 || !cols[0]) {
      throw new MigrationParseError(
        `Composite foreign keys are not supported.`,
        'UNSUPPORTED_CONSTRAINT',
        `Reference one column, e.g. REFERENCES ${table}(id), or describe the relationship via backend_chat.`,
        stmt,
      )
    }
    column = cols[0]
    at = close + 1
  }
  for (const [what, value] of [['table', table], ['column', column], ['constraint name', name]] as const) {
    if (value !== undefined && !PLAIN_NAME.test(value)) {
      throw new MigrationParseError(
        `The foreign key's ${what} "${value}" is not a name Backenly can install.`,
        'UNSUPPORTED_CONSTRAINT',
        'Use a plain name: letters, digits and underscores, starting with a letter.',
        stmt,
      )
    }
  }

  const actions: { delete?: ReferentialAction; update?: ReferentialAction } = {}
  for (;;) {
    const rest = text.slice(at)
    const gap = rest.length - rest.trimStart().length
    const clause = rest.slice(gap)
    const action = REFERENTIAL_ACTION.exec(clause)
    if (action) {
      const event = action[1].toLowerCase() as 'delete' | 'update'
      const rule = action[2].replace(/\s+/g, ' ').toUpperCase() as ReferentialAction
      if (actions[event]) {
        throw new MigrationParseError(`ON ${event.toUpperCase()} is given twice.`, 'BAD_STATEMENT', undefined, stmt)
      }
      // PostgreSQL 15's column list (`ON DELETE SET NULL (a)`) is not modelled.
      if (/^\s*\(/.test(clause.slice(action[0].length))) {
        throw new MigrationParseError(
          `ON ${event.toUpperCase()} ${rule} with a column list is not supported.`,
          'UNSUPPORTED_CONSTRAINT',
          `Write ON ${event.toUpperCase()} ${rule} without the column list.`,
          stmt,
        )
      }
      actions[event] = rule
      at += gap + action[0].length
      continue
    }
    const match = /^match\s+(simple|full|partial)\b/i.exec(clause)
    if (match) {
      // On one column MATCH FULL behaves exactly as MATCH SIMPLE, the default.
      if (match[1].toLowerCase() === 'partial') {
        throw new MigrationParseError(
          'MATCH PARTIAL is not supported.',
          'UNSUPPORTED_CONSTRAINT',
          'Remove it. On one column MATCH SIMPLE (the default) and MATCH FULL behave the same.',
          stmt,
        )
      }
      at += gap + match[0].length
      continue
    }
    if (/^(?:not\s+)?deferrable\b|^initially\s+(?:deferred|immediate)\b/i.test(clause)) {
      throw new MigrationParseError(
        'Deferrable foreign keys are not supported.',
        'UNSUPPORTED_CONSTRAINT',
        'Remove DEFERRABLE and INITIALLY; the key is then checked as each statement runs.',
        stmt,
      )
    }
    break
  }
  return {
    fk: {
      table,
      ...(column ? { column } : {}),
      onDelete: actions.delete ?? 'NO ACTION',
      onUpdate: actions.update ?? 'NO ACTION',
      ...(name ? { name } : {}),
    },
    length: at,
  }
}

/** `FOREIGN KEY (column) REFERENCES …`, a table constraint, read whole. */
function readForeignKeyConstraint(
  spec: string,
  name: string | undefined,
  stmt: string,
): { column: string; fk: DeclaredForeignKey } {
  const head = /^foreign\s+key\s*\(([^)]*)\)\s*/i.exec(spec)
  const cols = head ? splitTopLevel(head[1]).map((c) => unquoteIdent(c)) : []
  if (!head || cols.length !== 1 || !cols[0]) {
    throw new MigrationParseError(
      `Composite foreign keys are not supported.`,
      'UNSUPPORTED_CONSTRAINT',
      `Describe the relationship via backend_chat and it will be modelled for you.`,
      stmt,
    )
  }
  const { fk, length } = readReferences(maskLiterals(spec).slice(head[0].length), stmt, name)
  const trailing = spec.slice(head[0].length + length).trim()
  if (trailing) {
    throw new MigrationParseError(
      `Could not translate "${trailing.slice(0, 40)}" after the foreign key.`,
      'UNSUPPORTED_CONSTRAINT',
      'A foreign key is FOREIGN KEY (column) REFERENCES table(column) [ON DELETE …] [ON UPDATE …].',
      stmt,
    )
  }
  return { column: cols[0], fk }
}

// ── CHECK constraints ────────────────────────────────────────────────────────

/**
 * A CHECK lifted out of a CREATE TABLE, to be applied as a follow-up action.
 *
 * ── Why these are extracted rather than ignored ─────────────────────────────
 *
 * This parser used to drop every CHECK in a CREATE TABLE on the floor. Both
 * spellings — inline on the column
 *
 *     status text NOT NULL CHECK (status IN ('pending','accepted','declined'))
 *
 * and table-level
 *
 *     CONSTRAINT connections_no_self CHECK (requester_id <> addressee_id)
 *
 * were silently discarded and the migration reported ✅. The author believed
 * their schema enforced a value domain for as long as it took them to re-read
 * it; every row written in between could hold anything. Reported as defect #1,
 * and it is the worst class of bug this surface can have: a mutation tool that
 * says it did something it did not do.
 *
 * `create_table` cannot carry them (its contract is columns, not constraints),
 * so a CREATE TABLE now expands into create_table + one add_constraint per
 * CHECK. If any of those fail the caller is told exactly which, instead of
 * being told everything worked.
 */
interface ParsedCheck {
  /** The expression text, validated but otherwise verbatim from the author. */
  expression: string
  /** Every column the expression references. */
  columns: string[]
  /** The author's constraint name, when they gave one. */
  name?: string
}

/**
 * Scan for `CHECK (...)` clauses at paren depth 0, respecting string literals
 * and quoted identifiers, and return them along with the text that remains.
 *
 * A regex cannot do this: `CHECK (status IN ('a','b'))` has nested parens, and
 * `DEFAULT 'needs check (soon)'` has the keyword inside a literal. Both appear
 * in real migrations.
 */
function extractChecks(s: string): { checks: string[]; rest: string } {
  const checks: string[] = []
  let rest = ''
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === "'" || ch === '"') {
      const quote = ch
      rest += ch
      i++
      while (i < s.length) {
        rest += s[i]
        if (s[i] === quote) {
          if (s[i + 1] === quote) { rest += s[i + 1]; i += 2; continue }
          i++
          break
        }
        i++
      }
      continue
    }
    const kw = /^check\s*\(/i.exec(s.slice(i))
    if (kw) {
      const paren = parenBody(s.slice(i + kw[0].length - 1))
      if (paren) {
        checks.push(paren.body.trim())
        // Skip past the whole `CHECK (...)` clause.
        i += kw[0].length - 1 + paren.body.length + 2
        continue
      }
    }
    rest += ch
    i++
  }
  return { checks, rest }
}

/**
 * Validate and normalise one CHECK into a ParsedCheck, or refuse it.
 *
 * The grammar lives in lib/db/sql-expression.ts because `add_constraint` is also
 * callable directly as a brain tool, without passing through this parser. When
 * the two paths had separate ideas of what was safe, the guarantee was whichever
 * was weaker — and for a while the executor had no validation at all.
 *
 * Multi-column expressions are accepted. A CHECK spanning two columns is not
 * ambiguous in SQL — it is a table-level constraint — and refusing it as
 * AMBIGUOUS_CONSTRAINT (defect #11) made `CHECK (user_a < user_b)` and
 * `CHECK (requester_id <> addressee_id)` inexpressible.
 */
function toParsedCheck(expression: string, stmt: string, name?: string): ParsedCheck {
  const checked = validateBooleanExpression(expression, { requireColumn: true })
  if (checked.kind !== 'ok') {
    throw new MigrationParseError(
      `CHECK expression rejected: ${checked.reason}`,
      'UNSAFE_CONSTRAINT',
      checked.hint,
      stmt,
    )
  }
  return { expression: checked.expression, columns: checked.columns, ...(name ? { name } : {}) }
}

/** Refuse a predicate that cannot safely reach DDL. Used for partial indexes. */
function assertSafeCheckExpression(expr: string, stmt: string): void {
  const checked = validateBooleanExpression(expr, { requireColumn: true })
  if (checked.kind !== 'ok') {
    throw new MigrationParseError(
      `WHERE predicate rejected: ${checked.reason}`,
      'UNSAFE_CONSTRAINT',
      checked.hint,
      stmt,
    )
  }
}

function parseColumnDef(def: string, stmt: string, checksOut?: ParsedCheck[]): ParsedColumn | null {
  if (TABLE_CONSTRAINT.test(def.trim())) return null // handled by the caller

  // name is the first token (possibly quoted); the type is what follows, up to
  // the first constraint keyword.
  // [\s\S] rather than `.` with the /s flag: the build targets below es2018,
  // where dotAll is a compile error. Column definitions do span lines.
  const m = /^\s*("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]*)$/.exec(def)
  if (!m) {
    throw new MigrationParseError(
      `Could not parse column definition: "${def.trim()}".`,
      'BAD_COLUMN_DEF',
      'Expected `name type [constraints]`, e.g. `title text NOT NULL`.',
      stmt,
    )
  }
  const name = unquoteIdent(m[1])
  const rest = m[2].trim()

  // Type = everything before the first constraint keyword. Multi-word types
  // (`double precision`, `timestamp with time zone`) must survive this, so the
  // boundary is a keyword list, not the first space.
  // `array` is a boundary too: `text ARRAY NOT NULL` must not read the keyword
  // as part of a multi-word type name.
  const boundary = /\b(not\s+null|null|primary\s+key|unique|references|default|check|generated|collate|constraint)\b/i
  const bIdx = rest.search(boundary)
  const rawType = (bIdx === -1 ? rest : rest.slice(0, bIdx)).trim()
  let modifiers = bIdx === -1 ? '' : rest.slice(bIdx)

  // ── Inline CHECK, in both spellings ─────────────────────────────────────────
  //
  //   status text CHECK (status IN ('a','b'))
  //   status text CONSTRAINT status_valid CHECK (status IN ('a','b'))
  //
  // Lifted out FIRST so the remaining modifier text (NOT NULL / DEFAULT /
  // REFERENCES) is parsed without a nested paren body confusing it, and so a
  // `CONSTRAINT <name>` prefix that belongs to the CHECK is not mistaken for a
  // constraint on the column itself.
  {
    const namedInline = /\bconstraint\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+(?=check\s*\()/i.exec(modifiers)
    const inlineName = namedInline ? unquoteIdent(namedInline[1]) : undefined
    if (namedInline) {
      modifiers = modifiers.slice(0, namedInline.index) + modifiers.slice(namedInline.index + namedInline[0].length)
    }
    const { checks, rest: withoutChecks } = extractChecks(modifiers)
    modifiers = withoutChecks
    for (const expr of checks) {
      if (!checksOut) {
        // ALTER TABLE ADD COLUMN has no follow-up channel in its own action, so
        // a CHECK there must be refused rather than dropped. Naming the working
        // alternative costs the agent one call instead of a silent wrong schema.
        throw new MigrationParseError(
          `A CHECK cannot be declared inline on ADD COLUMN.`,
          'UNSUPPORTED_CONSTRAINT',
          `Add the column first, then the constraint: ` +
          `ALTER TABLE <table> ADD COLUMN ${name} ${rawType}; ` +
          `ALTER TABLE <table> ADD CONSTRAINT <name> CHECK (${expr});`,
          stmt,
        )
      }
      checksOut.push(toParsedCheck(expr, stmt, inlineName))
    }
  }

  const col: ParsedColumn = { name, type: mapType(rawType, stmt) }
  const declared = exactSqlType(rawType)
  if (declared) col.sqlType = declared

  // ── Nullability: absence is a statement, not a gap ──────────────────────────
  //
  // In SQL, a column without NOT NULL IS NULLABLE. That is not an omission the
  // platform is free to fill in — it is the declaration.
  //
  // This used to leave `nullable` undefined whenever NOT NULL was absent, which
  // handed the decision to `deriveConstraints`, whose rule is
  // `isRequired = !name.includes('optional') && !name.startsWith('is_')` — i.e.
  // almost everything becomes NOT NULL. So a migration declaring
  //
  //   description text,
  //   image_url   text
  //
  // produced two NOT NULL columns, and `apply_migration` reported success. Every
  // insert that omitted either one then failed against a constraint the author
  // never wrote and could not see in their own migration.
  //
  // PRIMARY KEY is excluded because it implies NOT NULL in SQL itself; claiming
  // nullability there would contradict the same declaration this is honouring.
  // ── Every keyword search below runs against a MASKED copy ───────────────────
  //
  // `DEFAULT 'needs check (soon)'` used to produce `default: "'needs"`, because
  // the extraction's boundary lookahead matched the word `check` INSIDE the
  // string literal. The same hazard applies to every other keyword: a default of
  // `'not null yet'` would have made the column NOT NULL, and `'see references'`
  // would have invented a foreign key.
  //
  // Masking replaces each quoted region with spaces of identical length, so
  // offsets still line up with the original and values are sliced from the
  // original text. Searching the mask and slicing the source is the only version
  // of this that is correct for both.
  let mask = maskLiterals(modifiers)

  // ── REFERENCES, read whole and taken out first ──────────────────────────────
  // Its actions spell NULL and DEFAULT (`ON DELETE SET NULL`, `SET DEFAULT`),
  // which the scans below would read as the column's own. The mask keeps quoted
  // identifiers as written, so the clause is read from it directly.
  // `CONSTRAINT <name> REFERENCES …` names the key.
  const refAt = /\breferences\b/i.exec(mask)
  if (refAt) {
    const namedRef = /\bconstraint\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+$/i.exec(mask.slice(0, refAt.index))
    const { fk, length } = readReferences(mask.slice(refAt.index), stmt, namedRef ? unquoteIdent(namedRef[1]) : undefined)
    col.fkTo = fk.table
    col.references = fk
    const from = namedRef ? namedRef.index : refAt.index
    const to = refAt.index + length
    mask = mask.slice(0, from) + ' '.repeat(to - from) + mask.slice(to)
    modifiers = modifiers.slice(0, from) + ' '.repeat(to - from) + modifiers.slice(to)
  }

  if (/\bnot\s+null\b/i.test(mask)) col.nullable = false
  else if (/\bprimary\s+key\b/i.test(mask)) col.nullable = false
  else col.nullable = true

  if (/\bunique\b/i.test(mask) || /\bprimary\s+key\b/i.test(mask)) col.unique = true

  // Anchored on the keyword alone, never `default\s+`: a masked literal is a run
  // of spaces, and a greedy `\s+` would consume the very value being extracted.
  const defStart = /\bdefault\b/i.exec(mask)
  if (defStart) {
    let from = defStart.index + defStart[0].length
    while (from < modifiers.length && /\s/.test(modifiers[from])) from++
    const tail = mask.slice(from)
    const stop = tail.search(/\s+(?:not\s+null|null|unique|primary\s+key|references|check|collate|constraint|generated)\b/i)
    const value = modifiers.slice(from, stop === -1 ? undefined : from + stop).trim()
    if (value) col.default = value
  }

  return col
}

/**
 * Blank out every single-quoted string LITERAL, preserving length so offsets map
 * back onto the original text.
 *
 * Two deliberate choices:
 *
 *   - The filler is `~`, not a space. A space would make the masked region look
 *     like the `\s+` that separates modifiers, so `DEFAULT 'x' NOT NULL` would
 *     report its boundary at the start of the literal and extract an empty
 *     default. `~` cannot appear in an identifier or a keyword and is not
 *     whitespace, so it terminates a word scan without becoming a separator.
 *
 *   - Double-quoted identifiers are left ALONE. They are names, not values, and
 *     the REFERENCES scan has to be able to read `REFERENCES "Users"(id)` out of
 *     the mask. Only literals can carry the arbitrary user text this exists to
 *     neutralise.
 */
function maskLiterals(s: string): string {
  let out = ''
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === "'") {
      out += '~'
      i++
      while (i < s.length) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") { out += '~~'; i += 2; continue }
          out += '~'
          i++
          break
        }
        out += '~'
        i++
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

// ── Statement translation ────────────────────────────────────────────────────

/**
 * `id` / `created_at` / `updated_at` are provisioned by create_table itself.
 * An agent writing idiomatic SQL will almost always include them, and passing
 * them through would either duplicate the column or fight the platform's own
 * primary key. Dropping them silently is wrong too — the receipt reports it.
 *
 * The receipt must also say what REPLACES them. create_table adds camelCase
 * `"createdAt"` / `"updatedAt"`, so an agent that declared `created_at` and is
 * told only "skipped, provisioned automatically" goes on to order by a column
 * that does not exist.
 */
const MANAGED_REPLACEMENT =
  'every table already gets id, "createdAt" and "updatedAt" (camelCase, quote them in SQL) and "deleted_at"'
const MANAGED_COLUMNS = new Set(['id', 'created_at', 'updated_at'])

function translateCreateTable(stmt: string): PlannedAction[] {
  const head = /^create\s+table\s+(?:if\s+not\s+exists\s+)?/i.exec(stmt)
  if (!head) throw new MigrationParseError('Malformed CREATE TABLE.', 'BAD_STATEMENT', undefined, stmt)

  const afterHead = stmt.slice(head[0].length)
  const paren = parenBody(afterHead)
  if (!paren) {
    throw new MigrationParseError(
      'CREATE TABLE needs a parenthesised column list.',
      'BAD_STATEMENT',
      'e.g. `CREATE TABLE posts (title text NOT NULL, body text)`.',
      stmt,
    )
  }

  const tableName = unquoteIdent(paren.before)
  assertUnqualified(tableName, stmt)

  const columns: ParsedColumn[] = []
  const dropped: string[] = []
  const checks: ParsedCheck[] = []
  /** Multi-column UNIQUE → a unique index, applied after the table exists. */
  const compositeUniques: string[][] = []
  /** Table-level foreign keys, folded onto their columns once every column is read. */
  const tableForeignKeys: Array<{ column: string; fk: DeclaredForeignKey }> = []

  for (const part of splitTopLevel(paren.body)) {
    const trimmed = part.trim()

    // An explicitly named table-level constraint: `CONSTRAINT <name> <spec>`.
    // The name is carried through rather than discarded — see translateAddConstraint.
    const named = /^constraint\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]*)$/i.exec(trimmed)
    const spec = named ? named[2].trim() : trimmed
    const specName = named ? unquoteIdent(named[1]) : undefined

    // Table-level FOREIGN KEY (col) REFERENCES … — folded onto the column after
    // the loop, because SQL lets the constraint come before the column it names.
    // Matching only columns already read used to drop such a key without a word.
    if (/^foreign\s+key\b/i.test(spec)) {
      tableForeignKeys.push(readForeignKeyConstraint(spec, specName, stmt))
      continue
    }

    // Table-level UNIQUE (...). One column folds onto the column definition;
    // several become a composite unique index, which is what a multi-column
    // UNIQUE constraint IS in Postgres (it is implemented by one). Refusing it
    // — as this used to — while the hint pointed at CREATE UNIQUE INDEX, which
    // then dropped both the composite-ness and the uniqueness, was defect #10
    // compounding defects #4 and #5.
    const tableUnique = /^unique\s*(?:\(([\s\S]*)\))?/i.exec(spec)
    if (tableUnique && /^unique\b/i.test(spec)) {
      const cols = splitTopLevel(tableUnique[1] ?? '').map((c) => unquoteIdent(c))
      if (cols.length === 1) {
        const existing = columns.find((c) => c.name === cols[0])
        if (existing) existing.unique = true
        else compositeUniques.push(cols)
        continue
      }
      if (cols.length > 1) { compositeUniques.push(cols); continue }
    }

    // Table-level CHECK — lifted out and applied as a follow-up action.
    if (/^check\s*\(/i.test(spec)) {
      const body = parenBody(spec)
      if (!body) {
        throw new MigrationParseError(
          `Malformed table-level CHECK: "${spec.slice(0, 60)}".`,
          'BAD_STATEMENT',
          'e.g. CHECK (start_date < end_date).',
          stmt,
        )
      }
      checks.push(toParsedCheck(body.body, stmt, specName))
      continue
    }

    // PRIMARY KEY (col) — Backenly provisions `id` itself, so an author's
    // primary key over a managed column is redundant rather than an error.
    if (/^primary\s+key\b/i.test(spec)) {
      const body = parenBody(spec)
      const pkCols = body ? splitTopLevel(body.body).map((c) => unquoteIdent(c)) : []
      if (pkCols.length === 1 && MANAGED_COLUMNS.has(pkCols[0])) continue
      throw new MigrationParseError(
        `Backenly manages the primary key — a table cannot declare its own.`,
        'UNSUPPORTED_CONSTRAINT',
        `Every table gets a managed \`id uuid PRIMARY KEY\`. To enforce uniqueness on ` +
        `${pkCols.length ? `(${pkCols.join(', ')})` : 'other columns'}, use UNIQUE instead — ` +
        `Backenly creates a unique index for it.`,
        stmt,
      )
    }

    if (/^exclude\b/i.test(spec)) {
      throw new MigrationParseError(
        `EXCLUDE constraints are not supported.`,
        'UNSUPPORTED_CONSTRAINT',
        `Most EXCLUDE rules can be expressed as a UNIQUE index or a CHECK. If yours cannot, ` +
        `describe it via backend_chat.`,
        stmt,
      )
    }

    // Anything left that began with CONSTRAINT is a constraint shape we do not
    // model. Refuse it — this is precisely the path that used to fall through
    // `parseColumnDef` returning null and vanish without a trace.
    if (named) {
      throw new MigrationParseError(
        `Constraint "${specName}" uses a form Backenly cannot translate: "${spec.slice(0, 60)}".`,
        'UNSUPPORTED_CONSTRAINT',
        `Supported inside CREATE TABLE: UNIQUE (…), FOREIGN KEY (…) REFERENCES …, CHECK (…). ` +
        `For anything else, describe the rule via backend_chat.`,
        stmt,
      )
    }

    const col = parseColumnDef(part, stmt, checks)
    if (!col) {
      throw new MigrationParseError(
        `Could not translate "${trimmed.slice(0, 60)}" inside CREATE TABLE ${tableName}.`,
        'UNSUPPORTED_CONSTRAINT',
        `Expected a column definition or a UNIQUE / FOREIGN KEY / CHECK constraint.`,
        stmt,
      )
    }
    if (MANAGED_COLUMNS.has(col.name)) { dropped.push(col.name); continue }
    columns.push(col)
  }

  for (const { column, fk } of tableForeignKeys) {
    const target = columns.find((c) => c.name === column)
    if (!target) {
      throw new MigrationParseError(
        `FOREIGN KEY (${column}) names a column CREATE TABLE ${tableName} does not declare.`,
        'BAD_STATEMENT',
        `Declare ${column} in the column list.`,
        stmt,
      )
    }
    if (target.references) {
      throw new MigrationParseError(
        `${tableName}.${column} is given two foreign keys.`,
        'UNSUPPORTED_CONSTRAINT',
        `Declare one: either REFERENCES on the column or a FOREIGN KEY (${column}) constraint.`,
        stmt,
      )
    }
    target.fkTo = fk.table
    target.references = fk
  }

  if (columns.length === 0) {
    throw new MigrationParseError(
      `CREATE TABLE ${tableName} declares no columns Backenly can create.`,
      'NO_COLUMNS',
      `${MANAGED_REPLACEMENT} — declare at least one column of your own.`,
      stmt,
    )
  }

  const notes: string[] = []
  if (dropped.length) {
    notes.push(`${dropped.join(', ')} skipped: ${MANAGED_REPLACEMENT}. Order by "createdAt", not created_at.`)
  }

  // The table is created as written: the columns, keys, uniques and checks the
  // statement declares, and nothing a column's name suggests
  // (lib/ai/minimal-executor.ts, executeCreateTable).
  const actions: PlannedAction[] = [{
    tool: 'create_table',
    args: { tableName, columns, asWritten: true },
    source: stmt,
    ...(notes.length ? { notes } : {}),
  }]

  for (const cols of compositeUniques) {
    actions.push({
      tool: 'add_constraint',
      args: { tableName, columns: cols, constraintType: 'unique', asWritten: true },
      source: `${stmt} → UNIQUE (${cols.join(', ')})`,
    })
  }

  // Each expansion has a source of its own, so a run that stops between the
  // table and one of its rules is reported as not fully applied.
  for (const check of checks) {
    actions.push(checkAction(tableName, check, `${stmt} → CHECK (${check.expression})`))
  }

  return actions
}

/**
 * A validated CHECK → the add_constraint action that installs it.
 *
 * `columns` carries every referenced column so the executor can name the
 * constraint deterministically and verify it landed, and `columnName` stays set
 * for the single-column case so the existing column-scoped contract is
 * unchanged.
 */
function checkAction(tableName: string, check: ParsedCheck, source: string): PlannedAction {
  return {
    tool: 'add_constraint',
    args: {
      tableName,
      constraintType: 'check',
      expression: check.expression,
      columns: check.columns,
      ...(check.columns.length === 1 ? { columnName: check.columns[0] } : {}),
      ...(check.name ? { constraintName: check.name } : {}),
    },
    source,
  }
}

/**
 * A trailing CASCADE or RESTRICT, read without a regex that could backtrack.
 * CASCADE is refused: it also drops whatever depends on the object, which the
 * author did not name and nobody would have read.
 */
function withoutDropBehaviour(rest: string, what: string, stmt: string): string {
  const lower = rest.toLowerCase()
  for (const word of ['cascade', 'restrict']) {
    if (lower.endsWith(word) && /\s/.test(rest.charAt(rest.length - word.length - 1))) {
      if (word === 'cascade') {
        throw new MigrationParseError(
          `${what} … CASCADE is not supported.`,
          'UNSUPPORTED_STATEMENT',
          `CASCADE also drops whatever depends on it. Drop those first, then this.`,
          stmt,
        )
      }
      return rest.slice(0, rest.length - word.length).trimEnd()
    }
  }
  return rest
}

/**
 * ALTER TABLE t DROP CONSTRAINT [IF EXISTS] name [RESTRICT].
 *
 * Removes a rule, never a row, so it is translated rather than refused like the
 * other DROPs. It runs on a branch, and reaches production through a merge a
 * person approved or a person's own migration: an agent's on production is
 * refused (lib/mcp/apply-migration.ts).
 */
function translateDropConstraint(tableName: string, action: string, stmt: string): PlannedAction[] {
  let rest = action.replace(/^drop\s+constraint\s+/i, '').trim()
  let ifExists = false
  const ie = /^if\s+exists\s+/i.exec(rest)
  if (ie) {
    ifExists = true
    rest = rest.slice(ie[0].length)
  }
  rest = withoutDropBehaviour(rest, 'DROP CONSTRAINT', stmt)
  const name = /^("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)$/.exec(rest)
  if (!name) {
    throw new MigrationParseError(
      `Could not read the constraint to drop from "${action.slice(0, 60)}".`,
      'BAD_STATEMENT',
      `One constraint per statement: ALTER TABLE ${tableName} DROP CONSTRAINT <name>;`,
      stmt,
    )
  }
  return [{
    tool: 'drop_constraint',
    args: { tableName, constraintName: unquoteIdent(name[1]), ...(ifExists ? { ifExists: true } : {}) },
    source: stmt,
  }]
}

/**
 * DROP INDEX [CONCURRENTLY] [IF EXISTS] name [, …] [RESTRICT].
 *
 * Removes an index, never a row, so it is translated rather than refused like
 * the other DROPs, and runs where a constraint drop does. A unique index may be
 * dropped too: in a migration that is exactly what the author asked for, and it
 * is how a UNIQUE that Backenly made as an index is removed. CONCURRENTLY is
 * accepted and said not to apply, since a migration runs as one governed change
 * inside a transaction.
 */
function translateDropIndex(stmt: string): PlannedAction[] {
  let rest = stmt.replace(/^drop\s+index\s+/i, '').trim()
  const notes: string[] = []
  const concurrently = /^concurrently\s+/i.exec(rest)
  if (concurrently) {
    rest = rest.slice(concurrently[0].length)
    notes.push(
      'Dropped without CONCURRENTLY: a migration runs as one governed change, inside a transaction, where ' +
      'Postgres does not allow it. The drop holds a brief exclusive lock on the table.',
    )
  }
  let ifExists = false
  const ie = /^if\s+exists\s+/i.exec(rest)
  if (ie) {
    ifExists = true
    rest = rest.slice(ie[0].length)
  }
  rest = withoutDropBehaviour(rest, 'DROP INDEX', stmt)
  const names = splitTopLevel(rest).map((n) => unquoteIdent(n))
  if (names.length === 0 || names.some((n) => !n)) {
    throw new MigrationParseError('DROP INDEX names no index.', 'BAD_STATEMENT', 'e.g. DROP INDEX orders_email_key;', stmt)
  }
  for (const n of names) assertUnqualified(n, stmt)
  return names.map((indexName, i) => ({
    tool: 'drop_index',
    args: { indexName, ...(ifExists ? { ifExists: true } : {}), dropUniqueness: true },
    source: stmt,
    ...(i === 0 && notes.length ? { notes } : {}),
  }))
}

/**
 * Translate `ADD [CONSTRAINT name] <body>` into the governed action that
 * installs it.
 *
 * The author's constraint name is now CARRIED THROUGH rather than dropped. It
 * used to be stripped on the grounds that "the platform names its own", and the
 * platform's name was `chk_<table>_<column>` — which collides with every other
 * constraint on the same column. Combined with an executor that treated
 * Postgres's duplicate-name error as success, that produced defect #2: a second
 * CHECK on `status` reported "✅ Constraint already exists" and installed
 * nothing. Honouring the author's name removes the collision at its source, and
 * a generated name now derives from the definition, not just the column.
 */
function translateAddConstraint(tableName: string, body: string, stmt: string): PlannedAction[] {
  const named = /^constraint\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]*)$/i.exec(body.trim())
  const spec = (named ? named[2] : body).trim()
  const constraintName = named ? unquoteIdent(named[1]) : undefined

  const unique = /^unique\s*\(([\s\S]*)\)/i.exec(spec)
  if (unique) {
    const cols = splitTopLevel(unique[1]).map((c) => unquoteIdent(c))
    if (cols.length === 0) {
      throw new MigrationParseError(
        `UNIQUE names no columns.`,
        'BAD_STATEMENT',
        `e.g. ALTER TABLE ${tableName} ADD UNIQUE (email).`,
        stmt,
      )
    }
    // A UNIQUE constraint, one column or several, exactly as written: a real
    // constraint over every row, which ON CONFLICT (…) can target. It used to
    // become a unique index scoped to live rows, which no ON CONFLICT naming
    // only the columns can use (42P10), under a name the SQL never gave.
    return [{
      tool: 'add_constraint',
      args: {
        tableName,
        ...(cols.length === 1 ? { columnName: cols[0] } : {}),
        columns: cols,
        constraintType: 'unique',
        asWritten: true,
        ...(constraintName ? { constraintName } : {}),
      },
      source: stmt,
    }]
  }

  if (/^foreign\s+key\b/i.test(spec)) {
    const { column, fk } = readForeignKeyConstraint(spec, constraintName, stmt)
    return [{
      tool: 'add_constraint',
      args: {
        tableName,
        columnName: column,
        constraintType: 'foreign_key',
        expression: describeTarget(fk),
        referencedTable: fk.table,
        ...(constraintName ? { constraintName } : {}),
        references: fk,
      },
      source: stmt,
    }]
  }

  if (/^check\s*\(/i.test(spec)) {
    const check = parenBody(spec)
    if (!check) {
      throw new MigrationParseError(
        `Malformed CHECK: "${spec.slice(0, 60)}".`,
        'BAD_STATEMENT',
        'e.g. ADD CONSTRAINT price_positive CHECK (price > 0).',
        stmt,
      )
    }
    // Nothing may follow the closing paren. Trailing text was silently dropped,
    // which is the same silent-loss class as the constraints themselves: an
    // unbalanced `CHECK (a > 0) AND` would have installed only the first half of
    // the author's intended predicate and reported success.
    const trailing = spec.slice(check.before.length + check.body.length + 2).trim()
    if (trailing.replace(/;$/, '').trim()) {
      throw new MigrationParseError(
        `Unexpected text after the CHECK expression: "${trailing.slice(0, 40)}".`,
        'BAD_STATEMENT',
        `Put the whole predicate inside the parentheses: CHECK (${check.body.trim()} AND …).`,
        stmt,
      )
    }
    // A CHECK over several columns is a TABLE-level constraint, which is exactly
    // what Postgres makes it. It used to be refused as AMBIGUOUS_CONSTRAINT
    // (defect #11) because the executor's contract was column-scoped; the
    // executor now takes the column list, so `CHECK (user_a < user_b)` and
    // `CHECK (requester_id <> addressee_id)` both work.
    return [checkAction(tableName, toParsedCheck(check.body, stmt, constraintName), stmt)]
  }

  if (/^primary\s+key\b/i.test(spec)) {
    throw new MigrationParseError(
      `Primary keys cannot be added or changed.`,
      'UNSUPPORTED_CONSTRAINT',
      `Every Backenly table already has a managed \`id\` primary key. To enforce uniqueness on another column, use UNIQUE.`,
      stmt,
    )
  }

  throw new MigrationParseError(
    `Constraint type not supported: "${spec.slice(0, 60)}".`,
    'UNSUPPORTED_CONSTRAINT',
    `Supported: UNIQUE (col[, col…]), FOREIGN KEY (col) REFERENCES other(id), CHECK (expression) — ` +
    `including a CHECK spanning several columns.`,
    stmt,
  )
}

function translateAlterTable(stmt: string): PlannedAction[] {
  const head = /^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$.]*)\s+([\s\S]*)$/i.exec(stmt)
  if (!head) throw new MigrationParseError('Malformed ALTER TABLE.', 'BAD_STATEMENT', undefined, stmt)

  const tableName = unquoteIdent(head[1])
  assertUnqualified(tableName, stmt)

  // `ALTER TABLE t DROP COLUMN a, DROP COLUMN b`: several actions, each its own
  // step. Each step's source names its action, so a run that stops between two
  // of them reports exactly which took effect (fullyAppliedStatements).
  // Without the split the comma ran into the first action, and
  // `ADD COLUMN a numeric DEFAULT 0, ADD COLUMN b int` read as one column whose
  // default was "0, ADD COLUMN b int".
  const actions = splitTopLevel(head[2].trim())
  if (actions.length > 1) {
    return actions.flatMap((part) =>
      translateAlterAction(tableName, part, stmt).map((step) => ({
        ...step,
        source: `${stmt} → ${part}${step.source.slice(stmt.length)}`,
      })),
    )
  }
  return translateAlterAction(tableName, head[2].trim(), stmt)
}

/** One action of an ALTER TABLE. `stmt` is the whole statement, for sources and errors. */
function translateAlterAction(tableName: string, action: string, stmt: string): PlannedAction[] {

  // RENAME COLUMN a TO b
  const rename = /^rename\s+(?:column\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+to\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)/i.exec(action)
  if (rename) {
    return [{
      tool: 'rename_column',
      args: { tableName, oldName: unquoteIdent(rename[1]), newName: unquoteIdent(rename[2]) },
      source: stmt,
    }]
  }

  // ALTER [COLUMN] c [SET DATA] TYPE t [USING expr]: the column keeps its rows
  // and takes the declared type exactly. It runs on a branch, and reaches
  // production through a merge a person approved or through a person's
  // approval of the migration; either way the values before are kept with the
  // change (lib/changes/preserve.ts), so restoring puts them back.
  const retype = /^alter\s+(?:column\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+(?:set\s+data\s+)?type\s+([\s\S]+)$/i.exec(action)
  if (retype) return translateRetype(tableName, unquoteIdent(retype[1]), retype[2].trim(), stmt)

  // ALTER COLUMN c SET NOT NULL — maps cleanly onto a governed constraint.
  const setNotNull = /^alter\s+(?:column\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+set\s+not\s+null/i.exec(action)
  if (setNotNull) {
    return [{
      tool: 'add_constraint',
      args: { tableName, columnName: unquoteIdent(setNotNull[1]), constraintType: 'not_null' },
      source: stmt,
    }]
  }

  // ALTER COLUMN c DROP NOT NULL — the inverse. Relaxing a constraint destroys
  // no data, so it belongs here rather than behind the destructive gate.
  const dropNotNull = /^alter\s+(?:column\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+drop\s+not\s+null/i.exec(action)
  if (dropNotNull) {
    return [{
      tool: 'add_constraint',
      args: { tableName, columnName: unquoteIdent(dropNotNull[1]), constraintType: 'drop_not_null' },
      source: stmt,
    }]
  }

  // ALTER COLUMN c SET DEFAULT x / DROP DEFAULT
  const setDefault = /^alter\s+(?:column\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+set\s+default\s+([\s\S]+)$/i.exec(action)
  if (setDefault) {
    return [{
      tool: 'add_constraint',
      args: {
        tableName,
        columnName: unquoteIdent(setDefault[1]),
        constraintType: 'set_default',
        expression: setDefault[2].trim(),
      },
      source: stmt,
    }]
  }
  const dropDefault = /^alter\s+(?:column\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+drop\s+default/i.exec(action)
  if (dropDefault) {
    return [{
      tool: 'add_constraint',
      args: { tableName, columnName: unquoteIdent(dropDefault[1]), constraintType: 'drop_default' },
      source: stmt,
    }]
  }

  // ADD [COLUMN] [IF NOT EXISTS] def
  const add = /^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([\s\S]*)$/i.exec(action)
  if (add && !/^constraint\b/i.test(add[1].trim()) && !TABLE_CONSTRAINT.test(add[1].trim())) {
    // The CHECK channel is opened so a `CHECK` inline on ADD COLUMN becomes a
    // follow-up add_constraint instead of vanishing — the same defect #1 fix as
    // in CREATE TABLE, on the path an agent uses to evolve a live table.
    const checks: ParsedCheck[] = []
    const col = parseColumnDef(add[1], stmt, checks)
    if (!col) throw new MigrationParseError('Could not parse the added column.', 'BAD_COLUMN_DEF', undefined, stmt)
    const column: Record<string, unknown> = { name: col.name, type: col.type }
    if (col.sqlType !== undefined) column.sqlType = col.sqlType
    if (col.nullable !== undefined) column.nullable = col.nullable
    if (col.default !== undefined) column.default = col.default
    if (col.unique !== undefined) column.unique = col.unique
    if (col.fkTo !== undefined) column.fkTo = col.fkTo
    if (col.references !== undefined) column.references = col.references
    // As written, like CREATE TABLE: the column gets the type, NOT NULL, DEFAULT,
    // UNIQUE and REFERENCES it declares and nothing its name suggests, so
    // `ADD COLUMN customer_email text` is not made UNIQUE.
    // IF NOT EXISTS is kept: on a column the table has, Postgres leaves the
    // column, its default and its constraints as they are, and without it
    // refuses (42701). It was dropped here, so the first failed with a raw
    // 42701 and the second said "Added" and changed nothing (production audit,
    // 2026-12-05). lib/mcp/apply-migration.ts checkPlan holds both.
    const ifNotExists = /^add\s+(?:column\s+)?if\s+not\s+exists\s/i.test(action)
    const actions: PlannedAction[] = [{
      tool: 'add_column',
      args: { tableName, column, asWritten: true, ...(ifNotExists ? { ifNotExists: true } : {}) },
      source: stmt,
    }]
    for (const check of checks) actions.push(checkAction(tableName, check, `${stmt} → CHECK (${check.expression})`))
    return actions
  }

  // ADD CONSTRAINT ... / ADD UNIQUE (...) / ADD FOREIGN KEY (...)
  if (add) return translateAddConstraint(tableName, add[1].trim(), stmt)

  // DROP CONSTRAINT [IF EXISTS] name [RESTRICT]: removes a rule, not a row.
  if (/^drop\s+constraint\b/i.test(action)) return translateDropConstraint(tableName, action, stmt)

  // DROP [COLUMN] [IF EXISTS] c [RESTRICT]. Its values are kept with the change.
  if (/^drop\s+/i.test(action)) return translateDropColumn(tableName, action, stmt)

  throw new MigrationParseError(
    `ALTER TABLE action not supported: "${action.slice(0, 60)}".`,
    'UNSUPPORTED_STATEMENT',
    `Supported: ADD COLUMN, DROP COLUMN, RENAME COLUMN, ALTER COLUMN … TYPE / SET|DROP NOT NULL / SET|DROP DEFAULT, ` +
    `ADD CONSTRAINT and DROP CONSTRAINT. For anything else, use backend_chat and describe the intent.`,
    stmt,
  )
}

/**
 * Backenly's own columns, which a migration neither drops nor retypes: a
 * table's API, its policies and the foreign keys into it stand on `id`, and
 * the update trigger writes "updatedAt". Production's catalog decides the
 * primary key itself (lib/mcp/apply-migration.ts, refusedDrop); these names
 * are refused here already, before anything is asked of it.
 */
const KEPT_COLUMNS = new Set(['id', 'createdAt', 'updatedAt'])

function assertNotKeptColumn(columnName: string, what: string, stmt: string): void {
  if (!KEPT_COLUMNS.has(columnName)) return
  throw new MigrationParseError(
    `"${columnName}" is a column Backenly keeps on every table, so a migration does not ${what} it.`,
    'RESERVED_COLUMN',
    columnName === 'id'
      ? `The table's API, its row policies and the foreign keys into it depend on "id". To remove the table, describe it via backend_chat.`
      : `Backenly writes "${columnName}" on every row. Add a column of your own if you need another time.`,
    stmt,
  )
}

/**
 * ALTER TABLE t DROP [COLUMN] [IF EXISTS] c [RESTRICT].
 *
 * Run as written: without CASCADE, so PostgreSQL refuses it while a view, a
 * row policy or a foreign key from another table depends on the column, and
 * says which. CASCADE is refused, since it would remove those too.
 */
function translateDropColumn(tableName: string, action: string, stmt: string): PlannedAction[] {
  let rest = action.replace(/^drop\s+(?:column\s+)?/i, '').trim()
  let ifExists = false
  const ie = /^if\s+exists\s+/i.exec(rest)
  if (ie) {
    ifExists = true
    rest = rest.slice(ie[0].length)
  }
  rest = withoutDropBehaviour(rest, 'DROP COLUMN', stmt)
  const name = /^("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)$/.exec(rest)
  if (!name) {
    throw new MigrationParseError(
      `Could not read the column to drop from "${action.slice(0, 60)}".`,
      'BAD_STATEMENT',
      `One column per action: ALTER TABLE ${tableName} DROP COLUMN <name>, DROP COLUMN <other>;`,
      stmt,
    )
  }
  const columnName = unquoteIdent(name[1])
  assertNotKeptColumn(columnName, 'drop', stmt)
  return [{
    tool: 'drop_column',
    args: { tableName, columnName, ...(ifExists ? { ifExists: true } : {}), asWritten: true },
    source: stmt,
  }]
}

/**
 * ALTER [COLUMN] c [SET DATA] TYPE t [USING expr].
 *
 * The new type is the declared one, exactly (exactSqlType), never one chosen
 * from the column's name. Without USING, PostgreSQL's own conversion applies,
 * and it refuses one it does not have (text to integer), saying to add USING.
 * A USING expression converts the column's own value with built-in functions
 * and casts (validateConversionExpression); anything else is refused, since it
 * runs over every row as the platform.
 */
function translateRetype(tableName: string, columnName: string, rest: string, stmt: string): PlannedAction[] {
  assertNotKeptColumn(columnName, 'change the type of', stmt)
  const parts = /^([\s\S]+?)(?:\s+using\s+([\s\S]+))?$/i.exec(rest)
  const typeText = (parts?.[1] ?? '').trim()
  const using = parts?.[2]?.trim()
  if (/\bcollate\b/i.test(typeText)) {
    throw new MigrationParseError(
      `COLLATE is not supported on a type change.`,
      'UNSUPPORTED_STATEMENT',
      `Change the type without COLLATE: ALTER TABLE ${tableName} ALTER COLUMN ${columnName} TYPE ${typeText.replace(/\s+collate\b[\s\S]*$/i, '')};`,
      stmt,
    )
  }
  const newType = mapType(typeText, stmt)
  const sqlType = exactSqlType(typeText)
  if (!sqlType) {
    throw new MigrationParseError(
      `"${typeText}" cannot be a column's new type.`,
      'UNSUPPORTED_TYPE',
      /serial/i.test(typeText)
        ? `serial and bigserial are a sequence and a default, not a type. Change the type to integer or bigint.`
        : `Use one of: text, varchar(n), integer, bigint, smallint, numeric(p,s), real, double precision, boolean, date, ` +
          `timestamp, timestamptz, time, uuid, json, jsonb, or an array of one of them.`,
      stmt,
    )
  }
  const args: Record<string, unknown> = { tableName, columnName, newType, sqlType, asWritten: true }
  if (using !== undefined) {
    const checked = validateConversionExpression(using, {
      column: columnName,
      castType: (t) => exactSqlType(t) !== undefined,
      // A coding agent has no run_data_migration of its own.
      fillWith: 'a data migration through backend_chat',
    })
    if (checked.kind !== 'ok') {
      throw new MigrationParseError(
        `USING ${using.length > 60 ? `${using.slice(0, 59)}…` : using} cannot run here: ${checked.reason}`,
        'UNSAFE_EXPRESSION',
        checked.hint,
        stmt,
      )
    }
    args.using = checked.expression
  }
  return [{ tool: 'alter_column_type', args, source: stmt }]
}

/**
 * Index methods this translates. `btree` is the default and covers ordering and
 * equality; `gin` is the one an array or jsonb column actually needs, so
 * refusing it would take back most of the value of supporting arrays at all.
 */
const INDEX_METHODS = new Set(['btree', 'gin', 'gist', 'hash', 'brin'])

function translateCreateIndex(stmt: string): PlannedAction[] {
  const m = /^create\s+(unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?(?:("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+)?on\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$.]*)\s*([\s\S]*)$/i.exec(stmt)
  if (!m) throw new MigrationParseError('Malformed CREATE INDEX.', 'BAD_STATEMENT', undefined, stmt)

  const unique = !!m[1]
  const indexName = m[2] ? unquoteIdent(m[2]) : undefined
  const tableName = unquoteIdent(m[3])
  assertUnqualified(tableName, stmt)

  const tail = m[4] ?? ''
  const paren = parenBody(tail)
  if (!paren) {
    throw new MigrationParseError(
      'CREATE INDEX needs a parenthesised column list.',
      'BAD_STATEMENT',
      'e.g. `CREATE INDEX ON posts (author_id)`.',
      stmt,
    )
  }

  // ── Everything BEFORE the column list must be accounted for ────────────────
  // `CREATE INDEX ON t USING gin (tags)` put "USING gin " in `paren.before`,
  // which was thrown away without a word — the same silent-loss class as the
  // dropped UNIQUE. Anything here is either a method we translate or a refusal.
  let method: string | undefined
  const beforeCols = paren.before.trim()
  if (beforeCols) {
    const using = /^using\s+([A-Za-z_][A-Za-z0-9_]*)$/i.exec(beforeCols)
    if (!using) {
      throw new MigrationParseError(
        `Unsupported clause before the column list: "${beforeCols.slice(0, 40)}".`,
        'UNSUPPORTED_STATEMENT',
        `Supported: CREATE [UNIQUE] INDEX [name] ON <table> [USING <method>] (col[, col…]).`,
        stmt,
      )
    }
    method = using[1].toLowerCase()
    if (!INDEX_METHODS.has(method)) {
      throw new MigrationParseError(
        `Index method "${method}" is not supported.`,
        'UNSUPPORTED_STATEMENT',
        `Supported methods: ${[...INDEX_METHODS].join(', ')}.`,
        stmt,
      )
    }
  }

  // ── And everything AFTER it ────────────────────────────────────────────────
  // A partial index's WHERE clause is the whole point of a partial index. It was
  // being dropped silently, producing an index over every row and a ✅.
  // `paren.before` is tail.slice(0, openIndex), so the ')' sits at
  // before.length + 1 + body.length — derive the offset, never search for it.
  const afterCols = tail.slice(paren.before.length + paren.body.length + 2).trim()
  if (afterCols) {
    const where = /^where\s+([\s\S]+)$/i.exec(afterCols.replace(/;$/, '').trim())
    if (!where) {
      throw new MigrationParseError(
        `Unsupported clause after the column list: "${afterCols.slice(0, 40)}".`,
        'UNSUPPORTED_STATEMENT',
        `Supported: an optional WHERE predicate for a partial index. INCLUDE, WITH and ` +
        `tablespace clauses are not translated — describe the need via backend_chat.`,
        stmt,
      )
    }
    // `WHERE true` is an index over every row, as the statement without it is.
    // It names no column, so it is passed on as itself rather than checked as a
    // predicate, which would refuse it.
    const everyRow = isEveryRowPredicate(where[1])
    if (!everyRow) assertSafeCheckExpression(where[1], stmt)
    return [{
      tool: 'create_index',
      args: {
        tableName, ...indexColumnSpecs(paren.body, stmt), unique,
        ...(method ? { method } : {}),
        ...(indexName ? { indexName } : {}),
        where: everyRow ? 'true' : where[1].trim(),
        asWritten: true,
      },
      source: stmt,
    }]
  }

  // The caller's index NAME is honoured. It used to be dropped with a note
  // saying so — while the same call also silently dropped UNIQUE and every
  // column after the first (defects #4 and #5). The note drew attention to the
  // one harmless difference and said nothing about the two that mattered.
  //
  // `asWritten`: the index is created as the statement declares it. A UNIQUE
  // one is not scoped to live rows, as create_index scopes one on a table with
  // soft delete (lib/ai/minimal-executor.ts, executeCreateIndex).
  return [{
    tool: 'create_index',
    args: {
      tableName,
      ...indexColumnSpecs(paren.body, stmt),
      unique,
      ...(method ? { method } : {}),
      ...(indexName ? { indexName } : {}),
      asWritten: true,
    },
    source: stmt,
  }]
}

/** An identifier as SQL writes one: bare, or double-quoted. */
const IDENT_OR_QUOTED = String.raw`"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*`

/** `column [opclass[(params)]]` once ordering is stripped, the opclass optionally schema-qualified. */
const INDEX_ITEM = new RegExp(
  `^(${IDENT_OR_QUOTED})\\s+(?:(${IDENT_OR_QUOTED})\\s*\\.\\s*)?(${IDENT_OR_QUOTED})\\s*(\\([\\s\\S]*\\))?$`,
)

/**
 * The column list of an index, with ordering and NULLS placement stripped, and
 * the operator class written after a column kept.
 *
 * The operator class used to be stripped with them, so `(name gin_trgm_ops)`
 * reached the executor as `(name)` and failed with "data type text has no
 * default operator class for access method gin", and `USING gin (data
 * jsonb_path_ops)` built the default jsonb_ops index instead of the one written,
 * without a word. A class may be qualified by `public`, where Backenly installs
 * extensions, or by `pg_catalog`; any other schema is refused, because that is
 * not where an extension a migration installs ends up.
 */
function indexColumnSpecs(body: string, stmt: string): { columns: string[]; operatorClasses?: Record<string, string> } {
  const columns: string[] = []
  const operatorClasses: Record<string, string> = {}
  for (const raw of splitTopLevel(body)) {
    const item = raw.replace(/\s+nulls\s+(first|last)\b/gi, '').replace(/\s+(asc|desc)\b/gi, '').trim()
    const m = INDEX_ITEM.exec(item)
    // Not `column opclass`: an expression or a COLLATE, passed on as written for
    // the executor to refuse as an identifier, as before.
    if (!m || (!m[2] && /^collate$/i.test(m[3]))) {
      columns.push(unquoteIdent(item))
      continue
    }
    const column = unquoteIdent(m[1])
    const qualifier = m[2] ? unquoteIdent(m[2]) : null
    const opclass = unquoteIdent(m[3])
    if (m[4]) {
      throw new MigrationParseError(
        `Operator class parameters are not translated: "${item.slice(0, 60)}".`,
        'UNSUPPORTED_STATEMENT',
        `Write the operator class without parameters (e.g. \`${column} ${opclass}\`), which uses its defaults.`,
        stmt,
      )
    }
    if (qualifier && qualifier !== EXTENSION_SCHEMA && qualifier !== 'pg_catalog') {
      throw new MigrationParseError(
        `Operator class "${qualifier}.${opclass}" names a schema extensions are not installed in.`,
        'QUALIFIED_NAME',
        `Write it unqualified, \`${column} ${opclass}\`: Backenly installs every extension into ${EXTENSION_SCHEMA}, ` +
        `which is on every project's search path.`,
        stmt,
      )
    }
    if (!/^[a-z_][a-z0-9_]*$/.test(opclass) || column in operatorClasses) {
      throw new MigrationParseError(
        `Unsupported operator class in "${item.slice(0, 60)}".`,
        'UNSUPPORTED_STATEMENT',
        'An operator class is one lowercase name after its column, given once per column, e.g. `name gin_trgm_ops`.',
        stmt,
      )
    }
    columns.push(column)
    operatorClasses[column] = opclass
  }
  return Object.keys(operatorClasses).length > 0 ? { columns, operatorClasses } : { columns }
}

/** A VERSION as written: a string literal, a quoted identifier or a bare word. */
function unquoteVersion(raw: string): string {
  const t = raw.trim()
  if (t.startsWith("'") && t.endsWith("'") && t.length > 1) return t.slice(1, -1).replace(/''/g, "'")
  if (t.startsWith('"') && t.endsWith('"') && t.length > 1) return t.slice(1, -1).replace(/""/g, '"')
  return t
}

/**
 * `CREATE EXTENSION [IF NOT EXISTS] name [WITH] [SCHEMA s] [VERSION v] [CASCADE]`
 * → install_extension, which installs it as the console's Install button does
 * (lib/services/extensions.ts).
 *
 * A name off Backenly's allowlist refuses the whole migration here, before
 * anything runs, with the reason the console gives. Whether this server has
 * the extension, and lets a role that is not superuser install it, is the live
 * catalog's to say: apply_migration asks it before the first statement runs.
 * SCHEMA and VERSION are carried so the result can say what was not used:
 * every extension goes into one schema at the server's default version.
 * CASCADE has nothing to do, since no allowlisted extension requires another.
 *
 * With or without IF NOT EXISTS, one that is installed already is not an
 * error: on a database several projects share, another may have installed it,
 * and nothing in this project's migration could know.
 */
function translateCreateExtension(stmt: string): PlannedAction[] {
  // A hyphen is allowed bare, so `uuid-ossp` written unquoted is read as meant.
  const m = /^create\s+extension\s+(?:if\s+not\s+exists\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$-]*)([\s\S]*)$/i.exec(stmt)
  if (!m) {
    throw new MigrationParseError('Malformed CREATE EXTENSION.', 'BAD_STATEMENT', 'e.g. `CREATE EXTENSION IF NOT EXISTS pg_trgm`.', stmt)
  }
  const name = unquoteIdent(m[1])
  if (!isAllowedExtension(name)) {
    throw new MigrationParseError(
      notAllowedReason(name),
      'NOT_ALLOWED',
      `The allowlist: ${ALLOWED_EXTENSIONS.map((e) => e.name).join(', ')}. read_backend_state { section: "schema" } ` +
      'says which are installed, and which this server lets Backenly install.',
      stmt,
    )
  }

  let rest = m[2].trim()
  const take = (re: RegExp): RegExpExecArray | null => {
    const found = re.exec(rest)
    if (found) rest = rest.slice(found[0].length).trim()
    return found
  }
  take(/^with\b/i)
  let schema: string | undefined
  let version: string | undefined
  while (rest) {
    const s = take(/^schema\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)/i)
    if (s) { schema = unquoteIdent(s[1]); continue }
    const v = take(/^version\s+('(?:[^']|'')*'|"(?:[^"]|"")+"|[A-Za-z0-9_.$-]+)/i)
    if (v) { version = unquoteVersion(v[1]); continue }
    if (take(/^cascade\b/i)) continue
    throw new MigrationParseError(
      `Unsupported clause in CREATE EXTENSION: "${rest.slice(0, 40)}".`,
      'UNSUPPORTED_STATEMENT',
      'Supported: CREATE EXTENSION [IF NOT EXISTS] name [WITH] [SCHEMA schema] [VERSION version] [CASCADE].',
      stmt,
    )
  }

  return [{
    tool: 'install_extension',
    args: { name, ...(schema ? { schema } : {}), ...(version ? { version } : {}) },
    source: stmt,
  }]
}

function translateDml(stmt: string, verb: string): never {
  // DML is expressed far more naturally as SQL than as our filter DSL, but the
  // governed executors take structured input. Rather than build a second
  // half-parser for WHERE clauses — which would be wrong in subtle ways on
  // exactly the queries that matter — DML routes to the typed data tools and
  // says so explicitly.
  throw new MigrationParseError(
    `apply_migration handles schema changes, not row changes (got ${verb.toUpperCase()}).`,
    'DML_NOT_MIGRATION',
    `To change rows use the typed data tools: db_insert {table, row}, db_update {table, filter, patch}, db_delete {table, filter}. ` +
    `To READ rows use run_query with any SELECT.`,
    stmt,
  )
}

const DESTRUCTIVE_VERBS = /^(drop|truncate)\b/i

/**
 * A migration that is exactly one `DROP TABLE [IF EXISTS] name [RESTRICT]`:
 * the table it names. Null for anything else.
 *
 * A migration never drops a table by itself: translateStatement refuses the
 * statement (DESTRUCTIVE_REFUSED), and a drop waits for a person. But the
 * refusal sent the agent to backend_chat to ask for that, and backend_chat is
 * a model turn: one request that only queued a table drop for approval cost
 * about 60 AI credits, 29% of a Free month (production QA, 2026-11-27, report
 * 98). Nothing about the request needs a model. So the door that receives this
 * statement (app/api/mcp/tool/route.ts) reads it here and queues the drop for
 * approval itself, as the exact call a person approves.
 *
 * Only when it stands alone: an approval runs one exact call, so a drop is
 * never a step among a migration's others. More than one table, CASCADE and a
 * schema-qualified name are refused, in words that say what to send.
 */
export function loneTableDrop(sql: string): { tableName: string; ifExists: boolean } | null {
  const statements = splitStatements(sql)
  if (statements.length !== 1) return null
  const stmt = statements[0].trim()
  const head = /^drop\s+table\s+/i.exec(stmt)
  if (!head) return null
  let rest = stmt.slice(head[0].length).trim()
  let ifExists = false
  const ie = /^if\s+exists(?:\s+|$)/i.exec(rest)
  if (ie) {
    ifExists = true
    rest = rest.slice(ie[0].length)
  }
  rest = withoutDropBehaviour(rest, 'DROP TABLE', stmt)
  const raw = splitTopLevel(rest).map((n) => n.trim()).filter(Boolean)
  // A name as PostgreSQL reads one: quoted, or a plain identifier, so a stray
  // word is never read as a table called "if exists".
  const named = raw.filter((n) => /^"(?:[^"]|"")+"$/.test(n) || /^[A-Za-z_][A-Za-z0-9_$.]*$/.test(n))
  const names = named.length === raw.length ? named.map((n) => unquoteIdent(n)) : []
  if (raw.length > 0 && names.length === 0) {
    throw new MigrationParseError(
      `Could not read the table to drop from "${stmt.slice(0, 60)}".`,
      'BAD_STATEMENT',
      'e.g. DROP TABLE reviews; or DROP TABLE "Order Lines";',
      stmt,
    )
  }
  if (names.length !== 1 || !names[0]) {
    throw new MigrationParseError(
      names.length > 1 ? 'DROP TABLE names more than one table.' : 'DROP TABLE names no table.',
      'BAD_STATEMENT',
      'One table per call, e.g. DROP TABLE reviews; each drop waits for a person\'s approval on its own.',
      stmt,
    )
  }
  assertUnqualified(names[0], stmt)
  return { tableName: names[0], ifExists }
}

function translateStatement(stmt: string): PlannedAction[] {
  const s = stmt.trim()

  if (/^create\s+table\b/i.test(s)) return translateCreateTable(s)
  if (/^alter\s+table\b/i.test(s)) return translateAlterTable(s)
  if (/^create\s+(unique\s+)?index\b/i.test(s)) return translateCreateIndex(s)

  const dml = /^(insert|update|delete)\b/i.exec(s)
  if (dml) return translateDml(s, dml[1])

  if (/^drop\s+index\b/i.test(s)) return translateDropIndex(s)

  if (/^create\s+extension\b/i.test(s)) return translateCreateExtension(s)

  // A project's own SQL functions (lib/sql-functions/). Read with PostgreSQL's
  // own parser before anything runs (refusedSqlFunctionSteps in
  // lib/mcp/apply-migration.ts), so a clause Backenly writes itself, a
  // language it does not run, or a name in another schema is refused with the
  // whole migration, and nothing is applied.
  if (/^create\s+(or\s+replace\s+)?function\b/i.test(s)) return [{ tool: 'create_sql_function', args: { sql: s }, source: s }]
  if (/^(grant|revoke)\b[\s\S]*?\bon\s+function\b/i.test(s)) return [{ tool: 'set_function_grants', args: { sql: s }, source: s }]
  if (/^create\s+(or\s+replace\s+)?procedure\b/i.test(s)) {
    throw new MigrationParseError(
      'CREATE PROCEDURE is not supported: the app calls functions at /rpc/{name}.',
      'PROCEDURE_NOT_SUPPORTED',
      'Write it as CREATE FUNCTION name(args) RETURNS void LANGUAGE plpgsql AS $$ … $$.',
      s,
    )
  }

  // Neither door offers these (lib/services/extensions.ts): an extension is
  // shared by every project on the database, and Backenly cannot show what a
  // DROP would take from them.
  if (/^drop\s+extension\b/i.test(s)) {
    throw new MigrationParseError(
      'DROP EXTENSION is refused: Backenly never removes an extension. It is database-wide, so any project on this ' +
      'database may depend on it, and dropping it takes every column, index and function that uses it, in every project.',
      'DROP_EXTENSION_REFUSED',
      'Stop using it in your own schema instead (DROP INDEX, or ALTER TABLE … DROP COLUMN, through apply_migration); ' +
      'an extension nothing uses costs nothing. Removing one is for whoever operates the database.',
      s,
    )
  }
  if (/^alter\s+extension\b/i.test(s)) {
    throw new MigrationParseError(
      'ALTER EXTENSION is refused: Backenly does not change an installed extension. It is database-wide, so a new ' +
      'version, another schema, or a member added or dropped would change it for every project on this database.',
      'ALTER_EXTENSION_REFUSED',
      'CREATE EXTENSION IF NOT EXISTS installs one that is missing; read_backend_state { section: "schema" } lists ' +
      'what is installed, and at which version.',
      s,
    )
  }

  if (DESTRUCTIVE_VERBS.test(s)) {
    throw new MigrationParseError(
      `Destructive statements cannot run over MCP.`,
      'DESTRUCTIVE_REFUSED',
      /^drop\s+table\b/i.test(s)
        ? `Send DROP TABLE <name> to apply_migration on its own, on production: it is queued for a person's approval ` +
          `without using AI credits, and you get an approval id to poll with check_approval. It cannot be a step ` +
          `among a migration's others, or run on a branch.`
        : /^drop\s+function\b/i.test(s)
          ? `Send DROP FUNCTION <name>(<argument types>) to apply_migration on its own, on production: it waits for ` +
            `a person's approval, and you get an approval id to poll with check_approval. It cannot be a step among ` +
            `a migration's others, or run on a branch.`
          : `Describe the operation via backend_chat — it is parked in the project's Review Queue for human approval, and you get an approval id to poll with check_approval.`,
      s,
    )
  }

  if (/^(select|with)\b/i.test(s)) {
    throw new MigrationParseError(
      `apply_migration is for schema changes; this is a read.`,
      'READ_NOT_MIGRATION',
      `Use run_query for any SELECT — it runs full PostgreSQL reads including joins, aggregates and CTEs.`,
      s,
    )
  }

  // A CREATE POLICY is a real thing to want and the reason an agent reaches for
  // raw SQL here. It cannot be translated (Backenly's policies are governed
  // objects with a template and an owner column, not free text), but the answer
  // is a specific tool, not a shrug.
  if (/^create\s+policy\b/i.test(s) || /^alter\s+table\s+[\s\S]*row\s+level\s+security/i.test(s)) {
    throw new MigrationParseError(
      `Row-Level Security is not set through apply_migration.`,
      'RLS_NOT_MIGRATION',
      `Use set_rls — it takes the SAME per-command predicates you were about to write, installs them ` +
      `verbatim, and reads pg_policies back to confirm. A CREATE POLICY … FOR SELECT USING (x) becomes ` +
      `{ tableName, select: { using: "x" } }, and USING / WITH CHECK map to \`using\` / \`check\`. ` +
      `Name only the commands you want to change; the rest are left untouched. ` +
      `Predicates may reach a parent row with EXISTS (SELECT 1 FROM parent p WHERE p.id = child.parent_id AND …). ` +
      `read_backend_state {section:"rls"} shows what is installed now.`,
      s,
    )
  }

  if (/^create\s+(or\s+replace\s+)?(function|trigger|type|view|materialized|schema|sequence|domain)\b/i.test(s)) {
    const what = /^create\s+(?:or\s+replace\s+)?([a-z]+)/i.exec(s)?.[1]?.toLowerCase() ?? 'object'
    throw new MigrationParseError(
      `CREATE ${what.toUpperCase()} is not translated by apply_migration.`,
      'UNSUPPORTED_STATEMENT',
      what === 'trigger' ? `Describe the trigger via backend_chat — Backenly models it as a governed trigger with a rollback path.`
      : what === 'type' ? `Enums are not modelled as Postgres types. Use a text column with a CHECK: ` +
        `\`status text NOT NULL CHECK (status IN ('a','b'))\` — apply_migration applies that CHECK.`
      : `Describe what you need via backend_chat.`,
      s,
    )
  }

  throw new MigrationParseError(
    `Statement not supported: "${s.slice(0, 60)}".`,
    'UNSUPPORTED_STATEMENT',
    `apply_migration supports CREATE TABLE, ALTER TABLE (ADD COLUMN / RENAME COLUMN / ADD CONSTRAINT / ` +
    `ALTER COLUMN SET|DROP NOT NULL / SET|DROP DEFAULT), CREATE [UNIQUE] INDEX, CREATE [OR REPLACE] FUNCTION ` +
    `(LANGUAGE sql or plpgsql) and GRANT/REVOKE EXECUTE ON FUNCTION. ` +
    `For auth, storage, realtime, functions, RLS or anything else, call backend_chat and describe what you want.`,
    s,
  )
}

/**
 * Parse a migration into an ordered list of governed actions.
 *
 * Parsing is all-or-nothing on purpose: if statement 4 of 5 is unsupported, we
 * refuse the whole migration rather than apply the first three. A partially
 * applied migration is the worst outcome available here — the agent believes it
 * succeeded, the schema disagrees, and nothing points at the seam.
 *
 * One statement may expand into SEVERAL actions: a CREATE TABLE carrying CHECK
 * constraints and composite UNIQUEs becomes create_table + add_constraint… +
 * create_index…, because `create_table`'s contract is columns and nothing else.
 * Before this, those constraints were dropped on the floor and the migration
 * still reported success — the single worst defect on this surface (#1).
 */
export function parseMigration(sql: string): PlannedAction[] {
  const statements = splitStatements(sql)
  if (statements.length === 0) {
    throw new MigrationParseError('Empty migration.', 'EMPTY_MIGRATION')
  }
  return statements.flatMap(translateStatement)
}

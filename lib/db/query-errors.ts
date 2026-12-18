/**
 * Structured, self-correctable database errors.
 *
 * WHY THIS EXISTS
 * ---------------
 * On 2026-07-19 an agent tried to insert a row and got back:
 *
 *     Type mismatch — a value has the wrong type for its column.
 *
 * It then burned roughly a dozen attempts probing ISO strings, epoch millis,
 * epoch seconds, plain datetimes and date-only spellings, never learning WHICH
 * column was wrong or WHAT the column wanted — and finally "fixed" it by
 * casting the column to integer, corrupting the schema.
 *
 * PostgreSQL had already produced everything needed to recover on the first
 * try. The error layer threw it away. An error an agent cannot act on is not a
 * message, it is a dead end: it converts a one-turn correction into a blind
 * retry loop, which is the single largest driver of agent benchmark failure.
 *
 * THE CONTRACT
 * ------------
 * Every failure returns PostgREST's shape — `code`, `message`, `details`,
 * `hint` — extended with the fields an agent needs to self-correct without
 * guessing: `column`, `expected`, `received`, `example`.
 *
 * The shape is deliberately PostgREST-compatible: when the data plane moves to
 * PostgREST (Phase 3), its native errors already carry code/message/details/
 * hint, and the gateway enriches them with column/expected/example using the
 * same helpers here. This module survives that migration instead of being
 * thrown away.
 *
 * KEY INSIGHT
 * -----------
 * PostgreSQL frequently reports the offending TYPE and VALUE but not the column
 * (SQLSTATE 22007/22P02 say `invalid input syntax for type timestamp:
 * "not-a-date"`). The caller, however, knows exactly which columns it bound and
 * in what order. Correlating the two recovers the column name that PostgreSQL
 * omitted — which is why every entry point passes a QueryContext.
 */

/** What the caller bound, so an error can be traced back to a column. */
export interface QueryContext {
  table: string
  /** Column names in bind order. */
  columns: string[]
  /** Bound values in the same order as `columns`. */
  values: unknown[]
  /** column name → PostgreSQL data_type, from the live catalog. */
  types: Map<string, string>
  /** The write that failed: the columns it set (an insert's row, an update's patch) and their values. */
  write?: { op: 'insert' | 'update'; columns: string[]; values: unknown[] }
  /** The table's rules, read from its catalog after the error (lib/db/table-rules.ts). */
  rules?: TableRules
}

/**
 * A table's own rules, for a refused write PostgreSQL did not explain.
 *
 * Through Prisma, a duplicate (23505) or a missing value (23502) keeps only
 * PostgreSQL's DETAIL line ("Key (email)=(…) already exists."), never its
 * message, and PostgreSQL leaves the DETAIL out when row-level security applies
 * to the role, which it does on every workspace table: the error reads
 * "Message: `N/A`", and db_insert answered a duplicate email with error and
 * message "N/A" (Hack Hour rehearsal on production, 2026-12-10). A foreign key
 * keeps its message, which names the constraint but not the column.
 */
export interface TableRules {
  /** Unique indexes, the primary key's included, with the columns each keys on (none for an expression). */
  unique: Array<{ name: string; columns: string[]; predicate?: string | null }>
  /** The unique index whose values the write repeats, when the caller found another row holding them. */
  taken?: { name: string; columns: string[] }
  /** NOT NULL columns, and whether the database fills each one a write leaves out (a default, an identity or a generated column). */
  required: Array<{ column: string; filled: boolean }>
  /** Foreign keys, with the table and columns each refers to. */
  foreignKeys: Array<{ name: string; columns: string[]; refTable: string; refColumns: string[] }>
}

/** PostgREST-compatible superset. `code` is the SQLSTATE when one is available. */
export interface StructuredDbError {
  code: string
  message: string
  details?: string
  hint?: string
  column?: string
  expected?: string
  received?: string
  example?: string
  /** Real column list — supplied when the agent referenced one that isn't there. */
  available?: string[]
}

export class QueryError extends Error {
  readonly structured: StructuredDbError
  constructor(structured: StructuredDbError) {
    super(structured.message)
    this.name = 'QueryError'
    this.structured = structured
  }
}

/** A value of each type that PostgreSQL definitely accepts. */
const EXAMPLE_FOR_TYPE: Record<string, string> = {
  'timestamp with time zone': '2026-07-18T10:00:00Z',
  'timestamp without time zone': '2026-07-18T10:00:00Z',
  timestamptz: '2026-07-18T10:00:00Z',
  timestamp: '2026-07-18T10:00:00Z',
  date: '2026-07-18',
  'time without time zone': '10:00:00',
  'time with time zone': '10:00:00+00',
  time: '10:00:00',
  interval: '1 day',
  uuid: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
  numeric: '84.32',
  decimal: '84.32',
  'double precision': '84.32',
  real: '84.32',
  integer: '42',
  smallint: '42',
  bigint: '42',
  boolean: 'true',
  json: '{"key":"value"}',
  jsonb: '{"key":"value"}',
  text: 'some text',
  'character varying': 'some text',
}

export function exampleForType(dataType: string | undefined): string | undefined {
  if (!dataType) return undefined
  const key = dataType.toLowerCase().trim()
  return EXAMPLE_FOR_TYPE[key] ?? EXAMPLE_FOR_TYPE[key.replace(/\(.*$/, '')]
}

const SQLSTATE_HINT: Record<string, string> = {
  '23503': 'Insert the parent row first, then reference its id. get_table_schema shows the foreign-key targets.',
  '23505': 'Use a different value, or update the existing row instead of inserting a new one.',
  '23502': 'Supply a value for this column, or make it nullable.',
  '23514': 'Call get_table_schema to see the exact allowed values for this column.',
  '42703': 'Call get_table_schema for the real column list.',
  '42P01': 'Call read_backend_state { "section": "tables" } to see which tables exist in this project.',
}

// ── parsing helpers ───────────────────────────────────────────────────────────

/** Prisma wraps the driver error; pull out the SQLSTATE and the inner message. */
function parseRaw(raw: string): { code?: string; inner: string; detail?: string } {
  const code = /Code:\s*`?([0-9A-Z]{5})`?/.exec(raw)?.[1]
  const inner =
    /Message:\s*`?(?:ERROR:\s*)?([^`\n]+)`?/.exec(raw)?.[1] ??
    raw.split('\n').map((l) => l.trim()).filter(Boolean).slice(-1)[0] ??
    raw
  const detail = /DETAIL:\s*([^\n]+)/.exec(raw)?.[1]
  return { code, inner: inner.trim(), detail }
}

/**
 * Recover the offending column when PostgreSQL named a type and a value but not
 * the column. Matching the literal value is the strongest signal; falling back
 * to a unique type match handles the case where the value was truncated.
 */
function inferColumn(
  ctx: QueryContext | undefined,
  opts: { value?: string; type?: string },
): string | undefined {
  if (!ctx) return undefined

  if (opts.value !== undefined) {
    const hit = ctx.columns.find((c, i) => String(ctx.values[i]) === opts.value)
    if (hit) return hit
  }

  if (opts.type) {
    const wanted = opts.type.toLowerCase()
    const matches = ctx.columns.filter((c) => {
      const t = (ctx.types.get(c) ?? '').toLowerCase()
      return t === wanted || t.startsWith(wanted) || wanted.startsWith(t)
    })
    // Only trust a type match when it is unambiguous.
    if (matches.length === 1) return matches[0]
  }

  return undefined
}

/** "a", "a" and "b", "a", "b" and "c": each name quoted. */
function quotedList(names: string[]): string {
  const quoted = names.map((n) => `"${n}"`)
  return quoted.length <= 1 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`
}

/** The value the failed write set for a column, as text; undefined when it set none. */
function sentValue(ctx: QueryContext | undefined, column: string): string | undefined {
  const write = ctx?.write
  const at = write ? write.columns.indexOf(column) : -1
  if (!write || at < 0) return undefined
  const value = write.values[at]
  if (value === null || value === undefined) return undefined
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** NOT NULL columns the failed write left empty that the database does not fill. */
function requiredLeftEmpty(ctx: QueryContext | undefined): string[] {
  const write = ctx?.write
  if (!write || !ctx?.rules) return []
  return ctx.rules.required
    .filter(({ column, filled }) => {
      const at = write.columns.indexOf(column)
      if (at >= 0) return write.values[at] === null || write.values[at] === undefined
      return write.op === 'insert' && !filled
    })
    .map((r) => r.column)
}

// ── main entry point ──────────────────────────────────────────────────────────

/**
 * Turn a raw driver error into something an agent can act on in one turn.
 * Never throws; an unrecognised error still yields a usable message.
 */
export function explainDbError(err: unknown, ctx?: QueryContext): QueryError {
  const raw = err instanceof Error ? err.message : String(err)
  const { code, inner, detail } = parseRaw(raw)
  // Prisma's "N/A": PostgreSQL gave it no words to keep. Never an answer.
  const said = inner === 'N/A' ? '' : inner
  const table = ctx?.table
  const ofTable = table ? `"${table}"` : 'the table'

  const base = (over: Partial<StructuredDbError>): QueryError =>
    new QueryError({
      code: code ?? 'DB_ERROR',
      message: said || `PostgreSQL refused this without saying why${code ? ` (SQLSTATE ${code})` : ''}.`,
      ...(detail ? { details: detail } : {}),
      ...(code && SQLSTATE_HINT[code] ? { hint: SQLSTATE_HINT[code] } : {}),
      ...over,
    })

  switch (code) {
    // Bad literal for the column's type. PostgreSQL gives type + value, not column.
    case '22007':
    case '22P02': {
      // A value an enum does not list: `invalid input value for enum
      // "workspace_…".order_status: "lost"`. The value names the column.
      // Anchored: PostgreSQL's message starts so, and unanchored the lazy group
      // rescans the rest from every copy of the phrase a caller's value carries.
      const notListed = /^(?:ERROR:\s*)?invalid input value for enum (.+?):\s*"([^"]*)"/i.exec(inner)
      if (notListed) {
        const value = notListed[2]
        const column = inferColumn(ctx, { value })
        return base({
          column,
          received: JSON.stringify(value),
          message: column
            ? `Column "${column}" takes one of the values its enum lists; ${JSON.stringify(value)} is not one of them.`
            : `${JSON.stringify(value)} is not one of the values enum ${notListed[1]} lists.`,
        })
      }
      const m = /invalid input syntax for (?:type )?([a-z ]+):\s*"([^"]*)"/i.exec(inner)
      // Any other unreadable value (a malformed array literal, …): PostgreSQL's own words.
      if (!m) return base({})
      const pgType = m?.[1]?.trim()
      const value = m?.[2]
      const column = inferColumn(ctx, { value, type: pgType })
      const expected = (column && ctx?.types.get(column)) || pgType
      const example = exampleForType(expected)
      return base({
        column,
        expected,
        received: value !== undefined ? JSON.stringify(value) : undefined,
        example,
        message: column
          ? `Column "${column}" expected ${expected}, received ${JSON.stringify(value ?? '')}.`
          : `A value expected ${expected}, received ${JSON.stringify(value ?? '')}.`,
        hint: example
          ? `Send a value like ${JSON.stringify(example)}.`
          : undefined,
      })
    }

    // Column type vs bound expression type.
    case '42804': {
      const m = /column "([^"]+)" is of type ([a-z ]+) but expression is of type ([a-z ]+)/i.exec(inner)
      const column = m?.[1] ?? inferColumn(ctx, {})
      const expected = m?.[2]?.trim() ?? (column ? ctx?.types.get(column) : undefined)
      const example = exampleForType(expected)
      return base({
        column,
        expected,
        received: m?.[3]?.trim(),
        example,
        message: column
          ? `Column "${column}" expected ${expected}, received ${m?.[3]?.trim() ?? 'a different type'}.`
          : inner,
        hint: example ? `Send a value like ${JSON.stringify(example)}.` : undefined,
      })
    }

    case '23502': {
      // Named by PostgreSQL's message, or else the required columns the write
      // left empty (ctx.rules), since through Prisma under row-level security
      // the error carries neither.
      const named = /null value in column "([^"]+)"/i.exec(said)?.[1]
      const empty = named ? [named] : requiredLeftEmpty(ctx)
      const column = empty.length === 1 ? empty[0] : undefined
      const expected = column ? ctx?.types.get(column) : undefined
      return base({
        column,
        expected,
        example: exampleForType(expected),
        message: column
          ? `Column "${column}" is NOT NULL and expected a value, received null.`
          : empty.length > 1
            ? `Columns ${quotedList(empty)} are NOT NULL and expected values, received null.`
            : said || `A NOT NULL column of ${ofTable} was left empty.`,
      })
    }

    case '23505': {
      const m = /Key \(([^)]+)\)=\(([^)]*)\) already exists/i.exec(detail ?? inner)
      if (m) {
        const column = m[1]
        return base({
          column,
          received: JSON.stringify(m[2]),
          message: `Column "${column}" must be unique; the value ${JSON.stringify(m[2])} already exists.`,
        })
      }
      // The unique index another row was found to hold the write's values for
      // (ctx.rules.taken), or the one PostgreSQL's message names.
      const constraint = /unique constraint "([^"]+)"/i.exec(said)?.[1]
      const rule = ctx?.rules?.taken ?? (constraint ? ctx?.rules?.unique.find((u) => u.name === constraint) : undefined)
      if (rule && rule.columns.length > 0) {
        const values = rule.columns.map((c) => sentValue(ctx, c))
        const known = values.every((v) => v !== undefined)
        if (rule.columns.length === 1) {
          const column = rule.columns[0]
          return base({
            column,
            ...(known ? { received: JSON.stringify(values[0]) } : {}),
            details: `constraint ${rule.name}`,
            message: known
              ? `Column "${column}" must be unique; the value ${JSON.stringify(values[0])} already exists.`
              : `Column "${column}" must be unique, and another row already has this value.`,
          })
        }
        return base({
          details: `constraint ${rule.name}`,
          message: known
            ? `Columns ${quotedList(rule.columns)} must be unique together; another row already has ${values.map((v) => JSON.stringify(v)).join(', ')}.`
            : `Columns ${quotedList(rule.columns)} must be unique together, and another row already has these values.`,
        })
      }
      const indexes = ctx?.rules?.unique.filter((u) => u.columns.length > 0) ?? []
      return base({
        ...(constraint
          ? { details: `constraint ${constraint}` }
          : indexes.length > 0
            ? { details: `unique: ${indexes.map((u) => `${u.name} (${u.columns.join(', ')})`).join('; ')}` }
            : {}),
        message: said || `Another row already has one of these values, and ${ofTable} allows each only once.`,
      })
    }

    case '23503': {
      const m = /Key \(([^)]+)\)=\(([^)]*)\) is not present in table "([^"]+)"/i.exec(detail ?? inner)
      if (m) {
        const [, column, value, parent] = m
        return base({
          column,
          received: JSON.stringify(value),
          message: `Column "${column}" expected an existing "${parent}".id, received ${JSON.stringify(value)} which does not exist.`,
          hint: `Insert the "${parent}" row first, then use its id here.`,
        })
      }
      // A delete, or a change of a key, that rows in another table still refer to.
      const stillUsed = /update or delete on table "[^"]+" violates foreign key constraint "([^"]+)" on table "([^"]+)"/i.exec(said)
      if (stillUsed) {
        return base({
          details: `constraint ${stillUsed[1]}`,
          message: `Rows in "${stillUsed[2]}" still refer to this row.`,
          hint: `Delete those rows in "${stillUsed[2]}", or point them at another row, first.`,
        })
      }
      // PostgreSQL's message names the constraint; its catalog (ctx.rules)
      // names the column and the table it refers to.
      const constraint = /violates foreign key constraint "([^"]+)"/i.exec(said)?.[1]
      const fk = constraint ? ctx?.rules?.foreignKeys.find((f) => f.name === constraint) : undefined
      if (fk && fk.columns.length > 0) {
        const key = fk.refColumns.length === 1 ? fk.refColumns[0] : `(${fk.refColumns.join(', ')})`
        const hint = `Insert the "${fk.refTable}" row first, then use its ${key} here.`
        if (fk.columns.length === 1) {
          const column = fk.columns[0]
          const value = sentValue(ctx, column)
          return base({
            column,
            ...(value !== undefined ? { received: JSON.stringify(value) } : {}),
            details: `constraint ${fk.name}`,
            message: value !== undefined
              ? `Column "${column}" expected an existing "${fk.refTable}".${key}, received ${JSON.stringify(value)} which does not exist.`
              : `Column "${column}" must match an existing row in "${fk.refTable}".`,
            hint,
          })
        }
        return base({
          details: `constraint ${fk.name}`,
          message: `Columns ${quotedList(fk.columns)} must match an existing row in "${fk.refTable}".`,
          hint,
        })
      }
      return base({
        ...(constraint ? { details: `constraint ${constraint}` } : {}),
        message: said || 'Foreign key violation — a referenced row does not exist.',
      })
    }

    case '23514': {
      const constraint = /violates check constraint "([^"]+)"/i.exec(inner)?.[1]
      // Constraints are named chk_<table>_<column> by the executor.
      const column = constraint
        ? ctx?.columns.find((c) => constraint.endsWith(`_${c}`))
        : undefined
      return base({
        column,
        message: column
          ? `Column "${column}" expected one of its allowed values; the value given is not permitted.`
          : inner,
        details: constraint ? `constraint ${constraint}` : detail,
      })
    }

    case '42703': {
      const column = /column "([^"]+)"/i.exec(inner)?.[1]
      const available = ctx ? [...ctx.types.keys()] : undefined
      return base({
        column,
        available,
        message: column
          ? `Column "${column}" does not exist${table ? ` on "${table}"` : ''}.`
          : inner,
        hint: available?.length
          ? `Available columns: ${available.join(', ')}.`
          : SQLSTATE_HINT['42703'],
      })
    }

    case '42P01':
      return base({
        message: `Table ${table ? `"${table}" ` : ''}does not exist in this project.`,
      })

    default:
      return base({})
  }
}

/** Response body for an API route. Keeps `error` for backwards compatibility. */
export function dbErrorBody(err: unknown, fallbackCode: string) {
  const structured =
    err instanceof QueryError
      ? err.structured
      : { code: fallbackCode, message: err instanceof Error ? err.message : String(err) }

  return {
    ok: false as const,
    // Legacy field — existing clients read this.
    error: structured.message,
    code: structured.code || fallbackCode,
    ...structured,
  }
}

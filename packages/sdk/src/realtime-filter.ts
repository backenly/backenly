/**
 * supabase-js postgres_changes filters, applied to the rows Backenly realtime
 * sends.
 *
 * Supabase Realtime evaluates a binding's `filter` ('room_id=eq.5') on its
 * server. Backenly's stream filters only by table, so the Supabase-compatible
 * client applies the filter to each change's row before handing the change
 * over. The grammar is Supabase's
 * (https://supabase.com/docs/guides/realtime/postgres-changes-filters):
 * `column=operator.value`; `not.` before the operator negates it; commas join
 * conditions that must all hold; a value with a comma, a parenthesis, a double
 * quote or a backslash is double-quoted. A filter this cannot apply is
 * refused, never ignored: ignoring it handed the listener every row.
 *
 * Values compare as Postgres compares them where JSON allows: numbers as
 * numbers, booleans by their Postgres spellings, timestamps by the instant they
 * name, other text as text (by character code, not by the database's
 * collation). A NULL matches nothing but `is.null` and `isdistinct`. A row that
 * does not carry the column (a delete or a change too large to send carries
 * only its key to most clients) does not match; Supabase does not deliver such
 * a change either.
 */

export type RowFilter = (row: Record<string, unknown>) => boolean

/** The operators applied here; Supabase's others (match, imatch) are refused. */
export const FILTER_OPERATORS = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'in', 'is', 'like', 'ilike', 'isdistinct'] as const

/** Supabase Realtime accepts at most this many values in one in(). */
const MAX_IN_VALUES = 100

/** true, false, or null for unknown (a NULL in a comparison). */
type Truth = boolean | null
type ValueTest = (value: unknown) => Truth

/** The filter as a test of a row, or why it cannot be applied. */
export function parseRowFilter(filter: string): { matches: RowFilter } | { error: string } {
  const conditions = splitTopLevel(filter)
  if (!conditions) return { error: `"${filter}" has a quote or a parenthesis that is not closed` }
  const tests: Array<(row: Record<string, unknown>) => Truth> = []
  for (const raw of conditions) {
    const condition = raw.trim()
    const at = condition.indexOf('=')
    if (at <= 0) return { error: `"${condition}" is not column=operator.value` }
    const column = condition.slice(0, at).trim()
    let rest = condition.slice(at + 1)
    const negate = rest.startsWith('not.')
    if (negate) rest = rest.slice(4)
    const dot = rest.indexOf('.')
    if (dot <= 0) return { error: `"${condition}" is not column=operator.value` }
    const operator = rest.slice(0, dot).toLowerCase()
    const compiled = compile(operator, rest.slice(dot + 1))
    if ('error' in compiled) return { error: `${compiled.error} (in "${condition}")` }
    const test = compiled.test
    tests.push((row) => {
      if (!Object.prototype.hasOwnProperty.call(row, column)) return null
      const truth = test(row[column])
      return truth === null ? null : negate ? !truth : truth
    })
  }
  return { matches: (row) => tests.every((test) => test(row) === true) }
}

function compile(operator: string, raw: string): { test: ValueTest } | { error: string } {
  if (!(FILTER_OPERATORS as readonly string[]).includes(operator)) {
    return { error: `the operator "${operator}" is not one this client applies (${FILTER_OPERATORS.join(', ')})` }
  }
  if (operator === 'in') {
    if (!raw.startsWith('(') || !raw.endsWith(')')) return { error: 'in takes a list in parentheses, such as in.(1,2,3)' }
    const items = splitTopLevel(raw.slice(1, -1))
    if (!items) return { error: 'the in() list has a quote that is not closed' }
    if (items.length > MAX_IN_VALUES) return { error: `in() takes at most ${MAX_IN_VALUES} values` }
    const values = items.map((item) => unquote(item.trim()))
    return { test: (v) => (v === null ? null : values.some((literal) => equal(v, literal))) }
  }
  const literal = unquote(raw)
  switch (operator) {
    case 'is': {
      const want = literal.toLowerCase()
      if (want === 'null' || want === 'unknown') return { test: (v) => v === null }
      if (want === 'true') return { test: (v) => v === true }
      if (want === 'false') return { test: (v) => v === false }
      return { error: 'is takes null, true, false or unknown' }
    }
    case 'eq':
      return { test: (v) => (v === null ? null : equal(v, literal)) }
    case 'neq':
      return { test: (v) => (v === null ? null : !equal(v, literal)) }
    case 'isdistinct':
      return { test: (v) => (v === null ? true : !equal(v, literal)) }
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte':
      return {
        test: (v) => {
          if (v === null) return null
          const c = order(v, literal)
          if (c === null) return null
          return operator === 'lt' ? c < 0 : operator === 'lte' ? c <= 0 : operator === 'gt' ? c > 0 : c >= 0
        },
      }
    default: {
      // like / ilike: % is any run of characters, _ any one, a backslash makes the next literal.
      const pattern = likePattern(literal, operator === 'ilike')
      return {
        test: (v) => (v === null ? null : typeof v === 'string' || typeof v === 'number' ? pattern.test(String(v)) : null),
      }
    }
  }
}

/** Postgres's spellings of a boolean. */
function booleanOf(literal: string): boolean | null {
  const s = literal.trim().toLowerCase()
  if (['t', 'true', 'y', 'yes', 'on', '1'].includes(s)) return true
  if (['f', 'false', 'n', 'no', 'off', '0'].includes(s)) return false
  return null
}

function numberOf(literal: string): number | null {
  if (literal.trim() === '') return null
  const n = Number(literal)
  return Number.isFinite(n) ? n : null
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/i

/** The instant a timestamp names, reading one with no offset as UTC, or null. */
function instantOf(s: string): number | null {
  if (!TIMESTAMP.test(s)) return null
  let iso = s.replace(' ', 'T')
  if (!iso.includes('T')) iso += 'T00:00:00'
  if (!/(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(iso.slice(10))) iso += 'Z'
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

function equal(value: unknown, literal: string): boolean {
  if (typeof value === 'number') {
    const n = numberOf(literal)
    return n === null ? String(value) === literal : value === n
  }
  if (typeof value === 'boolean') return booleanOf(literal) === value
  if (typeof value === 'string') {
    if (value === literal) return true
    const a = instantOf(value)
    const b = instantOf(literal)
    return a !== null && b !== null && a === b
  }
  return JSON.stringify(value) === literal
}

/** Negative, zero or positive as value is below, at or above literal; null when they do not compare. */
function order(value: unknown, literal: string): number | null {
  if (typeof value === 'number') {
    const n = numberOf(literal)
    return n === null ? null : value - n
  }
  if (typeof value === 'boolean') {
    const b = booleanOf(literal)
    return b === null ? null : Number(value) - Number(b)
  }
  if (typeof value === 'string') {
    const a = instantOf(value)
    const b = instantOf(literal)
    if (a !== null && b !== null) return a - b
    return value < literal ? -1 : value > literal ? 1 : 0
  }
  return null
}

function likePattern(pattern: string, caseInsensitive: boolean): RegExp {
  let source = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\' && i + 1 < pattern.length) source += escapeRegExp(pattern[++i])
    else if (ch === '%') source += '.*'
    else if (ch === '_') source += '.'
    else source += escapeRegExp(ch)
  }
  return new RegExp(`^${source}$`, caseInsensitive ? 'is' : 's')
}

function escapeRegExp(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}

/** A value with its PostgREST double quotes and backslash escapes removed. */
function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(.)/g, '$1')
  }
  return value
}

/** Split on commas outside double quotes and parentheses; null when a quote or parenthesis is left open. */
function splitTopLevel(s: string): string[] | null {
  const parts: string[] = []
  let depth = 0
  let quoted = false
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quoted) {
      if (ch === '\\') i++
      else if (ch === '"') quoted = false
    } else if (ch === '"') quoted = true
    else if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) {
      parts.push(s.slice(start, i))
      start = i + 1
    }
    if (depth < 0) return null
  }
  if (quoted || depth !== 0) return null
  parts.push(s.slice(start))
  return parts
}

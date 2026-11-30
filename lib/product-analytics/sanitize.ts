/**
 * The checks every analytics property passes on its way out of the browser.
 *
 * lib/product-analytics/events.ts declares a kind for each property; this file
 * is what holds a value to its kind. It is deliberately strict: when a value
 * does not fit, the property is dropped rather than coerced, because an
 * analytics gap is cheap and a leaked value is not.
 *
 * Pure and dependency-free, so it can be tested without a browser.
 */

import type { AnalyticsValue, PropertySpec } from './events'

/** The longest text that leaves the browser, after redaction. */
export const MAX_TEXT = 160
const MAX_ROUTE = 200

/** Before EMAIL, so a connection string's user:password@host goes whole. */
const URL_LIKE = /\b(?:https?|wss?|postgres(?:ql)?|mongodb(?:\+srv)?|redis):\/\/\S+/gi
const EMAIL = /[^\s@'"<>(),;:]+@[^\s@'"<>(),;:]+\.[a-z]{2,}/gi
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g
/**
 * Quoted values: what an error message most often interpolates (a table, a
 * column, a value). A single quote only opens a value after a non-letter, so
 * the apostrophes in "can't connect, don't retry" are left alone.
 */
const SINGLE_QUOTED = /(^|[^A-Za-z0-9])'[^'\n]{1,200}'(?![A-Za-z0-9])/g
const OTHER_QUOTED = /"[^"\n]{1,200}"|`[^`\n]{1,200}`|“[^”\n]{1,200}”|‘[^’\n]{1,200}’/g
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
/** Long runs that mix letters and digits: ids, keys, tokens, hashes. */
const TOKEN = /\b(?=[A-Za-z0-9_\-.]*\d)(?=[A-Za-z0-9_\-.]*[A-Za-z])[A-Za-z0-9_\-.]{16,}\b/g
const LONG_NUMBER = /\d{4,}/g
/** A lone word after a colon is usually the value being reported: "Invalid table name: orders." (the full stop stays). */
const AFTER_COLON = /:\s+[^\s:,;[\]]*[^\s:,;[\].](?=\s*(?:[,;.)]|$))/g
/** How much of a message is looked at, before anything else: keeps every pattern below cheap on a huge error. */
const MAX_INPUT = 2000
/** PostgreSQL's detail form, Key (column)=(value): the value is a row's contents. */
const KEY_VALUE = /=\([^)]{0,200}\)/g

/**
 * Text with what could identify a person or a customer's data taken out: email
 * addresses, URLs, IP addresses, anything quoted, ids and tokens, and numbers of
 * four digits or more. What is left is the shape of the message ("Table
 * [value] already exists"), which is what tells us where people get stuck.
 */
export function redact(input: string): string {
  return input
    .slice(0, MAX_INPUT)
    .replace(URL_LIKE, '[url]')
    .replace(KEY_VALUE, '=([value])')
    .replace(EMAIL, '[email]')
    .replace(SINGLE_QUOTED, '$1[value]')
    .replace(OTHER_QUOTED, '[value]')
    .replace(IPV4, '[ip]')
    .replace(UUID, '[id]')
    .replace(TOKEN, '[id]')
    .replace(LONG_NUMBER, '[n]')
    .replace(AFTER_COLON, ': [value]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT)
}

const ID = /^[A-Za-z0-9_-]{6,64}$/
const SLUG = /^[a-z0-9][a-z0-9_-]{0,47}$/
const CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
/**
 * A route is a path of code-defined segments and [param] placeholders; nothing
 * else gets through. Each segment is separated by a required slash, so the
 * pattern is linear (an optional separator inside a repeat backtracks
 * exponentially on a long non-match).
 */
const ROUTE = /^\/(?:[A-Za-z0-9._~\-[\]]+(?:\/[A-Za-z0-9._~\-[\]]+)*)?\/?$/

/** The value to send for one property, or undefined to drop it. */
export function checkValue(spec: PropertySpec, value: unknown): AnalyticsValue | undefined {
  if (value === null) return spec.optional ? null : undefined
  switch (spec.kind) {
    case 'enum':
      return typeof value === 'string' && spec.values.includes(value) ? value : undefined
    case 'id':
      return typeof value === 'string' && ID.test(value) ? value : undefined
    case 'slug': {
      if (typeof value !== 'string') return undefined
      const lowered = value.toLowerCase()
      return SLUG.test(lowered) ? lowered : undefined
    }
    case 'code':
      return typeof value === 'string' && CODE.test(value) ? value : undefined
    case 'route':
      return typeof value === 'string' && value.length <= MAX_ROUTE && ROUTE.test(value) ? value : undefined
    case 'text': {
      if (typeof value !== 'string') return undefined
      const cleaned = redact(value)
      return cleaned ? cleaned : undefined
    }
    case 'count':
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
    case 'flag':
      return typeof value === 'boolean' ? value : undefined
    case 'date':
      return typeof value === 'string' && DATE.test(value) ? value : undefined
  }
}

/**
 * The properties to send: only those the plan declares, each one checked. A
 * required property that fails its check makes the whole event unsendable
 * (null), since an event without its defining property would mislead.
 */
export function checkProperties(
  specs: Record<string, PropertySpec>,
  properties: Record<string, unknown>,
): Record<string, AnalyticsValue> | null {
  const out: Record<string, AnalyticsValue> = {}
  for (const [key, spec] of Object.entries(specs)) {
    const raw = properties[key]
    if (raw === undefined) {
      if (!spec.optional) return null
      continue
    }
    const checked = checkValue(spec, raw)
    if (checked === undefined) {
      if (!spec.optional) return null
      continue
    }
    out[key] = checked
  }
  return out
}

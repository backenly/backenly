/**
 * WHEN THE ROWS ALREADY IN A TABLE REFUSE A RULE
 * ==============================================
 * A foreign key, a UNIQUE or a CHECK added to a table that has rows is checked
 * against them, and PostgreSQL refuses it when some of them break it:
 *
 *   23503  a key's value matches no row of the table it references
 *   23505  two rows share a value the rule makes unique
 *   23514  a row breaks the CHECK
 *
 * That is the data's answer, not a fault of the server: nothing was changed,
 * and whoever asked for the rule decides what happens to those rows. An
 * approval answers 409 with it rather than 500 (app/api/projects/[id]/health/approve).
 *
 * Prisma wraps PostgreSQL's sentence as "Invalid `prisma.$executeRawUnsafe()`
 * invocation: Raw query failed. Code: `23503`. Message: `…`", and that wrapper
 * reached an approval card verbatim (production QA, 2026-11-16). PostgreSQL's
 * own words name the table and the rule, so they are what a message keeps.
 */

/** The SQLSTATEs of a rule refused by rows already in the table. */
const REFUSED_BY_ROWS = new Set(['23503', '23505', '23514'])

/**
 * Failure codes an executor gives a rule that rows already in the table broke.
 * `EXISTING_ROWS_VIOLATE` and `DUPLICATE_ROWS` were already the executor's
 * words for a CHECK and a unique index; a foreign key and a validation use
 * them too.
 */
export const EXISTING_ROWS_CODES: ReadonlySet<string> = new Set(['EXISTING_ROWS_VIOLATE', 'DUPLICATE_ROWS'])

type ErrorLike = { code?: unknown; message?: unknown; meta?: { code?: unknown; message?: unknown } }

/** PostgreSQL's SQLSTATE for an error from Prisma or node-postgres, when it has one. */
export function sqlStateOf(err: unknown): string | null {
  const e = (err ?? {}) as ErrorLike
  if (typeof e.meta?.code === 'string' && /^[0-9A-Z]{5}$/.test(e.meta.code)) return e.meta.code
  if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) return e.code
  const text = typeof e.message === 'string' ? e.message : ''
  return /Code:\s*`?([0-9A-Z]{5})`?/.exec(text)?.[1] ?? null
}

/** PostgreSQL's own sentence, without the wrapper Prisma puts around it. */
export function postgresWords(err: unknown): string {
  const e = (err ?? {}) as ErrorLike
  if (typeof e.meta?.message === 'string' && e.meta.message.trim()) return e.meta.message.trim()
  const text = typeof e.message === 'string' ? e.message : String(err)
  const inner = /Message:\s*`([\s\S]*?)`\s*$/.exec(text.trim())?.[1]
  return (inner ?? text).replace(/^ERROR:\s*/i, '').trim()
}

const PRISMA_INVOCATION = /\s*Invalid\s+`?prisma\.\$?\w+\(\)`?\s+invocation:\s*/i

/**
 * A message with Prisma's wrapper around PostgreSQL's words taken out, for
 * text that already carries it: an executor's "Failed to create index: …"
 * built from the error's message. "Failed to create index: \nInvalid
 * `prisma.$executeRawUnsafe()` invocation:\n\n\nRaw query failed. Code:
 * `23505`. Message: `Duplicate keys exist.`" reads "Failed to create index:
 * Duplicate keys exist. (SQLSTATE 23505)". Prisma says "N/A" where PostgreSQL
 * gave it no words to keep; only the SQLSTATE is said then. Text without the
 * wrapper is returned as it is.
 */
export function withoutPrismaWrapper(text: string): string {
  const at = text.search(PRISMA_INVOCATION)
  if (at < 0) return text
  const before = text.slice(0, at).trimEnd()
  const rest = text.slice(at).replace(PRISMA_INVOCATION, '')
  const raw = /Raw query failed\.\s*Code:\s*`([0-9A-Z]{5})`\.\s*Message:\s*`([\s\S]*)`\s*$/.exec(rest)
  const connector = /PostgresError \{ code: "([0-9A-Z]{5})", message: "((?:[^"\\]|\\.)*)"/.exec(rest)
  let words: string
  if (raw) {
    const said = raw[2].replace(/^ERROR:\s*/i, '').trim()
    words = said && said !== 'N/A' ? `${said} (SQLSTATE ${raw[1]})` : `SQLSTATE ${raw[1]}`
  } else if (connector) {
    words = `${connector[2].replace(/\\(.)/g, '$1').trim()} (SQLSTATE ${connector[1]})`
  } else {
    words = rest.replace(/\s+/g, ' ').trim()
  }
  return before ? `${before} ${words}` : words
}

/** Whether rows already in the table refused the rule this error is about. */
export function refusedByExistingRows(err: unknown): boolean {
  const state = sqlStateOf(err)
  return state !== null && REFUSED_BY_ROWS.has(state)
}

/**
 * Whether a PATCH or DELETE sent to /api/v2 names the rows it changes.
 *
 * PostgREST runs `PATCH /{table}` or `DELETE /{table}` with no filter as an
 * UPDATE or DELETE of every row; it has no refusal of its own. Supabase answers
 * it with pg-safeupdate, loaded for every PostgREST request
 * (supabase/postgres migrations: `ALTER ROLE authenticator SET
 * session_preload_libraries = 'safeupdate'`), which raises SQLSTATE 21000
 * "UPDATE requires a WHERE clause" / "DELETE requires a WHERE clause" when the
 * statement has no WHERE at all (safeupdate.c). PostgREST answers that error
 * with 400 (v14.15 Error.hs). The extension is not something every host can
 * load, so the runtime gives the same answer itself, before anything is sent
 * (server/routes/v2.ts). Production audit 2026-12-05, D1: an unfiltered DELETE
 * with a server key deleted every row of a table.
 *
 * A request names its rows when it carries a filter on the table itself,
 * read the way PostgREST reads its query string (v14.15
 * src/PostgREST/ApiRequest/QueryParams.hs):
 *
 *   - `select`, `columns` and `on_conflict` are not filters;
 *   - a key whose last word is `order`, `limit`, `offset`, `and` or `or` is not
 *     a column filter; of those, `and`, `or`, `not.and` and `not.or` are the
 *     table's own logic trees, which are filters;
 *   - any other key is a filter, on the table itself when it has no embed path
 *     (no `.` outside double quotes), on an embedded table otherwise, which
 *     narrows nothing the statement changes.
 *
 * `limit` alone is not a filter: PostgREST 13.0.0 dropped limited updates and
 * deletes (#3013), so on the version Backenly runs it does not bound a PATCH or
 * DELETE at all. Any filter counts, including one every row matches
 * (`id=not.is.null`): writing it is the explicit choice, as with pg-safeupdate,
 * which accepts any WHERE clause.
 */

const NOT_FILTERS = new Set(['select', 'columns', 'on_conflict'])
const CONTROL_WORDS = new Set(['order', 'limit', 'offset'])
const ROOT_LOGIC_TREES = new Set(['and', 'or', 'not.and', 'not.or'])

/** The words of a query key, split on dots outside double quotes, as PostgREST's tree path is. */
function keyWords(key: string): string[] {
  const words: string[] = []
  let current = ''
  let quoted = false
  for (const ch of key) {
    if (ch === '"') quoted = !quoted
    if (ch === '.' && !quoted) {
      words.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  words.push(current)
  return words
}

/** True when the raw query string carries a filter on the table itself. */
export function namesRootRows(rawQuery: string): boolean {
  for (const [key, value] of new URLSearchParams(rawQuery)) {
    // A parameter with no value is not a filter PostgREST could run.
    if (value === '') continue
    if (NOT_FILTERS.has(key)) continue
    const words = keyWords(key)
    const last = words[words.length - 1]
    if (CONTROL_WORDS.has(last)) continue
    if (last === 'and' || last === 'or') {
      if (ROOT_LOGIC_TREES.has(key)) return true
      continue
    }
    if (words.length === 1) return true
  }
  return false
}

/** PostgREST's answer, in its shape, to an UPDATE or DELETE that names no rows. */
export function unfilteredWriteRefusal(method: 'PATCH' | 'DELETE'): {
  code: string
  message: string
  details: null
  hint: string
} {
  const statement = method === 'PATCH' ? 'UPDATE' : 'DELETE'
  const verb = method === 'PATCH' ? 'change' : 'delete'
  return {
    code: '21000',
    message: `${statement} requires a WHERE clause`,
    details: null,
    hint:
      `Add a filter that names the rows to ${verb}, such as ?id=eq.<id>. ` +
      `To ${verb} every row on purpose, add a filter every row matches, such as ?id=not.is.null.`,
  }
}

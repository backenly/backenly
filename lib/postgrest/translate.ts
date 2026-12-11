/**
 * PHASE 3 — wire-contract translation between Backenly's public REST API and
 * PostgREST's grammar.
 *
 * PostgREST is the new EXECUTION engine. It is not the new public contract.
 * Those are different things, and conflating them is how a migration silently
 * breaks every client that already exists.
 *
 * The two grammars disagree on essentially everything a caller touches:
 *
 *   filter    ?status=paid                 →  ?status=eq.paid
 *   sort      ?sort=created_at&order=desc  →  ?order=created_at.desc
 *   list body {data,pagination:{…}}        →  bare array + Content-Range header
 *   soft del  implicit deleted_at IS NULL  →  no such concept
 *
 * That last row is the dangerous one. Backenly's executor appends
 * `deleted_at IS NULL` to every list query, so "deleted" rows stay hidden.
 * PostgREST knows nothing about that convention, so a transparent proxy would
 * begin serving soft-deleted records to every caller — a disclosure of data the
 * user believes is gone, produced by a change that looks like plumbing. The
 * predicate is therefore re-added HERE, on every read, and can only be lifted
 * by the same explicit `include_deleted=true` the old executor honoured.
 *
 * Everything in this module is a pure function so the contract can be tested
 * without a database, a network, or a running PostgREST.
 */

/** Query params the old executor treated as controls rather than column filters. */
export const RESERVED_QUERY_PARAMS = new Set([
  'limit', 'offset', 'sort', 'order', 'cursor', 'include_deleted', 'page', 'include', 'select',
])

const IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/

export interface TranslateReadOptions {
  /** Column filters + controls exactly as the caller sent them. */
  query: Record<string, string | string[] | undefined>
  /** True when the target table actually has a deleted_at column. */
  hasSoftDelete: boolean
  /** Single-record fetch by primary key, e.g. GET /db/posts/{id}. */
  recordId?: string
  /** Primary key column name; defaults to id. */
  primaryKey?: string
  /**
   * Ask for one row past the page, so whether more rows follow is known
   * without counting them (toListEnvelope's `extraRow`).
   */
  extraRow?: boolean
  /**
   * The table has an `id` column: a list with no sort is read in id order,
   * which is the order a cursor continues.
   */
  defaultOrder?: boolean
}

export interface TranslatedQuery {
  /** Query string for PostgREST, WITHOUT a leading `?`. */
  search: string
  /** Whether the caller asked for a bounded page (drives Content-Range use). */
  limit: number
  offset: number
  /**
   * The list continues after a cursor: the page's place is the cursor, not an
   * offset, so how many rows come before it is not known.
   */
  cursor: boolean
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 1000

function firstValue(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined
  return Array.isArray(v) ? v[0] : v
}

/**
 * Whether a filter value is written in PostgREST's grammar: an operator, a dot,
 * and an operand of the shape that operator takes. The shape matters: `is.gd`
 * (a domain) and `in.house` are values, `is.null` and `in.(1,2)` are not.
 */
function looksLikeV2Filter(value: string): boolean {
  const v = value.startsWith('not.') ? value.slice(4) : value
  const dot = v.indexOf('.')
  if (dot < 1) return false
  const op = v.slice(0, dot)
  const rest = v.slice(dot + 1)
  switch (op) {
    case 'eq': case 'neq': case 'gt': case 'gte': case 'lt': case 'lte':
    case 'like': case 'ilike': case 'match': case 'imatch':
    case 'fts': case 'plfts': case 'phfts': case 'wfts':
      return rest.length > 0
    case 'is':
      return /^(null|not_null|true|false|unknown)$/.test(rest)
    case 'in':
      return /^\(.*\)$/.test(rest)
    case 'cs': case 'cd': case 'ov':
      return /^[{[(].*[}\])]$/.test(rest)
    case 'sl': case 'sr': case 'nxr': case 'nxl': case 'adj':
      return /^[[(].*[\])]$/.test(rest)
    default:
      return false
  }
}

/**
 * Bracket operator names other APIs use, as PostgREST spells them. A name not
 * listed here still gets a refusal; it just cannot be turned into a request.
 */
const BRACKET_OPERATORS: Record<string, string> = {
  eq: 'eq', ne: 'neq', neq: 'neq', gt: 'gt', gte: 'gte', lt: 'lt', lte: 'lte',
  like: 'like', ilike: 'ilike',
}

/**
 * A parameter Express's query parser read as an object: `price[gte]=1` arrives
 * as `{ price: { gte: '1' } }`, `price[range][gte]=1` one level deeper. Returns
 * the brackets and the value as the caller wrote them, or null for a plain
 * value or a repeated one (an array of strings).
 */
function bracketParam(key: string, raw: unknown): { text: string; path: string[]; value: string } | null {
  let node: unknown = Array.isArray(raw) ? raw[0] : raw
  if (node === null || typeof node !== 'object') return null
  const path: string[] = []
  while (node !== null && typeof node === 'object') {
    const first = Array.isArray(node) ? [String(path.length), node[0]] : Object.entries(node)[0]
    if (!first) break
    path.push(String(first[0]))
    node = first[1]
  }
  const value = typeof node === 'string' ? node : ''
  return { text: `${key}${path.map(p => `[${p}]`).join('')}=${value}`, path, value }
}

/**
 * Why a /db read written in /api/v2's grammar is refused, with the /api/v2
 * request that does what was asked, or null when the read is /db's own.
 *
 * /db filters by equality and nothing else (translateReadQuery). Read as data,
 * `?status=eq.paid` matched the literal "eq.paid" and answered 200 with no
 * rows; a v2 order or an embedding select was dropped without a word
 * (production QA, 2026-11-09). A wrong answer that looks right is worse than a
 * refusal, so these are refused.
 */
export function v2GrammarIn(
  query: Record<string, string | string[] | undefined>,
  target: { projectId: string; table: string },
): string | null {
  const v2 = (q: string) => `/api/v2/${target.projectId}/${target.table}?${q}`
  // Bracket parameters first, on every key: each check below reads a string,
  // and an object made them throw, which answered 500 to a caller's mistake
  // (production audit 2026-12-05, D10).
  for (const [key, raw] of Object.entries(query)) {
    const bracket = bracketParam(key, raw)
    if (!bracket) continue
    if (RESERVED_QUERY_PARAMS.has(key) || key === 'count') {
      return `"${bracket.text}" is not /db syntax: ${key} takes one value (?${key}=${bracket.value || '…'}).`
    }
    const op = bracket.path.length === 1 ? BRACKET_OPERATORS[bracket.path[0].toLowerCase()] : undefined
    return (
      `"${bracket.text}" is not /db syntax. On /db a filter is an equality (?${key}=${bracket.value || '…'}); ` +
      (op
        ? `for operators, use ${v2(`${key}=${op}.${bracket.value}`)}.`
        : `for operators, use /api/v2/${target.projectId}/${target.table} with PostgREST's grammar, such as ?${key}=gte.${bracket.value || '…'}.`)
    )
  }
  for (const [key, raw] of Object.entries(query)) {
    const value = firstValue(raw)
    if (value === undefined) continue
    if (key === 'or' || key === 'and' || key === 'not.or' || key === 'not.and') {
      return `"${key}" combines filters on /api/v2 only; /db filters by equality. Use ${v2(`${key}=${value}`)}.`
    }
    if (!RESERVED_QUERY_PARAMS.has(key) && IDENT.test(key) && looksLikeV2Filter(value)) {
      const bare = value.slice(value.indexOf('.', value.startsWith('not.') ? 4 : 0) + 1)
      return (
        `"${key}=${value}" is /api/v2's filter syntax. On /db a filter is an equality (?${key}=${bare}); ` +
        `for operators, use ${v2(`${key}=${value}`)}.`
      )
    }
  }
  const order = firstValue(query.order)
  if (order !== undefined && !/^(asc|desc)$/i.test(order)) {
    return (
      'On /db, sort names the column and order is asc or desc (?sort=created_at&order=desc). ' +
      `"order=${order}" is /api/v2's syntax: ${v2(`order=${order}`)}.`
    )
  }
  const select = firstValue(query.select)
  if (select !== undefined) {
    const cols = select.split(',').map(c => c.trim()).filter(Boolean)
    if (cols.some(c => c !== '*' && !IDENT.test(c))) {
      return `On /db, select lists columns (?select=id,title). To embed related rows or rename columns, use ${v2(`select=${select}`)}.`
    }
  }
  return null
}

/** Backenly REST query params → PostgREST query string. */
export function translateReadQuery(opts: TranslateReadOptions): TranslatedQuery {
  const { query, hasSoftDelete, recordId } = opts
  const pk = opts.primaryKey && IDENT.test(opts.primaryKey) ? opts.primaryKey : 'id'
  const parts: string[] = []

  // Column filters. Unknown-shaped keys are DROPPED rather than passed through:
  // the old executor applied the same allowlist, and forwarding a key it would
  // have ignored could turn a previously-ignored param into a live predicate.
  for (const [key, rawValue] of Object.entries(query)) {
    if (RESERVED_QUERY_PARAMS.has(key)) continue
    if (!IDENT.test(key)) continue
    const value = firstValue(rawValue)
    // A bracket parameter is refused before this runs (v2GrammarIn); an object
    // is never a value to compare with.
    if (typeof value !== 'string') continue
    // `count=exact` asks for a total (wantsExactCount); any other value of a
    // column named `count` is still a filter.
    if (key === 'count' && value === 'exact') continue
    // The value goes out as written, percent-encoded and nothing more.
    // PostgREST takes everything after `eq.` as the operand, quote marks
    // included (v14.15 QueryParams.hs: pSingleVal = many anyChar); quoting is
    // an escape only inside in.(…) and or=(…). Wrapped in quotes, a value with
    // a dot, comma, slash or space was compared with its quote marks and
    // matched nothing: every email address and URL (production audit
    // 2026-12-05). Percent-encoding keeps it one query value, so it cannot add
    // a filter or an operator.
    parts.push(`${encodeURIComponent(key)}=eq.${encodeURIComponent(value)}`)
  }

  if (recordId !== undefined) {
    parts.push(`${pk}=eq.${encodeURIComponent(recordId)}`)
  }

  // Soft-delete predicate — re-added because PostgREST has no notion of it.
  // Only an explicit include_deleted=true lifts it, matching the old behaviour.
  const includeDeleted = firstValue(query.include_deleted) === 'true'
  if (hasSoftDelete && !includeDeleted) {
    parts.push('deleted_at=is.null')
  }

  // Projection.
  const select = firstValue(query.select)
  if (typeof select === 'string' && select) {
    const cols = select.split(',').map(c => c.trim()).filter(c => IDENT.test(c))
    if (cols.length > 0) parts.push(`select=${encodeURIComponent(cols.join(','))}`)
  }

  // Ordering: two params collapse into one. A list with no sort is read in id
  // order when the table has an id column, as /database/query reads it:
  // without an ORDER BY, PostgreSQL returns rows in the order they lie, which
  // the next page need not agree with, and a cursor could not continue it.
  const sort = firstValue(query.sort)
  const sortColumn = typeof sort === 'string' && IDENT.test(sort) ? sort : undefined
  const dir = String(firstValue(query.order) ?? '').toLowerCase() === 'desc' ? 'desc' : 'asc'
  // The cursor is the last row's id, which a page gives as nextCursor
  // (toListEnvelope): the next page is the rows past it in id order. It cannot
  // continue a list sorted by another column (dbPagingRefusal says so first).
  // Production audit 2026-12-05, D7: it was read as a control and never
  // applied, so the same first page came back and a paging loop never ended.
  const rawCursor = firstValue(query.cursor)
  const cursor =
    recordId === undefined && typeof rawCursor === 'string' && rawCursor !== '' && (!sortColumn || sortColumn === pk)
      ? rawCursor
      : undefined
  if (sortColumn) {
    parts.push(`order=${encodeURIComponent(`${sortColumn}.${dir}`)}`)
  } else if (recordId === undefined && (opts.defaultOrder || cursor !== undefined)) {
    parts.push(`order=${encodeURIComponent(`${pk}.${dir}`)}`)
  }
  if (cursor !== undefined) {
    parts.push(`${pk}=${dir === 'desc' ? 'lt' : 'gt'}.${encodeURIComponent(cursor)}`)
  }

  // Pagination. Clamped: an unbounded limit lets one request pull an entire
  // table into memory, which the old executor also refused to do. `page`
  // counts from 1 and goes ahead of `offset`; a cursor goes ahead of both.
  const rawLimit = Number.parseInt(firstValue(query.limit) ?? '', 10)
  const rawOffset = Number.parseInt(firstValue(query.offset) ?? '', 10)
  const rawPage = firstValue(query.page)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_LIMIT) : DEFAULT_LIMIT
  const page = typeof rawPage === 'string' && /^[1-9]\d*$/.test(rawPage) ? Number(rawPage) : undefined
  const offset =
    cursor !== undefined ? 0
    : page !== undefined ? (page - 1) * limit
    : Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0

  if (recordId === undefined) {
    parts.push(`limit=${opts.extraRow ? limit + 1 : limit}`)
    if (offset > 0) parts.push(`offset=${offset}`)
  }

  return { search: parts.join('&'), limit, offset, cursor: cursor !== undefined }
}

/**
 * Why a /db list's paging cannot be done as asked, or null.
 *
 * `page` counts from 1. A cursor is the last row's id, so it continues only a
 * list in id order: sorted by another column, the rows past the cursor's id are
 * not the rows after it, and an answer that looks right but skips and repeats
 * rows is worse than a refusal.
 */
export function dbPagingRefusal(query: Record<string, unknown>): string | null {
  const page = firstValue(query.page as string | string[] | undefined)
  if (page !== undefined && !(typeof page === 'string' && /^[1-9]\d*$/.test(page))) {
    return 'page counts from 1: ?page=2&limit=20 is the second page of 20 rows.'
  }
  const cursor = firstValue(query.cursor as string | string[] | undefined)
  const sort = firstValue(query.sort as string | string[] | undefined)
  if (typeof cursor === 'string' && cursor !== '' && typeof sort === 'string' && IDENT.test(sort) && sort !== 'id') {
    return (
      `cursor continues a list in id order, and this one is sorted by "${sort}". Page a sorted list with offset ` +
      `(?sort=${sort}&limit=…&offset=…), or leave sort out to page by cursor.`
    )
  }
  return null
}

/**
 * Did the caller ask for an exact total? `?count=exact`, or `Prefer:
 * count=exact` as on /api/v2 and in PostgREST itself.
 *
 * Counting is opt-in, as on PostgREST and Supabase: an exact count runs the
 * filtered query a second time, so on a large table every list cost about
 * twice its own work (production QA 2026-11-09: ~200 ms on /db against ~90 ms
 * on /api/v2 for one filter over 600k rows).
 */
export function wantsExactCount(
  query: Record<string, string | string[] | undefined>,
  prefer: string | string[] | undefined,
): boolean {
  if (firstValue(query.count) === 'exact') return true
  const header = Array.isArray(prefer) ? prefer.join(',') : prefer ?? ''
  return header.split(',').some((p) => p.trim().toLowerCase() === 'count=exact')
}

/**
 * PostgREST reports totals in `Content-Range: 0-24/573` (requested via
 * `Prefer: count=exact`). `*` means "not counted".
 */
export function parseContentRange(header: string | null | undefined): number | null {
  if (!header) return null
  const total = header.split('/')[1]
  if (!total || total === '*') return null
  const n = Number.parseInt(total, 10)
  return Number.isFinite(n) ? n : null
}

export interface ListEnvelope {
  data: unknown[]
  pagination: {
    /**
     * Rows matching the filter. Exact when the caller asked for a count
     * (wantsExactCount), or when the page shows where the rows end; null
     * otherwise, rather than a guess.
     */
    total: number | null
    limit: number
    offset: number
    hasMore: boolean
    /**
     * Last row's id when more pages remain, else null.
     *
     * Present because the legacy executor emits it and a client reading
     * `pagination.nextCursor` would otherwise see `undefined` instead of `null`
     * the moment its project was cut over. Caught by the parity verifier against
     * a live cutover — every unit test passed while this was missing, because
     * the tests asserted the fields I remembered rather than the fields the old
     * engine actually returns.
     */
    nextCursor: string | number | null
  }
}

/**
 * Bare PostgREST array → the `{data, pagination}` envelope clients already parse.
 *
 * When the total is unknown, hasMore is inferred from a full page rather than
 * reported as false: claiming "no more rows" on missing information would stop
 * paginating clients early and silently truncate their results.
 */
export function toListEnvelope(
  fetched: unknown[],
  contentRange: string | null | undefined,
  limit: number,
  offset: number,
  /**
   * `extraRow`: `fetched` asked for one row past the page (translateReadQuery's
   * `extraRow`). `cursor`: the page continues after a cursor, so the rows
   * before it are not known and neither is a total.
   */
  { extraRow = false, cursor = false }: { extraRow?: boolean; cursor?: boolean } = {},
): ListEnvelope {
  const rows = extraRow ? fetched.slice(0, limit) : fetched
  const counted = cursor ? null : parseContentRange(contentRange)
  // A count is the authority when there is one. Otherwise the extra row says
  // whether more follow; without it a full page is assumed to have more, since
  // claiming the end without knowing would stop a paginating client early.
  const hasMore =
    counted !== null
      ? offset + rows.length < counted
      : extraRow
        ? fetched.length > limit
        : rows.length >= limit
  // Uncounted, the total is still known on the page where the rows end, unless
  // the offset is past the end (no rows here, nothing to place the end by), or
  // the page follows a cursor (the rows before it were never counted).
  const total = cursor ? null : counted ?? (!hasMore && (rows.length > 0 || offset === 0) ? offset + rows.length : null)

  // Mirrors the legacy executor: the last row's id when more pages remain,
  // otherwise null. Reading it off the row rather than computing it keeps the
  // two engines agreeing even when the id is not sequential.
  const last = rows.length > 0 ? (rows[rows.length - 1] as Record<string, unknown>) : undefined
  const lastId = last && (typeof last.id === 'string' || typeof last.id === 'number') ? last.id : null
  const nextCursor = hasMore ? lastId : null

  return {
    data: rows,
    pagination: { total, limit, offset, hasMore, nextCursor },
  }
}

export interface StructuredApiError {
  error: string
  code: string
  details?: string
  hint?: string
}

/**
 * 42P10 on an upsert: no unique index covers exactly the conflict columns.
 *
 * On a table with soft delete the usual cause is Backenly's own: a UNIQUE index
 * create_index makes there is scoped to live rows (WHERE deleted_at IS NULL),
 * and Postgres cannot match `ON CONFLICT (cols)`, which is all on_conflict can
 * say, to a partial index. One declared in SQL is created as written, over
 * every row, so the statement itself is an answer. The caller was told only
 * "Request could not be completed". Postgres's text for this error describes
 * the request, never a row or another tenant.
 */
const UPSERT_TARGET_MESSAGE =
  'No unique index covers exactly the on_conflict columns, so the upsert has nothing to match against.'
const UPSERT_TARGET_HINT =
  'On a table with soft delete, a UNIQUE index Backenly adds for you counts live rows only (WHERE deleted_at IS NULL), ' +
  'and an upsert cannot target that. Create one over every row: CREATE UNIQUE INDEX … ON <table> (<columns>) in SQL, ' +
  'sent to apply_migration, which creates it as written.'

/**
 * PGRST002 once the gateway's own retries are spent. Says the request did not
 * run, because for a write that is what the caller needs to know before
 * sending it again.
 */
const SCHEMA_CACHE_REFUSAL_MESSAGE =
  'The data plane is reloading its schema cache and did not run this request. Retry in a second.'

/**
 * The API's code for a database error in PG_STATUS. A value of the wrong type,
 * format or length, or for a column the table does not have, is about the
 * request's values, as /database/insert says (lib/api/v1/data-errors.ts); only
 * a constraint the row broke is DB_CONSTRAINT_ERROR. Every one used to be,
 * so "abc" for an integer read as a broken constraint (production QA,
 * 2026-11-09).
 */
function apiCodeFor(pgCode: string): string {
  if (pgCode === '42P01') return 'TABLE_NOT_FOUND'
  if (pgCode.startsWith('22') || pgCode === '42703') return 'VALIDATION_ERROR'
  return 'DB_CONSTRAINT_ERROR'
}

/** PostgREST error SQLSTATE → HTTP status, matching the old executor's mapping. */
const PG_STATUS: Record<string, number> = {
  '23502': 400, // not null violation
  '23503': 409, // foreign key violation
  '23505': 409, // unique violation
  '23514': 400, // check violation
  '22001': 400, // string too long
  '22007': 400, // invalid datetime format
  '22P02': 400, // invalid text representation
  '42703': 400, // undefined column
  '42P01': 404, // undefined table
  // 42501 (insufficient privilege) is deliberately ABSENT. Entries in this map
  // keep PostgREST's own wording, which for a privilege error reads
  // "permission denied for table users" — naming a table the caller was not
  // supposed to learn exists. It is handled below as a plain FORBIDDEN instead.
}

/**
 * A refusal of a caller with no signed-in user (PostgreSQL 42501, which
 * PostgREST answers 401 for the anonymous role and 403 for a signed-in one).
 * The table may well allow the same request from a signed-in user.
 */
export const ANONYMOUS_REFUSAL =
  "The table's row-level security or grants do not allow this without a signed-in user. " +
  "Send the user's session token in X-User-Token."

/** What v1 says with an unknown column: how to send the request that works. */
export const UNKNOWN_COLUMN_HINT =
  'Send only columns the table has, written exactly as they were created. If the column was added a moment ago, send the request again.'

/**
 * The column and table a PGRST204 message names: "Could not find the 'email'
 * column of 'admins' in the schema cache". The table comes without a schema,
 * should one ever be written before it. Null when the message is not that.
 */
function unknownColumnIn(message: string): { column: string; table: string | null } | null {
  const m = /^Could not find the '(.+?)' column of '(?:[^'.]*\.)?([^']*)' in the schema cache$/.exec(message)
  if (!m) return null
  return { column: m[1].slice(0, 100), table: m[2] ? m[2].slice(0, 100) : null }
}

function sanitizedName(name: string | null | undefined): string | null {
  const trimmed = typeof name === 'string' ? name.trim().slice(0, 100) : ''
  return trimmed || null
}

/**
 * PostgREST's error body → Backenly's `{error, code}` shape.
 *
 * PostgREST echoes the failing SQL construct in `message`/`details`, which can
 * carry column names, constraint definitions and row values. That is fine for a
 * trusted operator and wrong for a public API, so only recognised
 * constraint-class errors keep their text; anything else is reduced to a
 * generic message and the real detail is left to the server log.
 */
export function toApiError(
  status: number,
  body: unknown,
  /** The table the request named, when the caller of this knows it. */
  table?: string | null,
): { status: number; body: StructuredApiError } {
  const b = (body ?? {}) as Record<string, unknown>
  const pgCode = typeof b.code === 'string' ? b.code : undefined
  const message = typeof b.message === 'string' ? b.message : ''

  // PGRST204: a column the write names is not one the table has. PostgREST
  // checks a write's columns before it runs anything, so this is PostgreSQL's
  // 42703 said by PostgREST, and it is answered as 42703 is: 400
  // VALIDATION_ERROR, naming the column, in the words /database/insert uses for
  // the same mistake (lib/db/query-errors.ts). It fell through to "Request
  // could not be completed" while /api/v2 named the column for the same insert
  // (production QA, 2026-11-30). The column is the caller's own, from the body
  // it sent, and the table is the one its path named.
  if (pgCode === 'PGRST204') {
    const named = unknownColumnIn(message)
    const onTable = sanitizedName(table) ?? named?.table ?? null
    return {
      status: 400,
      body: {
        error: named
          ? `Column "${named.column}" does not exist${onTable ? ` on "${onTable}"` : ''}.`
          : `A column this request names does not exist${onTable ? ` on "${onTable}"` : ''}.`,
        code: 'VALIDATION_ERROR',
        hint: UNKNOWN_COLUMN_HINT,
      },
    }
  }

  // Checked before the constraint map so a privilege error can never take the
  // message-echoing path. The code says what the status says: a 401 is
  // UNAUTHORIZED (an anonymous insert refused 401 used to carry FORBIDDEN,
  // production QA re-test 2026-11-16, N15), a 403 FORBIDDEN.
  if (pgCode === '42501' || status === 401 || status === 403) {
    if (status === 401) {
      return {
        status: 401,
        body: { error: pgCode === '42501' ? ANONYMOUS_REFUSAL : 'Not authorized to perform this operation', code: 'UNAUTHORIZED' },
      }
    }
    return {
      status: 403,
      body: { error: 'Not authorized to perform this operation', code: 'FORBIDDEN' },
    }
  }

  // ── PGRST106: the schema is not in PostgREST's exposed list ─────────────────
  //
  // Two separate things were wrong with how this used to be answered, and both
  // were reported from a real build.
  //
  // 1. STATUS. It fell through to the generic branch, where PostgREST's own 406
  //    was passed straight through and labelled `BAD_REQUEST`. Nothing about the
  //    request was bad: the same call succeeds the instant the server registers
  //    the schema. Reporting a server-side provisioning gap as a 4xx sends every
  //    reader — human and agent — to debug the caller, which is exactly what
  //    happened. It also tells retry logic and uptime monitors not to care.
  //    503 + Retry-After is what this is: temporarily unavailable, server's
  //    fault, worth retrying.
  //
  // 2. DISCLOSURE. PostgREST's message for this error is
  //      "Invalid schema: workspace_<id>. Only the following schemas are
  //       exposed: workspace_<other>, workspace_<other>, ..."
  //    — i.e. it enumerates the identifiers of every other tenant on the
  //    instance. That body was echoed to whoever asked. Any holder of any valid
  //    key could list the platform's projects by requesting a table before their
  //    own schema was registered. `message` is therefore never read here; the
  //    branch keys off the code alone and writes its own text.
  //
  // The runtime repairs this before it is ever reached (see the self-heal in
  // server/routes/postgrest-handler.ts). This is what the caller sees if the
  // repair itself failed.
  if (pgCode === 'PGRST106') {
    return {
      status: 503,
      body: {
        error: 'This project\'s data plane is still being provisioned. Retry shortly.',
        code: 'DATA_PLANE_PROVISIONING',
        hint: 'The server is registering this project with the data plane. This is not a problem with your request or your key.',
      },
    }
  }

  // PGRST002 — PostgREST's schema cache is empty because a reload failed. Not
  // the caller's fault, and usually brief: PostgREST tries the reload again 1 s
  // later, backing off to every 32 s while it keeps failing (v14.15,
  // AppState.hs retryingSchemaCacheLoad). The request never ran, since
  // PostgREST refuses it before reading the body, so the gateway has already
  // sent it again for about 2 s (lib/postgrest/schema-cache-retry.ts); this is
  // the answer once that budget is spent, with Retry-After: 1.
  if (pgCode === 'PGRST002') {
    return {
      status: 503,
      body: {
        error: SCHEMA_CACHE_REFUSAL_MESSAGE,
        code: 'DATA_PLANE_UNAVAILABLE',
      },
    }
  }

  if (pgCode === '42P10') {
    return {
      status: 400,
      body: { error: UPSERT_TARGET_MESSAGE, code: 'UPSERT_TARGET_NOT_UNIQUE', hint: UPSERT_TARGET_HINT },
    }
  }

  if (pgCode && PG_STATUS[pgCode]) {
    return {
      status: PG_STATUS[pgCode],
      body: {
        error: message || 'Request could not be completed',
        code: apiCodeFor(pgCode),
        details: typeof b.details === 'string' ? b.details : undefined,
        hint: typeof b.hint === 'string' ? b.hint : undefined,
      },
    }
  }

  if (status === 404) {
    return { status: 404, body: { error: 'Resource not found', code: 'NOT_FOUND' } }
  }

  // 406 from PostgREST is content negotiation, and this gateway sets every
  // negotiation header itself — the caller cannot cause one. Passing it through
  // as a 4xx blamed the client for a server-side condition, and `BAD_REQUEST`
  // alongside a 406 was internally contradictory besides: the status says the
  // representation was unacceptable, the code says the request was malformed.
  if (status === 406) {
    return {
      status: 503,
      body: {
        error: 'The data plane could not serve this request.',
        code: 'DATA_PLANE_UNAVAILABLE',
      },
    }
  }

  return {
    status: status >= 400 && status < 500 ? status : 500,
    body: {
      error: status >= 500 ? 'Internal server error' : 'Request could not be completed',
      code: status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST',
    },
  }
}

/**
 * Sanitise a PostgREST error body for the /api/v2 passthrough.
 *
 * v2's contract is that PostgREST's own response comes back untouched — that is
 * the whole reason it exists, and for SUCCESS bodies it stays true. Error bodies
 * are different, because PostgREST writes them for an operator with full access
 * to the instance, not for one tenant among many:
 *
 *   PGRST106 enumerates every exposed schema, which on a shared instance is a
 *   list of every other customer's project id. That body reached a real user
 *   holding an unrelated key, and it named four other tenants.
 *
 * So the SHAPE is preserved — `{code, message, details, hint}`, so PostgREST
 * clients keep parsing it — while the content of anything that can describe the
 * instance rather than the request is replaced. Constraint-class errors (23xxx,
 * 22xxx, 42703) keep their real text: those describe the caller's own data and
 * are the ones worth reading.
 */
/**
 * Errors that describe the request the caller made, which the caller has to
 * read to fix it: PostgREST's own request errors (PGRST1xx; the schema list,
 * PGRST106, is answered before this), a column the table does not have on a
 * write (PGRST204, the v2 form of 42703), and the project's own RAISE
 * EXCEPTION (P0001). Replaced by "Request could not be completed", a
 * 20,000-row batch whose refusal was only in the runtime's log reached its
 * caller as nothing (production QA, 2026-11-09).
 */
function describesTheRequest(pgCode: string): boolean {
  return /^PGRST1\d\d$/.test(pgCode) || pgCode === 'PGRST204' || pgCode === 'P0001'
}

/**
 * PGRST205: the table is not in the data plane's schema cache, which is how
 * PostgREST says there is no such table.
 *
 * It fell through to "Request could not be completed" (production QA,
 * 2026-11-27), so a caller with a typo in a table's name was told nothing.
 * PostgREST's own words are not passed on: the message names the schema, and
 * the hint names another table of the project ("Perhaps you meant the table
 * …"), which a caller holding only the publishable key has not been shown.
 * The table's name is the caller's own, from the request's path.
 */
export const MISSING_TABLE_HINT =
  'Check the name: it is written exactly as the table was created. If the table was created a moment ago, send the request again.'

/** The table PostgREST's own PGRST205 message names, without its schema; null when it names none. */
function tableInMessage(message: unknown): string | null {
  const m = typeof message === 'string' ? /^Could not find the table '(?:[^'.]*\.)?([^']+)' in the schema cache$/.exec(message) : null
  return m ? m[1] : null
}

export function missingTableMessage(table: string | null | undefined): string {
  const name = typeof table === 'string' ? table.trim().slice(0, 100) : ''
  return name ? `Could not find the table "${name}" in this project.` : 'Could not find the table this request names in this project.'
}

export function stripUpstreamError(
  status: number,
  body: unknown,
  /** The table the request named, when the caller of this knows it. */
  table?: string | null,
): { status: number; body: Record<string, unknown> } {
  const b = (body ?? {}) as Record<string, unknown>
  const pgCode = typeof b.code === 'string' ? b.code : undefined

  if (pgCode === 'PGRST205') {
    return {
      status: 404,
      body: {
        code: 'PGRST205',
        message: missingTableMessage(table ?? tableInMessage(b.message)),
        details: null,
        hint: MISSING_TABLE_HINT,
      },
    }
  }

  if (pgCode === 'PGRST106' || pgCode === 'PGRST002') {
    return {
      status: 503,
      body: {
        code: pgCode === 'PGRST106' ? 'DATA_PLANE_PROVISIONING' : 'DATA_PLANE_UNAVAILABLE',
        message:
          pgCode === 'PGRST106'
            ? 'This project\'s data plane is still being provisioned. Retry shortly.'
            : SCHEMA_CACHE_REFUSAL_MESSAGE,
      },
    }
  }

  // PostgREST's shape and Postgres's own words, with a hint that says how to
  // get an index an upsert can use.
  if (pgCode === '42P10') {
    return {
      status: 400,
      body: {
        code: pgCode,
        message: typeof b.message === 'string' && b.message ? b.message : UPSERT_TARGET_MESSAGE,
        hint: UPSERT_TARGET_HINT,
      },
    }
  }

  // Caller-facing constraint errors: real text, because it is about their row.
  const SAFE_PREFIXES = ['23', '22', '42703', '42P01', 'PGRST100', 'PGRST116', 'PGRST118', 'PGRST200']
  if (pgCode && (SAFE_PREFIXES.some(p => pgCode.startsWith(p)) || describesTheRequest(pgCode))) {
    return {
      status,
      body: {
        code: pgCode,
        message: b.message,
        ...(b.details !== undefined ? { details: b.details } : {}),
        ...(b.hint !== undefined ? { hint: b.hint } : {}),
      },
    }
  }

  // PostgREST's own code and statuses: 42501, answered 401 for a caller with
  // no signed-in user and 403 for a signed-in one, which is what a PostgREST
  // client (postgrest-js, supabase-js) checks. The message stays Backenly's:
  // PostgreSQL's names a table, possibly not the one the caller asked for.
  if (pgCode === '42501') {
    return {
      status: status === 401 ? 401 : 403,
      body: {
        code: '42501',
        message: 'Not authorized to perform this operation',
        details: null,
        hint: status === 401 ? ANONYMOUS_REFUSAL : null,
      },
    }
  }
  if (status === 401 || status === 403) {
    return {
      status,
      body: { code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', message: 'Not authorized to perform this operation' },
    }
  }

  return {
    status: status >= 400 && status < 500 ? status : 500,
    body: {
      code: status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_FAILED',
      message: status >= 500 ? 'Internal server error' : 'Request could not be completed',
    },
  }
}

/** Envelope for a single-record response, matching the old executor's wording. */
export function toRecordEnvelope(
  row: unknown,
  kind: 'created' | 'updated' | 'fetched',
): { data: unknown; message?: string } {
  if (kind === 'created') return { data: row, message: 'Record created successfully' }
  if (kind === 'updated') return { data: row, message: 'Record updated successfully' }
  return { data: row }
}

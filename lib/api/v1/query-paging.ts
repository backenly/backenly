/**
 * How /database/query pages, the same on both servers and both verbs: the
 * Next route's GET and POST (app/api/v1/[projectId]/database/query/route.ts)
 * and the runtime's POST (server/routes/database.ts).
 *
 * The copies had drifted (production audit 2026-12-05, D2 and D7). Next read
 * 20 rows by default and refused a limit above 100 while the runtime read 100
 * and took up to 1,000; the SDK's list() said it returned every record and
 * returned Next's 20. GET answered a `nextCursor` and then read `?cursor=` as a
 * column, so sending it back answered 400. POST took `cursor` and ignored it,
 * returning the first page again; the runtime ignored `page` and `cursor`.
 *
 * One contract now:
 *
 *   limit    100 by default, at most 1,000 (/db's maximum, and what a
 *            Function's ctx.db.query takes).
 *   page     1-based, as /db and /auth/admin/users count pages: page 2 is the
 *            rows after the first `limit`. It takes precedence over offset.
 *   cursor   the nextCursor of the page before, which is that page's last row's
 *            value of the cursor column: `id` unless cursorColumn names another
 *            column whose values are unique and never empty. Rows then come in
 *            that column's order (desc when asked), after the cursor. The same
 *            meaning /db gives nextCursor (lib/postgrest/translate.ts).
 *
 * nextCursor is answered whenever more rows follow and the page was read in
 * the cursor column's order. Its value is rendered by PostgreSQL itself, so a
 * timestamp keeps its microseconds and is read back exactly.
 */

import { workspaceRawClient } from '@/lib/data-plane/regional'
import type { TypedParams } from './typed-params'

export { QUERY_DEFAULT_LIMIT, QUERY_MAX_LIMIT } from './schemas'

/** The column a cursor names when the request names none. */
export const DEFAULT_CURSOR_COLUMN = 'id'

/** The alias each row's cursor value is selected under, and removed from the row before it is answered. */
const CURSOR_ALIAS = '__backenly_cursor'

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/i

export type Direction = 'ASC' | 'DESC'

export interface PagingRequest {
  projectId: string
  schemaName: string
  tableName: string
  /** The table's columns and their types (columnTypes). */
  types: Map<string, string>
  /** The query's bound parameters so far; a cursor condition is bound after them. */
  bound: TypedParams
  limit: number
  /** Rows to skip, from offset, or from page when one was sent. */
  offset: number
  /** True when page, or an offset above 0, was sent. */
  positioned: boolean
  /** 1-based page, when one was sent. */
  page?: number
  cursor?: string | null
  cursorColumn?: string | null
  /** The order the request asked for, in order, identifiers already checked. */
  orderBy: Array<[string, Direction]>
}

export interface PagingPlan {
  /** A condition to AND into the page's WHERE (cursor mode only). */
  cursorCondition: string | null
  /** How many of bound.values the count query uses: it leaves the cursor out, so total counts every match. */
  countValues: number
  orderByClause: string
  offset: number
  /** Rows to read: one more than the limit, to know whether more follow. */
  fetch: number
  /** Appended to the select list when each row's cursor value is needed, else null. */
  cursorSelect: string | null
  /** The 1-based page to report, in offset mode. */
  page: number | undefined
}

export type PagingAnswer = { plan: PagingPlan; refusal?: undefined } | { plan?: undefined; refusal: string }

const KEY_TTL_MS = 30_000
const uniqueKeys = new Map<string, { unique: boolean; at: number }>()

/** Whether a column is a primary key or has a unique index of its own, and is never empty. Reused for 30 seconds. */
async function isUniqueKey(projectId: string, schemaName: string, tableName: string, column: string): Promise<boolean> {
  const key = `${projectId}\u0000${tableName}\u0000${column}`
  const hit = uniqueKeys.get(key)
  if (hit && Date.now() - hit.at < KEY_TTL_MS) return hit.unique
  const db = await workspaceRawClient(projectId)
  const rows = await db.$queryRawUnsafe<Array<{ unique: boolean }>>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
       WHERE i.indrelid = to_regclass($1)
         AND i.indisunique AND i.indnkeyatts = 1 AND i.indpred IS NULL AND i.indexprs IS NULL
         AND a.attname = $2 AND a.attnotnull
     ) AS unique`,
    `"${schemaName}"."${tableName}"`,
    column,
  )
  const unique = rows[0]?.unique === true
  if (uniqueKeys.size > 10_000) uniqueKeys.clear()
  uniqueKeys.set(key, { unique, at: Date.now() })
  return unique
}

/** Forget the unique-column answers: for tests that change a table's indexes and read it back at once. */
export function clearPagingCache(): void {
  uniqueKeys.clear()
}

const orderSql = (orderBy: Array<[string, Direction]>) =>
  orderBy.length > 0 ? `ORDER BY ${orderBy.map(([c, d]) => `"${c}" ${d}`).join(', ')}` : ''

/** The plan for one page, or why the request cannot be paged as it asks (a 400). */
export async function planPage(req: PagingRequest): Promise<PagingAnswer> {
  const column = req.cursorColumn || DEFAULT_CURSOR_COLUMN
  const cursorSent = typeof req.cursor === 'string' && req.cursor !== ''

  if (cursorSent || req.cursorColumn) {
    if (!IDENTIFIER.test(column) || !req.types.has(column)) {
      return { refusal: `Column "${column.slice(0, 63)}" does not exist on "${req.tableName}".` }
    }
  }

  if (!cursorSent) {
    // Offset paging, in the order asked for. When that order is the cursor
    // column's alone and it is a unique key, the page says where the next one
    // starts, so the next request can carry a cursor instead of an offset.
    const ordersByKey = req.orderBy.length === 1 && req.orderBy[0][0] === column && req.types.has(column)
    const keyed = ordersByKey && (await isUniqueKey(req.projectId, req.schemaName, req.tableName, column))
    return {
      plan: {
        cursorCondition: null,
        countValues: req.bound.values.length,
        orderByClause: orderSql(req.orderBy),
        offset: req.offset,
        fetch: req.limit + 1,
        cursorSelect: keyed ? `"${column}"::text AS "${CURSOR_ALIAS}"` : null,
        page: Math.floor(req.offset / req.limit) + 1,
      },
    }
  }

  if (req.positioned) {
    return { refusal: 'Send a cursor, or a page or offset, not both.' }
  }
  const other = req.orderBy.find(([c]) => c !== column)
  if (other) {
    return {
      refusal: `With a cursor, rows are ordered by "${column}", the cursor column; ` +
        `drop the order on "${other[0]}", or page with page or offset instead.`,
    }
  }
  if (!(await isUniqueKey(req.projectId, req.schemaName, req.tableName, column))) {
    return {
      refusal: `Cursor paging needs a column whose values are unique and never empty, such as id; "${column}" is not one.`,
    }
  }

  const direction: Direction = req.orderBy[0]?.[1] ?? 'ASC'
  const countValues = req.bound.values.length
  const after = req.bound.bind(column, req.cursor)
  return {
    plan: {
      cursorCondition: `"${column}" ${direction === 'DESC' ? '<' : '>'} ${after}`,
      countValues,
      orderByClause: `ORDER BY "${column}" ${direction}`,
      offset: 0,
      fetch: req.limit + 1,
      cursorSelect: `"${column}"::text AS "${CURSOR_ALIAS}"`,
      page: undefined,
    },
  }
}

/**
 * The page to answer from the rows read (up to plan.fetch): at most `limit`
 * rows, whether more follow, and where the next page starts. Each row's cursor
 * value is removed before it is answered.
 */
export function finishPage<R extends Record<string, any>>(
  rows: R[],
  plan: PagingPlan,
  limit: number,
): { rows: R[]; hasMore: boolean; nextCursor: string | null } {
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const last = page[page.length - 1]
  const nextCursor = hasMore && plan.cursorSelect && last && last[CURSOR_ALIAS] != null ? String(last[CURSOR_ALIAS]) : null
  if (plan.cursorSelect) for (const row of page) delete row[CURSOR_ALIAS]
  return { rows: page, hasMore, nextCursor }
}

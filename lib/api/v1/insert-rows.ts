/**
 * Inserting one row or several through /database/insert, the same way on both
 * servers (app/api/v1/[projectId]/database/insert/route.ts and
 * server/routes/database.ts).
 *
 * The Next route refused an array ("data must be a object, not a array"),
 * although the SDK's query-builder insert() sends one and its types allow it.
 * The runtime took an array but inserted each row in a transaction of its own,
 * so a batch that failed part-way left the rows before the failure written
 * (production audit 2026-12-05, D3). Every row now goes in one transaction:
 * all of them, or none, as PostgREST and Supabase insert a list.
 */

import type { QueryContext } from '@/lib/db/query-errors'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { rlsSessionParams, rlsSessionSql, type EndUserSqlClaims } from '@/lib/services/rls-session'
import { typedParams } from './typed-params'

/** The most rows one insert may carry; larger loads go in batches. */
export const MAX_INSERT_ROWS = 1000
/** The most keys one object in a request may carry: PostgreSQL's limit on a table's columns. */
export const MAX_OBJECT_KEYS = 1600
/** PostgreSQL's limit on the parameters one statement may bind. */
const MAX_BIND_PARAMETERS = 65535

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/i

/** True when the object has more than `max` keys, counted without building a list of them. */
function keysOver(value: object, max: number): boolean {
  let n = 0
  for (const _key in value) if (++n > max) return true
  return false
}

/**
 * Why a body is too large to validate, or null. Checked before zod sees it:
 * zod 3 walks every element of an array and every key of a record before it
 * reports any limit, so a body of very many small rows or keys costs memory out
 * of all proportion to its size (GHSA-mrhx-c7xc-m3w5 describes the same in
 * zod 4).
 */
export function oversizedRequest(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const { data, where, orderBy, include } = body as Record<string, unknown>
  if (Array.isArray(data) && data.length > MAX_INSERT_ROWS) {
    return `An insert can carry at most ${MAX_INSERT_ROWS} rows; send larger loads in batches.`
  }
  for (const value of [...(Array.isArray(data) ? data : [data]), where, orderBy, include]) {
    if (value && typeof value === 'object' && !Array.isArray(value) && keysOver(value, MAX_OBJECT_KEYS)) {
      return `An object in the request can carry at most ${MAX_OBJECT_KEYS} keys.`
    }
  }
  return null
}

export interface InsertPlan {
  statements: Array<{ sql: string; values: unknown[] }>
  /** What every statement bound, so a refusal can name its column (lib/api/v1/data-errors.ts). */
  context: QueryContext
}

/**
 * The INSERT statements for `rows`, each value cast to its column's type
 * (lib/api/v1/typed-params.ts). A row sets the columns it names; a column only
 * other rows name takes its default, as it would with the row inserted alone.
 * A row that names no column is left out, as before. The rows are split into
 * several statements only to stay under PostgreSQL's bind-parameter limit, and
 * executeInsertPlan runs them in one transaction.
 */
export function insertPlan(
  schemaName: string,
  tableName: string,
  rows: Array<Record<string, unknown>>,
  types: Map<string, string>,
): InsertPlan {
  const named = rows
    .map((row) => ({ row, columns: Object.keys(row).filter((c) => IDENTIFIER.test(c)) }))
    .filter((entry) => entry.columns.length > 0)
  const columnSet = new Set<string>()
  for (const entry of named) for (const column of entry.columns) columnSet.add(column)
  const columns = [...columnSet]

  const context: QueryContext = { table: tableName, columns: [], values: [], types }
  const statements: InsertPlan['statements'] = []
  if (named.length === 0) return { statements, context }

  const perStatement = Math.max(1, Math.floor(MAX_BIND_PARAMETERS / columns.length))
  const columnList = columns.map((c) => `"${c}"`).join(', ')
  for (let start = 0; start < named.length; start += perStatement) {
    const bound = typedParams(types)
    const tuples = named.slice(start, start + perStatement).map(({ row }) =>
      `(${columns.map((c) => (Object.prototype.hasOwnProperty.call(row, c) ? bound.bind(c, row[c]) : 'DEFAULT')).join(', ')})`,
    )
    statements.push({
      sql: `INSERT INTO "${schemaName}"."${tableName}" (${columnList}) VALUES ${tuples.join(', ')} RETURNING *`,
      values: bound.values,
    })
    const bindings = bound.context(tableName)
    context.columns.push(...bindings.columns)
    context.values.push(...bindings.values)
  }
  return { statements, context }
}

export interface InsertCaller {
  userId: string
  isServiceRole: boolean
  userRole: string
  endUser?: EndUserSqlClaims | null
}

/**
 * Runs a plan's statements in one transaction as the caller, with the same
 * row-level security session executeWithUserContext sets
 * (lib/services/workspace-rls.ts). Returns the inserted rows, in order.
 */
export async function executeInsertPlan(projectId: string, caller: InsertCaller, plan: InsertPlan): Promise<any[]> {
  if (plan.statements.length === 0) return []
  const db = await workspaceRawClient(projectId)
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      rlsSessionSql(),
      ...rlsSessionParams({
        userId: caller.userId,
        isServiceRole: caller.isServiceRole,
        userRole: caller.userRole,
        ...(caller.endUser ?? {}),
      }),
    )
    const inserted: any[] = []
    for (const { sql, values } of plan.statements) inserted.push(...(await tx.$queryRawUnsafe<any[]>(sql, ...values)))
    return inserted
  })
}

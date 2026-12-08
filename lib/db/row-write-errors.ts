/**
 * What the Database page's row insert, save and delete answer when PostgreSQL
 * refuses the write: the reason in the console's words, with the status the
 * v1 data plane gives the same refusal (lib/api/v1/data-errors.ts): 400 for a
 * value the table cannot take, 409 for a duplicate or a reference to a row
 * that does not exist or is still referred to. Anything else is null: a fault
 * on this side, answered 500 as before.
 *
 * The routes (app/api/database/rows) answered every refusal 500 "Failed to
 * insert row" with Prisma's text, and the page showed "Failed to insert row".
 *
 * Why the column is read off the table: Prisma's raw-query error keeps
 * PostgreSQL's SQLSTATE and its DETAIL line, not its message (P2010 "Raw query
 * failed. Code: `23502`. Message: `Failing row contains (…)`"), and PostgreSQL
 * leaves the DETAIL out when row-level security applies to the role, which is
 * every Backenly table: production answered "Message: `N/A`". So for a missing
 * required value or a duplicate, the column is not in the error at all. It is
 * the NOT NULL column with no default that the write left empty, or the one
 * unique column among the values sent.
 */

import type { ColumnInfo } from '@/lib/db/hybrid'
import { explainDbError, type QueryContext } from '@/lib/db/query-errors'

export interface RowWrite {
  op: 'insert' | 'update' | 'delete'
  table: string
  /** The values sent (insert and update). */
  data?: Record<string, unknown>
  /** The table's columns (PostgresService.getTableStructure); empty when they could not be read. */
  columns: ColumnInfo[]
  /** For a reference refused on insert or save: the table the constraint refers to, when it could be read. */
  referencedTable?: string
}

export interface RowWriteRefusal {
  status: 400 | 409
  code: 'VALIDATION_ERROR' | 'CONFLICT'
  message: string
  column?: string
}

/** SQLSTATEs that refuse what was sent, with the v1 data plane's statuses. */
const STATUS: Record<string, 400 | 409> = {
  '22P02': 400, // a value its column's type cannot read
  '22007': 400, // a malformed date or time
  '22008': 400, // a date or time out of range
  '22003': 400, // a number out of the column's range
  '22001': 400, // text longer than the column allows
  '42804': 400, // a value of another type than the column's
  '42703': 400, // no such column
  '23502': 400, // a required column left empty
  '23514': 400, // a value the column's check does not allow
  '23505': 409, // a duplicate of a unique value
  '23503': 409, // a reference to a row that does not exist, or a row still referred to
}

const q = (name: string) => `"${name}"`

/** "a", "a" and "b", "a", "b" and "c". */
function namesInWords(names: string[]): string {
  const quoted = names.map(q)
  return quoted.length <= 1 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`
}

/** NOT NULL columns with no default that the write left empty (an id the database makes is not one). */
function requiredLeftEmpty(write: RowWrite): string[] {
  const data = write.data ?? {}
  return write.columns
    .filter((c) => !c.nullable && !c.default && !c.primary)
    .filter((c) => (write.op === 'insert' ? !(c.name in data) || data[c.name] === null : c.name in data && data[c.name] === null))
    .map((c) => c.name)
}

/** The one unique column among the values sent, if there is exactly one. */
function onlyUniqueSent(write: RowWrite): string | undefined {
  const data = write.data ?? {}
  const unique = write.columns.filter((c) => (c.unique || c.primary) && c.name in data).map((c) => c.name)
  return unique.length === 1 ? unique[0] : undefined
}

/** The column a default-named constraint is on: "orders_customer_id_fkey" on "orders" → "customer_id". */
function columnOfConstraint(constraint: string | undefined, table: string, suffix: string, sent: string[]): string | undefined {
  if (!constraint) return undefined
  const m = new RegExp(`^${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_(.+)_${suffix}$`).exec(constraint)
  const column = m?.[1]
  return column && (sent.length === 0 || sent.includes(column)) ? column : undefined
}

export function refusedRowWrite(error: unknown, write: RowWrite): RowWriteRefusal | null {
  const data = write.data ?? {}
  const sent = Object.keys(data)
  const ctx: QueryContext = {
    table: write.table,
    columns: sent,
    values: sent.map((k) => data[k]),
    types: new Map(write.columns.map((c) => [c.name, c.type])),
  }
  const { structured } = explainDbError(error, ctx)
  const status = STATUS[structured.code]
  if (!status) return null
  const raw = error instanceof Error ? error.message : String(error)
  const refuse = (message: string, column?: string): RowWriteRefusal => ({
    status,
    code: status === 409 ? 'CONFLICT' : 'VALIDATION_ERROR',
    message,
    ...(column ? { column } : {}),
  })

  switch (structured.code) {
    case '23502': {
      const named = structured.column ? [structured.column] : requiredLeftEmpty(write)
      if (named.length === 0) return refuse('A required value is missing.')
      if (named.length === 1) return refuse(`${q(named[0])} is required.`, named[0])
      return refuse(`${namesInWords(named)} are required.`)
    }
    case '23505': {
      const column = structured.column ?? onlyUniqueSent(write)
      if (column) return refuse(`Another row already has this ${q(column)}. Each row's ${q(column)} must be different.`, column)
      return refuse('Another row already has one of these values, and this table allows each only once.')
    }
    case '23503': {
      // A delete (or an update of a key) refused because other rows refer to the row.
      const stillUsed = /update or delete on table "[^"]+" violates foreign key constraint "[^"]+" on table "([^"]+)"/i.exec(raw)
      if (stillUsed) return refuse(`Rows in ${q(stillUsed[1])} still refer to this row. Delete them or point them at another row first.`)
      const constraint = /violates foreign key constraint "([^"]+)"/i.exec(raw)?.[1]
      const column = structured.column ?? columnOfConstraint(constraint, write.table, 'fkey', sent)
      const parent = /is not present in table "([^"]+)"/i.exec(raw)?.[1] ?? write.referencedTable
      if (column && parent) return refuse(`${q(column)} must match an existing row in ${q(parent)}.`, column)
      if (column) return refuse(`${q(column)} must match an existing row in the table it refers to.`, column)
      return refuse('A value must match an existing row in the table it refers to.')
    }
    case '22P02':
    case '22007':
    case '42804': {
      const received = structured.received ?? 'the value sent'
      // A value an enum does not list (lib/db/query-errors.ts names the column).
      if (structured.column && /invalid input value for enum/i.test(raw)) {
        return refuse(`${q(structured.column)} takes one of the values its enum lists, and ${received} is not one.`, structured.column)
      }
      if (structured.column && structured.expected) {
        return refuse(`${q(structured.column)} takes ${structured.expected} values, and ${received} is not one.`, structured.column)
      }
      return refuse(structured.message, structured.column)
    }
    case '23514': {
      const constraint = /violates check constraint "([^"]+)"/i.exec(raw)?.[1]
      const column = structured.column ?? columnOfConstraint(constraint, write.table, 'check', sent)
      if (column) return refuse(`${q(column)} does not allow this value.`, column)
      return refuse(constraint ? `This value is not allowed by the table's rule ${q(constraint)}.` : 'A value is not allowed by one of the table’s rules.')
    }
    case '42703':
      return refuse(structured.column ? `${q(structured.column)} is not a column of ${q(write.table)}.` : structured.message, structured.column)
    default:
      // 22001, 22003, 22008: PostgreSQL's own words say it ("value too long for type character varying(3)").
      return refuse(structured.message.replace(/^ERROR:\s*/, ''))
  }
}

/** The routes' answer for a refusal, in their existing shape (success, error, message). */
export function rowWriteRefusalBody(refusal: RowWriteRefusal) {
  return {
    success: false as const,
    error: refusal.message,
    message: refusal.message,
    code: refusal.code,
    ...(refusal.column ? { column: refusal.column } : {}),
  }
}

/**
 * The refusal for a failed row write in a project's workspace schema, or null
 * when the failure is not a refusal of what was sent. Only a refusal reads the
 * table's columns, once, to name the column PostgreSQL left out.
 */
export async function refusalForRowWrite(
  error: unknown,
  write: Omit<RowWrite, 'columns'>,
  projectId: string,
  schema: string,
): Promise<RowWriteRefusal | null> {
  const raw = error instanceof Error ? error.message : String(error)
  const code = /Code:\s*`?([0-9A-Z]{5})`?/.exec(raw)?.[1]
  if (!code || !STATUS[code]) return null
  const { PostgresService } = await import('@/lib/db/hybrid')
  const columns = await PostgresService.getTableStructure(projectId, schema, write.table).catch(() => [] as ColumnInfo[])
  // PostgreSQL's message names the constraint, not the table it refers to.
  let referencedTable: string | undefined
  const constraint = code === '23503' && write.op !== 'delete' ? /violates foreign key constraint "([^"]+)"/i.exec(raw)?.[1] : undefined
  if (constraint) {
    const { workspaceRawClient } = await import('@/lib/data-plane/regional')
    const db = await workspaceRawClient(projectId)
    const rows = await db
      .$queryRawUnsafe<Array<{ table_name: string }>>(
        `SELECT table_name FROM information_schema.constraint_column_usage
          WHERE constraint_schema = $1 AND constraint_name = $2 LIMIT 1`,
        schema,
        constraint,
      )
      .catch(() => [] as Array<{ table_name: string }>)
    referencedTable = rows[0]?.table_name
  }
  return refusedRowWrite(error, { ...write, columns, ...(referencedTable ? { referencedTable } : {}) })
}

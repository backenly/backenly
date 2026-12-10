/**
 * Which columns generate_types' Insert type holds, and which of them are optional.
 *
 * The Hack Hour rehearsal on production (2026-12-10): `placed_at timestamptz NOT
 * NULL DEFAULT now()` was missing from OrdersInsert, because every column whose
 * default started with now(), gen_random_uuid(), nextval( or current_timestamp
 * was left out as if the server always set it. A default is what the database
 * writes when the insert says nothing; the insert may still say something.
 */

import { generateTypes } from '@/lib/typegen/type-generator'
import type { ColumnInfo } from '@/lib/typegen/schema-reader'

let position = 0
const column = (columnName: string, dataType: string, udtName: string, extra: Partial<ColumnInfo> = {}): ColumnInfo => ({
  tableName: 'orders',
  columnName,
  dataType,
  udtName,
  isNullable: false,
  columnDefault: null,
  isPrimaryKey: false,
  isForeignKey: false,
  ordinalPosition: ++position,
  ...extra,
})

const source = generateTypes({
  projectId: 'p',
  schemaName: 'workspace_p',
  generatedAt: new Date(0).toISOString(),
  tables: [
    {
      tableName: 'orders',
      columns: [
        column('id', 'uuid', 'uuid', { isPrimaryKey: true, columnDefault: 'gen_random_uuid()' }),
        column('createdAt', 'timestamp with time zone', 'timestamptz', { columnDefault: 'CURRENT_TIMESTAMP' }),
        column('updatedAt', 'timestamp with time zone', 'timestamptz', { columnDefault: 'CURRENT_TIMESTAMP' }),
        column('deleted_at', 'timestamp with time zone', 'timestamptz', { isNullable: true }),
        column('customer_id', 'uuid', 'uuid', { isForeignKey: true, referencedTable: 'customers', referencedColumn: 'id' }),
        column('status', 'text', 'text', { columnDefault: "'pending'::text" }),
        column('total', 'numeric', 'numeric'),
        column('placed_at', 'timestamp with time zone', 'timestamptz', { columnDefault: 'now()' }),
        column('tracking_token', 'uuid', 'uuid', { columnDefault: 'gen_random_uuid()' }),
        column('order_number', 'integer', 'int4', { columnDefault: "nextval('orders_order_number_seq'::regclass)" }),
      ],
    },
  ],
}).source

/** The body of one generated interface, one member per line. */
function members(name: string): string[] {
  const match = new RegExp(`export interface ${name} \\{\\n([\\s\\S]*?)\\n\\}`).exec(source)
  if (!match) throw new Error(`${name} was not generated`)
  return match[1].split('\n').map((l) => l.trim())
}

describe('the Insert type', () => {
  it('holds a column with a default, as optional', () => {
    const insert = members('OrdersInsert')
    expect(insert).toContain('placed_at?: string;')
    expect(insert).toContain('tracking_token?: string;')
    expect(insert).toContain('order_number?: number;')
    expect(insert).toContain("status?: string;")
  })

  it('requires a NOT NULL column without a default, and makes a nullable one optional', () => {
    const insert = members('OrdersInsert')
    expect(insert).toContain('customer_id: string;')
    expect(insert).toContain('total: number;')
    expect(insert).toContain('deleted_at?: string | null;')
  })

  it('leaves out the primary key and the row timestamps Backenly sets', () => {
    const names = members('OrdersInsert').map((l) => l.split(/\??:/)[0])
    expect(names).not.toContain('id')
    expect(names).not.toContain('createdAt')
    expect(names).not.toContain('updatedAt')
  })

  it('lists every column in the Row type', () => {
    expect(members('OrdersRow').map((l) => l.split(':')[0])).toEqual([
      'id', 'createdAt', 'updatedAt', 'deleted_at', 'customer_id', 'status', 'total', 'placed_at', 'tracking_token', 'order_number',
    ])
  })
})

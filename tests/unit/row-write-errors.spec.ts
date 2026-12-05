/**
 * The Database page's row refusals, from the error Prisma raises in
 * production. PostgreSQL leaves its DETAIL line out when row-level security
 * applies, which is every Backenly table, and Prisma's raw-query error then
 * carries no message at all: "Code: `23502`. Message: `N/A`". The column is
 * read off the table's structure and the values sent (lib/db/row-write-errors.ts).
 */
import { refusedRowWrite } from '@/lib/db/row-write-errors'
import type { ColumnInfo } from '@/lib/db/hybrid'

const prismaRaw = (code: string, message: string) =>
  new Error(`\nInvalid \`prisma.$queryRawUnsafe()\` invocation:\n\n\nRaw query failed. Code: \`${code}\`. Message: \`${message}\``)

const COLUMNS: ColumnInfo[] = [
  { name: 'id', type: 'uuid', nullable: false, primary: true, default: 'gen_random_uuid()' },
  { name: 'name', type: 'text', nullable: false },
  { name: 'price', type: 'integer', nullable: false },
  { name: 'sku', type: 'text', nullable: true, unique: true },
  { name: 'note', type: 'text', nullable: true },
  { name: 'createdAt', type: 'timestamp with time zone', nullable: false, default: 'now()' },
]

describe('as production raises them, with no message', () => {
  it('a missing required value names the column the insert left out', () => {
    expect(refusedRowWrite(prismaRaw('23502', 'N/A'), { op: 'insert', table: 'items', data: { name: 'Mug' }, columns: COLUMNS })).toEqual({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: '"price" is required.',
      column: 'price',
    })
  })

  it('several left out are all named', () => {
    expect(refusedRowWrite(prismaRaw('23502', 'N/A'), { op: 'insert', table: 'items', data: { note: 'x' }, columns: COLUMNS })?.message).toBe(
      '"name" and "price" are required.',
    )
  })

  it('a save names the required column it set to empty', () => {
    expect(refusedRowWrite(prismaRaw('23502', 'N/A'), { op: 'update', table: 'items', data: { price: null, note: null }, columns: COLUMNS })?.message).toBe(
      '"price" is required.',
    )
  })

  it('a duplicate names the one unique column sent', () => {
    expect(refusedRowWrite(prismaRaw('23505', 'N/A'), { op: 'insert', table: 'items', data: { name: 'Mug', price: 3, sku: 'A1' }, columns: COLUMNS })).toEqual({
      status: 409,
      code: 'CONFLICT',
      message: 'Another row already has this "sku". Each row\'s "sku" must be different.',
      column: 'sku',
    })
  })

  it('a reference names its column from the constraint', () => {
    expect(
      refusedRowWrite(prismaRaw('23503', 'insert or update on table "items" violates foreign key constraint "items_category_id_fkey"'), {
        op: 'insert',
        table: 'items',
        data: { name: 'Mug', category_id: 'c1' },
        columns: COLUMNS,
      })?.message,
    ).toBe('"category_id" must match an existing row in the table it refers to.')
  })

  it('anything that is not a refusal of what was sent is left to the route', () => {
    expect(refusedRowWrite(prismaRaw('53300', 'too many connections'), { op: 'insert', table: 'items', data: {}, columns: COLUMNS })).toBeNull()
    expect(refusedRowWrite(new Error('connect ECONNREFUSED'), { op: 'delete', table: 'items', columns: COLUMNS })).toBeNull()
  })
})

/**
 * WHAT A REFUSED ROW WRITE SAYS WHEN POSTGRESQL GAVE NO WORDS
 * ===========================================================
 * Through Prisma a duplicate (23505) or a missing value (23502) keeps only
 * PostgreSQL's DETAIL, which PostgreSQL leaves out under row-level security:
 * "Raw query failed. Code: `23505`. Message: `N/A`". db_insert answered a
 * duplicate email with error and message "N/A" (Hack Hour rehearsal on
 * production, 2026-12-10). A foreign key keeps its message, which names the
 * constraint but not the column. The table's own rules (TableRules, read from
 * its catalog by lib/mcp/runtime-db.ts) name what PostgreSQL did not. The
 * Prisma texts below are the ones it gives under row-level security.
 */

import { explainDbError, type QueryContext, type TableRules } from '@/lib/db/query-errors'

const prisma = (code: string, message: string) =>
  new Error(`\nInvalid \`prisma.$queryRawUnsafe()\` invocation:\n\n\nRaw query failed. Code: \`${code}\`. Message: \`${message}\``)

const RULES: TableRules = {
  unique: [
    { name: 'customers_pkey', columns: ['id'] },
    { name: 'customers_email_key', columns: ['email'] },
    { name: 'customers_org_phone_key', columns: ['org_id', 'phone'] },
    { name: 'customers_lower_name_key', columns: [] },
  ],
  required: [
    { column: 'id', filled: true },
    { column: 'email', filled: false },
    { column: 'full_name', filled: false },
    { column: 'status', filled: true },
  ],
  foreignKeys: [
    { name: 'customers_parent_id_fkey', columns: ['parent_id'], refTable: 'parents', refColumns: ['id'] },
    { name: 'customers_org_fkey', columns: ['org_id', 'region'], refTable: 'orgs', refColumns: ['id', 'region'] },
  ],
}

function ctx(op: 'insert' | 'update', row: Record<string, unknown>, rules?: TableRules): QueryContext {
  const columns = Object.keys(row)
  return {
    table: 'customers',
    columns,
    values: columns.map((c) => row[c]),
    types: new Map([['email', 'text'], ['full_name', 'text'], ['parent_id', 'uuid'], ['org_id', 'uuid'], ['phone', 'text']]),
    write: { op, columns, values: columns.map((c) => row[c]) },
    ...(rules ? { rules } : {}),
  }
}

describe('a duplicate (23505) PostgreSQL did not explain', () => {
  it('names the unique index the write\'s values were found in, its column and the value', () => {
    const { structured } = explainDbError(
      prisma('23505', 'N/A'),
      ctx('insert', { email: 'taken@example.test', full_name: 'Cy' }, { ...RULES, taken: { name: 'customers_email_key', columns: ['email'] } }),
    )
    expect(structured).toMatchObject({
      code: '23505',
      column: 'email',
      received: '"taken@example.test"',
      details: 'constraint customers_email_key',
      message: 'Column "email" must be unique; the value "taken@example.test" already exists.',
    })
  })

  it('names every column of a unique index on more than one', () => {
    const { structured } = explainDbError(
      prisma('23505', 'N/A'),
      ctx('insert', { email: 'a@example.test', org_id: 'o-1', phone: '+1-555-0100' }, { ...RULES, taken: { name: 'customers_org_phone_key', columns: ['org_id', 'phone'] } }),
    )
    expect(structured.column).toBeUndefined()
    expect(structured).toMatchObject({
      details: 'constraint customers_org_phone_key',
      message: 'Columns "org_id" and "phone" must be unique together; another row already has "o-1", "+1-555-0100".',
    })
  })

  it('lists the table\'s unique indexes when no row was found holding the values', () => {
    const { structured } = explainDbError(prisma('23505', 'N/A'), ctx('insert', { email: 'a@example.test' }, RULES))
    expect(structured).toMatchObject({
      message: 'Another row already has one of these values, and "customers" allows each only once.',
      details: 'unique: customers_pkey (id); customers_email_key (email); customers_org_phone_key (org_id, phone)',
    })
  })

  it('never answers "N/A", even with nothing to go on', () => {
    const { structured } = explainDbError(prisma('23505', 'N/A'), undefined)
    expect(structured.code).toBe('23505')
    expect(structured.message).toBe('Another row already has one of these values, and the table allows each only once.')
  })

  it('reads the key from PostgreSQL\'s DETAIL where there is one, as before', () => {
    const { structured } = explainDbError(prisma('23505', 'Key (email)=(taken@example.test) already exists.'), undefined)
    expect(structured).toMatchObject({
      column: 'email',
      received: '"taken@example.test"',
      message: 'Column "email" must be unique; the value "taken@example.test" already exists.',
    })
  })
})

describe('a missing value (23502) PostgreSQL did not explain', () => {
  it('names the one required column an insert left out', () => {
    const { structured } = explainDbError(prisma('23502', 'N/A'), ctx('insert', { email: 'a@example.test' }, RULES))
    expect(structured).toMatchObject({
      column: 'full_name',
      expected: 'text',
      message: 'Column "full_name" is NOT NULL and expected a value, received null.',
    })
  })

  it('names each one when it left out more, and never a column the database fills', () => {
    const { structured } = explainDbError(prisma('23502', 'N/A'), ctx('insert', { phone: '+1-555-0100' }, RULES))
    expect(structured.column).toBeUndefined()
    expect(structured.message).toBe('Columns "email" and "full_name" are NOT NULL and expected values, received null.')
  })

  it('names the column an update set to null, and not the ones it left alone', () => {
    const { structured } = explainDbError(prisma('23502', 'N/A'), ctx('update', { email: null }, RULES))
    expect(structured).toMatchObject({ column: 'email', message: 'Column "email" is NOT NULL and expected a value, received null.' })
  })

  it('says a required column was left empty when the table\'s rules are not known', () => {
    const { structured } = explainDbError(prisma('23502', 'N/A'), ctx('insert', { email: 'a@example.test' }))
    expect(structured.message).toBe('A NOT NULL column of "customers" was left empty.')
  })
})

describe('a foreign key (23503)', () => {
  const insertOrUpdate = 'insert or update on table "customers" violates foreign key constraint "customers_parent_id_fkey"'

  it('names the column and the row it expected, from the constraint PostgreSQL names', () => {
    const { structured } = explainDbError(
      prisma('23503', insertOrUpdate),
      ctx('insert', { email: 'a@example.test', parent_id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' }, RULES),
    )
    expect(structured).toMatchObject({
      column: 'parent_id',
      received: '"3f2504e0-4f89-11d3-9a0c-0305e82c3301"',
      details: 'constraint customers_parent_id_fkey',
      message: 'Column "parent_id" expected an existing "parents".id, received "3f2504e0-4f89-11d3-9a0c-0305e82c3301" which does not exist.',
      hint: 'Insert the "parents" row first, then use its id here.',
    })
  })

  it('names every column of a foreign key on more than one', () => {
    const { structured } = explainDbError(
      prisma('23503', 'insert or update on table "customers" violates foreign key constraint "customers_org_fkey"'),
      ctx('insert', { org_id: 'o-1', region: 'eu' }, RULES),
    )
    expect(structured).toMatchObject({
      message: 'Columns "org_id" and "region" must match an existing row in "orgs".',
      hint: 'Insert the "orgs" row first, then use its (id, region) here.',
    })
  })

  it('keeps PostgreSQL\'s message, which names the constraint, when the table\'s rules are not known', () => {
    const { structured } = explainDbError(prisma('23503', insertOrUpdate), undefined)
    expect(structured).toMatchObject({ message: insertOrUpdate, details: 'constraint customers_parent_id_fkey' })
  })

  it('says which table still refers to a row a delete would remove', () => {
    const { structured } = explainDbError(
      prisma('23503', 'update or delete on table "parents" violates foreign key constraint "customers_parent_id_fkey" on table "customers"'),
      undefined,
    )
    expect(structured).toMatchObject({
      details: 'constraint customers_parent_id_fkey',
      message: 'Rows in "customers" still refer to this row.',
      hint: 'Delete those rows in "customers", or point them at another row, first.',
    })
  })
})

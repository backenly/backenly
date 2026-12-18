/**
 * WHAT A FAILED MIGRATION TELLS THE AGENT
 * =======================================
 * In the Hack Hour rehearsal on production (2026-12-10) an agent sent three
 * statements whose third, a unique index, met duplicate rows. Backenly rolled
 * the first two back, and answered:
 *
 *   "detail": "Failed to create index: \nInvalid `prisma.$executeRawUnsafe()`
 *              invocation:\n\n\nRaw query failed. Code: `23505`. Message:
 *              `Duplicate keys exist.`"
 *   "rolledBack": [{ "summary": "✅ Added \"loyalty_tier\" to table …" }, …]
 *
 * The detail was Prisma's wrapper, not PostgreSQL's words, and each statement
 * that had been undone still read as done. Pinned here: the detail keeps
 * PostgreSQL's words and SQLSTATE without the wrapper, and `rolledBack` says
 * each step was rolled back.
 */

import { rolledBackSteps, runPlan, type MigrationFailure } from '@/lib/mcp/apply-migration'
import { withoutPrismaWrapper } from '@/lib/db/existing-rows'
import type { PlannedAction } from '@/lib/mcp/migration-parser'

const CARD_3_DETAIL =
  'Failed to create index: \nInvalid `prisma.$executeRawUnsafe()` invocation:\n\n\n' +
  'Raw query failed. Code: `23505`. Message: `Duplicate keys exist.`'

describe('withoutPrismaWrapper', () => {
  it('keeps the executor\'s words, PostgreSQL\'s words and the SQLSTATE, and drops the wrapper', () => {
    expect(withoutPrismaWrapper(CARD_3_DETAIL)).toBe('Failed to create index: Duplicate keys exist. (SQLSTATE 23505)')
  })

  it('drops the "ERROR:" Prisma keeps in front of some messages', () => {
    const text =
      'Failed to add constraint: \nInvalid `prisma.$executeRawUnsafe()` invocation:\n\n\n' +
      'Raw query failed. Code: `23514`. Message: `ERROR: check constraint "orders_status_check" of relation "orders" is violated by some row`'
    expect(withoutPrismaWrapper(text)).toBe(
      'Failed to add constraint: check constraint "orders_status_check" of relation "orders" is violated by some row (SQLSTATE 23514)',
    )
  })

  it('says only the SQLSTATE where Prisma kept no words ("N/A")', () => {
    const text = 'Failed: \nInvalid `prisma.$queryRawUnsafe()` invocation:\n\n\nRaw query failed. Code: `23502`. Message: `N/A`'
    expect(withoutPrismaWrapper(text)).toBe('Failed: SQLSTATE 23502')
  })

  it('reads the engine\'s other form, a ConnectorError naming the PostgresError', () => {
    const text =
      'Execution failed: \nInvalid `prisma.$executeRawUnsafe()` invocation:\n\n\nError occurred during query execution:\n' +
      'ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "42P07", ' +
      'message: "relation \\"orders_city_idx\\" already exists", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })'
    expect(withoutPrismaWrapper(text)).toBe('Execution failed: relation "orders_city_idx" already exists (SQLSTATE 42P07)')
  })

  it('leaves text without the wrapper as it is', () => {
    const text = 'Cannot create a unique index on customers (phone) — the table already contains duplicate rows for that combination.'
    expect(withoutPrismaWrapper(text)).toBe(text)
  })
})

describe('runPlan', () => {
  const step = (source: string, tool: string): PlannedAction => ({ source, tool, args: {} }) as unknown as PlannedAction

  it('reports a failing statement in PostgreSQL\'s words, never in Prisma\'s wrapper', async () => {
    const planned = [
      step('ALTER TABLE customers ADD COLUMN loyalty_tier text', 'add_column'),
      step('CREATE UNIQUE INDEX customers_phone_key ON customers (phone)', 'create_index'),
    ]
    const out = (await runPlan(planned, [], async (s) =>
      s.tool === 'create_index' ? { ok: false, summary: CARD_3_DETAIL } : { ok: true, summary: '✅ Added "loyalty_tier" to table "customers"' },
    )) as MigrationFailure
    expect(out).toMatchObject({ ok: false, code: 'MIGRATION_FAILED', remaining: [] })
    expect(out.detail).toBe('Failed to create index: Duplicate keys exist. (SQLSTATE 23505)')
    expect(out.detail).not.toMatch(/prisma|invocation|Raw query failed/i)
  })

  it('cleans what a step threw, too', async () => {
    const out = (await runPlan([step('CREATE INDEX a_idx ON a (b)', 'create_index')], [], async () => {
      throw new Error('\nInvalid `prisma.$executeRawUnsafe()` invocation:\n\n\nRaw query failed. Code: `42501`. Message: `ERROR: must be owner of table a`')
    })) as MigrationFailure
    expect(out.detail).toBe('must be owner of table a (SQLSTATE 42501)')
  })
})

describe('rolledBackSteps', () => {
  it('says each undone step was rolled back, without the mark that read as done', () => {
    const steps = rolledBackSteps([
      { statement: 'ALTER TABLE customers ADD COLUMN loyalty_tier text', tool: 'add_column', summary: '✅ Added "loyalty_tier" to table "customers"' },
      { statement: 'CREATE INDEX customers_city_idx ON customers (city)', tool: 'create_index', summary: '✅ Created index on customers (city) as "customers_city_idx"' },
    ])
    expect(steps.map((s) => s.summary)).toEqual([
      'Rolled back: Added "loyalty_tier" to table "customers"',
      'Rolled back: Created index on customers (city) as "customers_city_idx"',
    ])
    expect(steps.map((s) => s.statement)).toEqual([
      'ALTER TABLE customers ADD COLUMN loyalty_tier text',
      'CREATE INDEX customers_city_idx ON customers (city)',
    ])
  })

  it('takes off any leading mark, an emoji outside the BMP or one with its variation selector included', () => {
    const steps = rolledBackSteps([
      { statement: 'CREATE INDEX a_idx ON a (b)', tool: 'create_index', summary: '📑 Created index on a (b) as "a_idx"' },
      { statement: 'ALTER TABLE a ADD COLUMN c text', tool: 'add_column', summary: '⚠️ Added "c" to table "a"' },
    ])
    expect(steps.map((s) => s.summary)).toEqual(['Rolled back: Created index on a (b) as "a_idx"', 'Rolled back: Added "c" to table "a"'])
  })

  it('leaves out an extension, which no restore removes', () => {
    const steps = rolledBackSteps([
      { statement: 'CREATE EXTENSION IF NOT EXISTS pg_trgm', tool: 'install_extension', summary: '✅ Installed pg_trgm' },
      { statement: 'CREATE TABLE tags (name text)', tool: 'create_table', summary: '✅ Created table "tags"' },
    ])
    expect(steps).toEqual([{ statement: 'CREATE TABLE tags (name text)', tool: 'create_table', summary: 'Rolled back: Created table "tags"' }])
  })
})

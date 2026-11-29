/**
 * A MIGRATION THAT IS ONE DROP TABLE
 * ==================================
 * apply_migration never drops a table by itself. It refused the statement and
 * sent the agent to backend_chat to ask for the drop, a model turn that cost
 * about 60 AI credits to queue one approval (production QA, 2026-11-27, report
 * 98). The MCP route now reads a lone `DROP TABLE <name>` itself and queues the
 * drop for a person (tests/integration/drop-table-waits-without-a-model.spec.ts).
 * Here: what counts as that statement, and what does not.
 */

import { loneTableDrop, MigrationParseError, parseMigration } from '@/lib/mcp/migration-parser'
import { tableDropRequest } from '@/lib/mcp/apply-migration'

describe('loneTableDrop', () => {
  it.each([
    ['DROP TABLE reviews', { tableName: 'reviews', ifExists: false }],
    ['drop table reviews;', { tableName: 'reviews', ifExists: false }],
    ['  DROP   TABLE   IF EXISTS   reviews  ;  ', { tableName: 'reviews', ifExists: true }],
    ['DROP TABLE reviews RESTRICT', { tableName: 'reviews', ifExists: false }],
    ['DROP TABLE "Order Lines"', { tableName: 'Order Lines', ifExists: false }],
    ['DROP TABLE Reviews', { tableName: 'reviews', ifExists: false }],
    ['-- no longer used\nDROP TABLE reviews', { tableName: 'reviews', ifExists: false }],
  ])('%s names the table to drop', (sql, expected) => {
    expect(loneTableDrop(sql)).toEqual(expected)
  })

  it.each([
    ['another statement', 'ALTER TABLE reviews ADD COLUMN stars integer'],
    ['a drop after another statement', 'CREATE TABLE t (x text); DROP TABLE reviews'],
    ['two drops', 'DROP TABLE reviews; DROP TABLE products'],
    ['a column drop', 'ALTER TABLE reviews DROP COLUMN body'],
    ['an index drop', 'DROP INDEX reviews_body_idx'],
    ['TRUNCATE', 'TRUNCATE reviews'],
    ['nothing', ''],
  ])('%s is not one: the migration is read as a migration', (_what, sql) => {
    expect(loneTableDrop(sql)).toBeNull()
  })

  it.each([
    ['more than one table', 'DROP TABLE reviews, products', 'BAD_STATEMENT', 'DROP TABLE names more than one table.'],
    ['no table', 'DROP TABLE IF EXISTS ', 'BAD_STATEMENT', 'DROP TABLE names no table.'],
    ['a name that is not one', 'DROP TABLE my reviews', 'BAD_STATEMENT', 'Could not read the table to drop from "DROP TABLE my reviews".'],
    ['CASCADE', 'DROP TABLE reviews CASCADE', 'UNSUPPORTED_STATEMENT', 'DROP TABLE … CASCADE is not supported.'],
    ['another schema', 'DROP TABLE workspace_other.reviews', 'QUALIFIED_NAME', 'Schema-qualified name "workspace_other.reviews" is not allowed.'],
  ])('%s is refused in words that say why', (_what, sql, code, message) => {
    let thrown: unknown
    try {
      loneTableDrop(sql)
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(MigrationParseError)
    expect((thrown as MigrationParseError).code).toBe(code)
    expect((thrown as MigrationParseError).message).toBe(message)
  })
})

describe('tableDropRequest', () => {
  it('answers a refusal in the shape every refused migration has', () => {
    expect(tableDropRequest('DROP TABLE reviews, products')).toMatchObject({
      ok: false,
      code: 'BAD_STATEMENT',
      error: 'DROP TABLE names more than one table.',
      statement: 'DROP TABLE reviews, products',
      applied: [],
    })
  })

  it('answers the table, or nothing for any other migration', () => {
    expect(tableDropRequest('DROP TABLE reviews')).toEqual({ ok: true, drop: { tableName: 'reviews', ifExists: false } })
    expect(tableDropRequest('CREATE TABLE t (x text)')).toEqual({ ok: true, drop: null })
  })
})

describe('a migration itself', () => {
  it('still never drops a table: the statement is refused wherever it is planned', () => {
    for (const sql of ['DROP TABLE reviews', 'CREATE TABLE t (x text);\nDROP TABLE reviews']) {
      let thrown: unknown
      try {
        parseMigration(sql)
      } catch (err) {
        thrown = err
      }
      expect((thrown as MigrationParseError).code).toBe('DESTRUCTIVE_REFUSED')
      expect((thrown as MigrationParseError).hint).toContain('Send DROP TABLE <name> to apply_migration on its own')
      expect((thrown as MigrationParseError).hint).toContain('without using AI credits')
    }
  })

  it('still sends any other destructive statement to backend_chat', () => {
    let thrown: unknown
    try {
      parseMigration('TRUNCATE reviews')
    } catch (err) {
      thrown = err
    }
    expect((thrown as MigrationParseError).code).toBe('DESTRUCTIVE_REFUSED')
    expect((thrown as MigrationParseError).hint).toContain('backend_chat')
  })
})

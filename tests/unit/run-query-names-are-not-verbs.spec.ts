/**
 * A COLUMN CALLED comment IS NOT THE STATEMENT COMMENT
 * ====================================================
 * Production QA (2026-11-27): `select comment from reviews` was refused,
 * "run_query is read-only and rejected the keyword "COMMENT"". The agent
 * building the store hit it and had to leave the column out.
 *
 * run_query reads a statement twice (lib/mcp/read-query.ts, admitReadQuery):
 * with PostgreSQL's own parser, and then as text, where any write verb anywhere
 * was refused. But PostgreSQL reserves almost none of those words: a column, a
 * table or an alias may be called comment, update, delete, lock, copy, call or
 * reset without quotes. The text check now reads the names the parse tree found
 * and refuses a write verb only where it is not one of them.
 *
 * The real parser, no database.
 */

import { admitReadQuery, assertReadOnlySql, ReadQueryError } from '@/lib/mcp/read-query'
import { checkReadQuery } from '@/lib/mcp/read-query-ast'

const PROJECT = '11111111-2222-4333-8444-555555555555'
const SCHEMA = `workspace_${PROJECT}`

async function refusal(sql: string): Promise<ReadQueryError> {
  const err = await admitReadQuery(sql, PROJECT).then(
    () => null,
    (e) => e,
  )
  expect(err).toBeInstanceOf(ReadQueryError)
  return err as ReadQueryError
}

describe('a name that is also a write verb', () => {
  it.each([
    ['the statement from the report', 'select comment from reviews'],
    ['qualified, filtered and sorted by', 'SELECT r.comment FROM reviews r WHERE r.comment IS NOT NULL ORDER BY comment'],
    ['inside a call', 'SELECT count(comment), max(length(comment)) FROM reviews'],
    ['in SUBSTRING ... FROM', 'SELECT substring(comment FROM 1 FOR 20) FROM reviews'],
    ['as a result column', 'SELECT body AS comment FROM reviews'],
    ['as a table alias', 'SELECT comment.body FROM reviews AS comment'],
    ['as a table', 'SELECT id FROM comment'],
    ['as a CTE', 'WITH update AS (SELECT id FROM orders) SELECT id FROM update'],
    ['several of them', 'SELECT lock, copy, call, reset, notify, refresh, update, delete, insert FROM jobs'],
    ['explained', 'EXPLAIN SELECT comment FROM reviews'],
    ['in upper case', 'SELECT COMMENT FROM reviews'],
  ])('is read as a name: %s', async (_what, sql) => {
    await expect(admitReadQuery(sql, PROJECT)).resolves.toMatchObject({ kind: expect.stringMatching(/select|explain/) })
  })

  it('is among the names the parse tree reports, lower-cased', async () => {
    const verdict = await checkReadQuery('SELECT r.Comment AS note FROM reviews r JOIN "Order Lines" l ON l.review_id = r.id', SCHEMA)
    expect(verdict.refusal).toBeNull()
    expect(verdict.names).toEqual(expect.arrayContaining(['comment', 'note', 'reviews', 'r', 'order lines', 'l', 'review_id', 'id']))
  })

  it('is not taken from a string, which names nothing', async () => {
    const verdict = await checkReadQuery("SELECT id FROM reviews WHERE body = 'delete'", SCHEMA)
    expect(verdict.names).not.toContain('delete')
  })
})

describe('a write is still refused', () => {
  it('as its own statement', async () => {
    expect((await refusal("COMMENT ON TABLE reviews IS 'x'")).code).toBe('NOT_READ_ONLY')
    expect((await refusal('DELETE FROM reviews')).code).toBe('NOT_READ_ONLY')
  })

  it('inside a WITH, whatever the columns around it are called', async () => {
    const err = await refusal('WITH gone AS (DELETE FROM reviews RETURNING comment) SELECT comment FROM gone')
    expect(err.code).toBe('NOT_READ_ONLY')
    expect(err.message).toContain('DELETE')
  })

  it('after a read, as a second statement', async () => {
    expect((await refusal("SELECT comment FROM reviews; COMMENT ON TABLE reviews IS 'x'")).code).toBe('MULTI_STATEMENT')
  })

  it('by SELECT ... INTO, which creates a table', async () => {
    expect((await refusal('SELECT comment INTO copy_of FROM reviews')).code).toBe('NOT_READ_ONLY')
  })
})

describe('the text check on its own', () => {
  it('refuses a write verb it is given no name for, as it always has', () => {
    expect(() => assertReadOnlySql('SELECT comment FROM reviews')).toThrow(/rejected the keyword "COMMENT"/)
    expect(() => assertReadOnlySql('WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x')).toThrow(/rejected the keyword "DELETE"/)
  })

  it('passes the word where the statement uses it as a name', () => {
    expect(() => assertReadOnlySql('SELECT comment FROM reviews', ['comment', 'reviews'])).not.toThrow()
    expect(() => assertReadOnlySql('SELECT comment FROM reviews', new Set(['comment']))).not.toThrow()
  })

  it('still refuses the verb the names do not cover: the backstop behind the parser', () => {
    // A data-modifying WITH beside a column called comment: `comment` is a name, DELETE is not.
    expect(() =>
      assertReadOnlySql('WITH gone AS (DELETE FROM reviews RETURNING comment) SELECT comment FROM gone', ['gone', 'reviews', 'comment']),
    ).toThrow(/rejected the keyword "DELETE"/)
    expect(() => assertReadOnlySql('SELECT comment FROM reviews WHERE id IN (SELECT id FROM t FOR UPDATE)', ['comment', 'reviews', 'id', 't'])).toThrow(
      /rejected the keyword "UPDATE"/,
    )
  })

  it('reads SECURITY LABEL as the two words it is', () => {
    expect(() => assertReadOnlySql('SELECT security FROM guards', ['security', 'guards'])).not.toThrow()
    expect(() => assertReadOnlySql('SELECT 1 FROM t WHERE security   label', ['t'])).toThrow(/rejected the keyword "SECURITY LABEL"/)
  })
})

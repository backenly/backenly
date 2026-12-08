/**
 * EVERY SNIPPET IN THE SQL TAB RUNS
 * =================================
 * The SQL tab offers starting points under Snippets. Two of the four could
 * never run: "Columns of a table" read information_schema and "Tables and row
 * estimates" read pg_stat_user_tables, and the read-only path refuses every
 * catalog by design, because the catalogs describe every project on the
 * instance (lib/mcp/read-query.ts). Choosing either answered with a refusal.
 *
 * Each snippet is run here the way the console runs it (app/api/database/query):
 * the console guard, then the project's read-only role, against a real table.
 */

import { describe, test, expect, beforeAll, afterAll } from '@jest/globals'
import { execFileSync } from 'child_process'
import { prisma } from '@/lib/db/prisma'
import { runReadQuery } from '@/lib/mcp/read-query'
import { validateConsoleSql } from '@/lib/sql-console/guard'
import { SQL_SNIPPETS, sqlName } from '@/components/database/sql-snippets'

let userId: string
let projectId: string
let schema: string

const raw = (sql: string) => prisma.$executeRawUnsafe(sql)

beforeAll(async () => {
  // The SECURITY DEFINER helpers that provision the per-project bkn_ro_ role,
  // as __tests__/database/read-query-connection.test.ts installs them.
  execFileSync(
    'psql',
    ['-v', 'ON_ERROR_STOP=1', '-q', '-f', 'scripts/setup-direct-access.sql', '-d', process.env.TEST_DATABASE_URL!],
    { stdio: 'pipe' },
  )
  const user = await prisma.user.create({
    data: { email: `sql-snippets-${Date.now()}@example.test`, password: 'x', name: 'sql snippets' },
  })
  userId = user.id
  projectId = (await prisma.project.create({ data: { name: 'sql-snippets', userId } })).id
  schema = `workspace_${projectId}`
  await raw(`CREATE SCHEMA "${schema}"`)
  await raw(
    `CREATE TABLE "${schema}"."orders" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text, total numeric, note text, "createdAt" timestamptz DEFAULT now())`,
  )
  await raw(`INSERT INTO "${schema}"."orders"(status, total, note) VALUES ('paid', 12, 'gift wrap'), ('paid', 3, NULL), ('open', 7, 'search me')`)
  await raw(`CREATE TABLE "${schema}"."OrderNotes" (id serial PRIMARY KEY, status text, body text)`)
  await raw(`INSERT INTO "${schema}"."OrderNotes"(status, body) VALUES ('open', 'search me too')`)
}, 180_000)

afterAll(async () => {
  await raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.delete({ where: { id: userId } }).catch(() => {})
}, 60_000)

describe('the SQL tab snippets', () => {
  test.each(SQL_SNIPPETS.map((s) => [s.label, s] as const))('%s runs on a table of this project', async (_label, snippet) => {
    const sql = snippet.sql('orders')
    const verdict = validateConsoleSql(sql, projectId)
    expect(verdict).toMatchObject({ ok: true })
    const result = await runReadQuery(projectId, (verdict as { sql: string }).sql, 50)
    expect(Array.isArray(result.rows)).toBe(true)
    expect(result.rows.length).toBeGreaterThan(0)
  }, 60_000)

  test.each(SQL_SNIPPETS.map((s) => [s.label, s] as const))('%s runs on a table whose name needs quotes', async (_label, snippet) => {
    expect(sqlName('OrderNotes')).toBe('"OrderNotes"')
    const verdict = validateConsoleSql(snippet.sql('OrderNotes'), projectId)
    expect(verdict).toMatchObject({ ok: true })
    const result = await runReadQuery(projectId, (verdict as { sql: string }).sql, 50)
    expect(result.rows.length).toBeGreaterThan(0)
  }, 60_000)
})

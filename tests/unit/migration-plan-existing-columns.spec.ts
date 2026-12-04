/**
 * apply_migration's plan check holds ADD COLUMN to the columns a table has, as
 * PostgreSQL does (lib/mcp/apply-migration.ts checkPlan): a column that is
 * there is refused (42701), ADD COLUMN IF NOT EXISTS leaves it and the inline
 * CHECK it carries, and a column added, dropped or renamed earlier in the same
 * migration counts. The same check serves main, preview branches and a merge's
 * replay (production audit, 2026-12-05).
 */
import { checkPlan, planMigration, type MigrationRefusal } from '@/lib/mcp/apply-migration'
import type { PlannedAction } from '@/lib/mcp/migration-parser'

const plan = (sql: string): PlannedAction[] => {
  const p = planMigration(sql)
  if (!p.ok) throw new Error(JSON.stringify(p))
  return (p as { planned: PlannedAction[] }).planned
}
const tables = new Set(['qa_cols'])
const columns = () => new Map([['qa_cols', new Map([['id', 'uuid'], ['views', 'text']])]])

it('refuses ADD COLUMN of a column the table has, with Postgres\'s words and SQLSTATE', () => {
  const r = checkPlan(plan('ALTER TABLE qa_cols ADD COLUMN views integer'), tables, undefined, columns()) as MigrationRefusal
  expect(r).toMatchObject({ ok: false, code: 'COLUMN_EXISTS', sqlstate: '42701', applied: [] })
  expect(r.error).toContain('column "views" of relation "qa_cols" already exists')
  expect(r.hint).toContain('qa_cols.views is text now.')
})

it('skips ADD COLUMN IF NOT EXISTS of a column the table has, with the CHECK it carries, and says so', () => {
  const r = checkPlan(plan("ALTER TABLE qa_cols ADD COLUMN IF NOT EXISTS views text DEFAULT 'x' CHECK (length(views) < 5)"), tables, undefined, columns())
  expect(r).toMatchObject({ ok: true, planned: [] })
  expect((r as { notes: string[] }).notes).toContain('qa_cols already has a column views; ADD COLUMN IF NOT EXISTS left it unchanged.')
})

it('keeps the other actions of one ALTER TABLE when one of them is skipped', () => {
  const r = checkPlan(plan('ALTER TABLE qa_cols ADD COLUMN IF NOT EXISTS views text, ADD COLUMN clicks integer'), tables, undefined, columns())
  expect(r.ok).toBe(true)
  expect((r as { planned: PlannedAction[] }).planned.map((p) => (p.args.column as { name: string }).name)).toEqual(['clicks'])
})

it('refuses a column added twice in one migration', () => {
  const r = checkPlan(plan('ALTER TABLE qa_cols ADD COLUMN clicks integer;\nALTER TABLE qa_cols ADD COLUMN clicks text'), tables, undefined, columns())
  expect(r).toMatchObject({ ok: false, code: 'COLUMN_EXISTS' })
})

it('counts a column dropped or renamed earlier in the same migration as free', () => {
  expect(checkPlan(plan('ALTER TABLE qa_cols DROP COLUMN views;\nALTER TABLE qa_cols ADD COLUMN views integer'), tables, undefined, columns()).ok).toBe(true)
  expect(checkPlan(plan('ALTER TABLE qa_cols RENAME COLUMN views TO v;\nALTER TABLE qa_cols ADD COLUMN views integer'), tables, undefined, columns()).ok).toBe(true)
})

it('adds a column the table does not have', () => {
  expect(checkPlan(plan('ALTER TABLE qa_cols ADD COLUMN clicks integer'), tables, undefined, columns()).ok).toBe(true)
})

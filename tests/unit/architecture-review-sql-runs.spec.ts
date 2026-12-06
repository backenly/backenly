/**
 * THE ARCHITECTURE REVIEW HANDS OVER SQL THAT CAN RUN
 * ===================================================
 * Production QA, 2026-11-21: every project that reaches the growth stage was
 * told to "Add composite indexes on high-traffic query patterns", with SQL on
 * (user_id, created_at DESC) for its first five tables. The SQL was a fixed
 * template: Backenly's own tables call the column "createdAt", most tables
 * have no user_id, the table was written "${schemaName}"."orders" with the
 * placeholder still in it, and the owner is told to run it with
 * apply_migration, which takes neither a schema-qualified name nor an index
 * built CONCURRENTLY. It could not run on any project.
 *
 * The statement is now built from what the catalog shows (pinned against a
 * real database in tests/integration/architecture-review-reads-the-catalog.spec.ts).
 * Here: what is built is in the dialect apply_migration takes, by its own
 * parser's reading.
 */

import { buildMigrationPlan, noRlsFix, timelineIndexSql, type OwnedTimeline, type StageEvidence } from '@/lib/ai/architecture-evolution'
import { parseMigration } from '@/lib/mcp/migration-parser'

const evidence = (over: Partial<StageEvidence> = {}): StageEvidence => ({
  tableCount: 12,
  totalRows: 50_000,
  integrationCount: 1,
  apiCount: 12,
  hasRealtime: false,
  hasAuditLog: false,
  hasMultiTenant: false,
  hasRls: true,
  ...over,
})

const TIMELINES: OwnedTimeline[] = [
  { table: 'orders', owner: 'user_id', created: 'created_at' },
  // Backenly's own naming, which the old template never matched.
  { table: 'reviews', owner: 'userId', created: 'createdAt' },
  { table: 'Line Items', owner: 'owner_id', created: 'created_at' },
]

const TITLE = 'Add composite indexes on high-traffic query patterns'
const indexStep = (timelines: OwnedTimeline[]) => buildMigrationPlan('growth', evidence(), timelines).find((s) => s.title === TITLE)

describe('the composite index proposal', () => {
  it('is one statement per table, which apply_migration reads as the index it names', () => {
    const sql = timelineIndexSql(TIMELINES)
    expect(sql.split('\n')).toEqual([
      'CREATE INDEX IF NOT EXISTS idx_orders_user_id_created_at ON orders (user_id, created_at);',
      'CREATE INDEX IF NOT EXISTS idx_reviews_userid_createdat ON reviews ("userId", "createdAt");',
      'CREATE INDEX IF NOT EXISTS idx_line_items_owner_id_created_at ON "Line Items" (owner_id, created_at);',
    ])

    const planned = parseMigration(sql)
    expect(planned.map((a) => a.tool)).toEqual(['create_index', 'create_index', 'create_index'])
    expect(planned.map((a) => ({ tableName: a.args.tableName, columns: a.args.columns, indexName: a.args.indexName }))).toEqual([
      { tableName: 'orders', columns: ['user_id', 'created_at'], indexName: 'idx_orders_user_id_created_at' },
      { tableName: 'reviews', columns: ['userId', 'createdAt'], indexName: 'idx_reviews_userid_createdat' },
      { tableName: 'Line Items', columns: ['owner_id', 'created_at'], indexName: 'idx_line_items_owner_id_created_at' },
    ])
  })

  it('names the tables and columns it is about, and carries their statements', () => {
    const step = indexStep(TIMELINES)!
    expect(step.priority).toBe('immediate')
    expect(step.description).toContain('These tables have both columns and no such index: orders (user_id, created_at), reviews (userId, createdAt), Line Items (owner_id, created_at).')
    expect(step.sqlFix).toBe(timelineIndexSql(TIMELINES))
  })

  it('is not made when no table has an owner column and a creation time without such an index', () => {
    expect(indexStep([])).toBeUndefined()
  })

  it('lists ten tables at most and counts the rest', () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ table: `t${i}`, owner: 'user_id', created: 'created_at' }))
    const step = indexStep(many)!
    expect(step.sqlFix!.split('\n')).toHaveLength(10)
    expect(step.description).toMatch(/, and 3 more\.$/)
    expect(parseMigration(step.sqlFix!)).toHaveLength(10)
  })

  it('keeps an index name inside what PostgreSQL allows', () => {
    const long = [{ table: 'a'.repeat(60), owner: 'user_id', created: 'created_at' }]
    const name = /INDEX IF NOT EXISTS (\S+) ON/.exec(timelineIndexSql(long))![1]
    expect(name.length).toBeLessThanOrEqual(63)
  })
})

describe('every statement the review hands over, at every stage', () => {
  const stages = ['mvp', 'growth', 'scale', 'enterprise'] as const
  const statements = stages.flatMap((stage) =>
    [evidence(), evidence({ hasRls: false }), evidence({ hasRealtime: true })].flatMap((e) =>
      buildMigrationPlan(stage, e, TIMELINES).map((step) => ({ stage, title: step.title, sql: step.sqlFix })),
    ),
  ).filter((s): s is { stage: (typeof stages)[number]; title: string; sql: string } => typeof s.sql === 'string')

  it('has no placeholder left in it, no schema in front of a table, and nothing a migration cannot run', () => {
    expect(statements.length).toBeGreaterThan(0)
    for (const { sql } of statements) {
      expect(sql).not.toContain('${')
      expect(sql).not.toMatch(/schemaName|workspace_/)
      expect(sql).not.toMatch(/CONCURRENTLY/i)
    }
  })

  it('is read by apply_migration without a refusal', () => {
    for (const { sql } of statements) expect(() => parseMigration(sql)).not.toThrow()
  })
})

describe('the row-level security proposal', () => {
  it('carries no statement, and says how the rules are added', () => {
    const step = buildMigrationPlan('growth', evidence({ hasRls: false }), TIMELINES).find((s) => s.title.startsWith('Enable row-level security'))!
    // ENABLE ROW LEVEL SECURITY with no rule hides every row, and apply_migration refuses it.
    expect(step.sqlFix).toBeUndefined()
    // set_rls, the call a coding agent has; add_rls is not offered to agents.
    expect(step.description).toContain('add the rules with set_rls')
    expect(step.description).not.toContain('add_rls')
  })

  it('tells a table with no rule the same, in words and with no ALTER TABLE', () => {
    const words = noRlsFix('orders')
    expect(words).toBe('No row-level security rule covers "orders". Ask your coding agent to add the rules with set_rls.')
    expect(words).not.toMatch(/ALTER TABLE|ENABLE ROW LEVEL SECURITY|workspace_/)
  })
})

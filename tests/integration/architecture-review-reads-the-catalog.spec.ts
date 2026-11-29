/**
 * THE ARCHITECTURE REVIEW PROPOSES AN INDEX ONLY WHERE THE CATALOG SHOWS ONE FITS
 * ============================================================================
 * Production QA, 2026-11-21: the review proposed an index on (user_id,
 * created_at DESC) for a project's first five tables from a fixed template.
 * Backenly's tables call the column "createdAt" and most have no user_id, so
 * the SQL failed.
 *
 * The tables it names now come from the live catalog: a table with an owner
 * column and a creation time, whatever they are called, and no index over the
 * two already. Pinned here against a real schema: what the read returns, what
 * a scan then records over the rows the old template left behind, and that the
 * statements built for those tables run.
 */

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import {
  archDebtType,
  archMigrationType,
  buildMigrationPlan,
  noRlsFix,
  ownedTablesWithoutTimelineIndex,
  recordArchitectureEvolution,
  timelineIndexSql,
  type EvolutionReport,
  type OwnedTimeline,
  type StageEvidence,
} from '@/lib/ai/architecture-evolution'
import { parseMigration } from '@/lib/mcp/migration-parser'

let ownerId: string
let projectId: string
let schema: string

const sql = (statement: string) => prisma.$executeRawUnsafe(statement)
const q = (name: string) => `"${schema}"."${name}"`
const REGISTERED = ['orders', 'reviews', 'notes', 'events', 'settings', 'posts']

const INDEX_TITLE = 'Add composite indexes on high-traffic query patterns'
const INDEX_TYPE = archMigrationType(INDEX_TITLE)
// What the fixed template wrote, placeholder and all, and what a project that
// reached the growth stage before this change still has on an open row.
const TEMPLATE_DESCRIPTION =
  'As row counts grow, queries without indexes will cause full table scans. Add (user_id, created_at DESC) on every user-owned table.'
const TEMPLATE_SQL =
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_user_created ON "${schemaName}"."events" (user_id, created_at DESC) WHERE user_id IS NOT NULL;'

async function indexesOn(table: string): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ indexname: string }>>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname`,
    schema, table,
  )
  return rows.map((r) => r.indexname)
}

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

/** A growth-stage scan's report over `timelines`, as runArchitectureEvolution returns it. */
function growthScan(timelines: OwnedTimeline[], over: Partial<EvolutionReport> = {}): EvolutionReport {
  return {
    projectId,
    scannedAt: new Date().toISOString(),
    currentStage: 'growth',
    stageLabel: 'Growth — Expanding',
    evidence: evidence(),
    nextStage: 'scale',
    nextStageRequirements: [],
    migrationPlan: buildMigrationPlan('growth', evidence(), timelines),
    serviceExtractionCandidates: [],
    techDebt: [],
    scalingRecommendations: [],
    undecidedTypes: [],
    ...over,
  }
}

type Stored = { id: string; type: string; status: string; details: Record<string, any> }

async function proposals(): Promise<Stored[]> {
  const rows = await prisma.healthFinding.findMany({
    where: { projectId },
    select: { id: true, type: true, status: true, details: true },
    orderBy: { detectedAt: 'asc' },
  })
  return rows as unknown as Stored[]
}

/** The row the fixed template left open, as production has it. */
async function templateRow(status = 'open', extra: Record<string, unknown> = {}): Promise<string> {
  const row = await prisma.healthFinding.create({
    data: {
      projectId,
      type: INDEX_TYPE,
      severity: 'warning',
      status,
      autoFixed: false,
      details: {
        title: INDEX_TITLE,
        description: TEMPLATE_DESCRIPTION,
        source: 'architecture_evolution',
        stage: 'growth',
        category: 'performance',
        effort: 'small',
        requiresApproval: false,
        sqlFix: TEMPLATE_SQL,
        ...extra,
      },
    },
    select: { id: true },
  })
  return row.id
}

beforeAll(async () => {
  ownerId = (
    await prisma.user.create({
      data: { email: `arch-catalog-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'arch' },
      select: { id: true },
    })
  ).id
  projectId = (await prisma.project.create({ data: { name: 'arch-review-catalog', userId: ownerId }, select: { id: true } })).id
  schema = `workspace_${projectId}`
  await sql(`CREATE SCHEMA "${schema}"`)
  // The template's own shape: fits.
  await sql(`CREATE TABLE ${q('orders')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, created_at timestamptz DEFAULT now())`)
  // Backenly's naming, which the template never matched: fits.
  await sql(`CREATE TABLE ${q('reviews')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "userId" text, "createdAt" timestamptz DEFAULT now())`)
  // Has both columns and already has the index: nothing to propose.
  await sql(`CREATE TABLE ${q('notes')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, created_at timestamptz DEFAULT now())`)
  await sql(`CREATE INDEX notes_by_user ON ${q('notes')} (user_id, created_at)`)
  // An owner and no creation time, and a creation time and no owner: the template's SQL failed on both.
  await sql(`CREATE TABLE ${q('settings')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, theme text)`)
  await sql(`CREATE TABLE ${q('events')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text, created_at timestamptz DEFAULT now())`)
  // An index on the owner alone is not one over the two.
  await sql(`CREATE TABLE ${q('posts')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), author_id uuid, created_at timestamptz DEFAULT now())`)
  await sql(`CREATE INDEX posts_by_author ON ${q('posts')} (author_id)`)
  // Fits, but is not one of the project's registered tables.
  await sql(`CREATE TABLE ${q('scratch')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, created_at timestamptz DEFAULT now())`)
}, 120_000)

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 120_000)

describe('the catalog read', () => {
  it('names the tables with an owner column and a creation time and no index over the two, by the names they use', async () => {
    expect(await ownedTablesWithoutTimelineIndex(projectId, REGISTERED)).toEqual([
      { table: 'orders', owner: 'user_id', created: 'created_at' },
      { table: 'posts', owner: 'author_id', created: 'created_at' },
      { table: 'reviews', owner: 'userId', created: 'createdAt' },
    ])
  })

  it('names none when the project has no registered table', async () => {
    expect(await ownedTablesWithoutTimelineIndex(projectId, [])).toEqual([])
  })
})

describe('what a scan records over a proposal the fixed template left open', () => {
  afterEach(async () => {
    await prisma.healthFinding.deleteMany({ where: { projectId } })
  })

  it('keeps the row and gives it the statement the catalog supports', async () => {
    const id = await templateRow()
    const timelines = await ownedTablesWithoutTimelineIndex(projectId, REGISTERED)

    await recordArchitectureEvolution(projectId, ownerId, growthScan(timelines))

    const rows = await proposals()
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(id)
    expect(rows[0].status).toBe('open')
    expect(rows[0].details.description).toContain('orders (user_id, created_at), posts (author_id, created_at), reviews (userId, createdAt)')
    expect(rows[0].details.sqlFix).toBe(timelineIndexSql(timelines))
    // What apply_migration makes of it: three indexes, on tables that exist.
    expect(parseMigration(rows[0].details.sqlFix).map((a) => `${a.tool} ${a.args.tableName}`)).toEqual([
      'create_index orders',
      'create_index posts',
      'create_index reviews',
    ])
    // The rest of what the row recorded is as it was.
    expect(rows[0].details.title).toBe(INDEX_TITLE)
    expect(rows[0].details.source).toBe('architecture_evolution')
  })

  it('does the same for one a person is being asked to approve', async () => {
    const id = await templateRow('pending_approval')
    const timelines = await ownedTablesWithoutTimelineIndex(projectId, REGISTERED)

    await recordArchitectureEvolution(projectId, ownerId, growthScan(timelines))

    const rows = await proposals()
    expect(rows.map((r) => [r.id, r.status])).toEqual([[id, 'pending_approval']])
    expect(rows[0].details.sqlFix).toBe(timelineIndexSql(timelines))
  })

  it('withdraws it when no table has both columns without the index', async () => {
    const id = await templateRow()

    await recordArchitectureEvolution(projectId, ownerId, growthScan([]))

    const rows = await proposals()
    expect(rows.map((r) => [r.id, r.status])).toEqual([[id, 'dismissed']])
    expect(rows[0].details.withdrawnBy).toBe('evolution_reaper')
  })

  it('leaves it as it stands when the catalog could not be read', async () => {
    const id = await templateRow()
    const before = (await proposals())[0]

    // A scan whose catalog read failed: no index step, and the type undecided.
    await recordArchitectureEvolution(projectId, ownerId, growthScan([], { undecidedTypes: [INDEX_TYPE] }))

    const rows = await proposals()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({ ...before, id })
  })

  it('leaves alone one the owner dismissed, and files no second one', async () => {
    const id = await templateRow('dismissed')
    const timelines = await ownedTablesWithoutTimelineIndex(projectId, REGISTERED)

    await recordArchitectureEvolution(projectId, ownerId, growthScan(timelines))

    const rows = await proposals()
    expect(rows.map((r) => [r.id, r.status])).toEqual([[id, 'dismissed']])
    expect(rows[0].details.sqlFix).toBe(TEMPLATE_SQL)
  })

  it('files a new proposal with the statement the catalog supports', async () => {
    const timelines = await ownedTablesWithoutTimelineIndex(projectId, REGISTERED)

    await recordArchitectureEvolution(projectId, ownerId, growthScan(timelines))

    const rows = await proposals()
    expect(rows.map((r) => [r.type, r.status])).toEqual([[INDEX_TYPE, 'open']])
    expect(rows[0].details.sqlFix).toBe(timelineIndexSql(timelines))
  })

  it('replaces the ALTER TABLE a table without rules was told to run with words', async () => {
    const type = archDebtType('no_rls', 'orders')
    const row = await prisma.healthFinding.create({
      data: {
        projectId,
        type,
        severity: 'warning',
        status: 'open',
        autoFixed: false,
        details: {
          title: 'Tech debt: no_rls on orders',
          description: `Enable RLS: ALTER TABLE "${schema}"."orders" ENABLE ROW LEVEL SECURITY;`,
          source: 'architecture_evolution',
          kind: 'no_rls',
          location: 'orders',
          autoFixable: false,
          sqlFix: `ALTER TABLE "${schema}"."orders" ENABLE ROW LEVEL SECURITY;`,
        },
      },
      select: { id: true },
    })

    await recordArchitectureEvolution(
      projectId,
      ownerId,
      growthScan([], {
        evidence: evidence({ hasRls: false }),
        migrationPlan: [],
        techDebt: [{ kind: 'no_rls', location: 'orders', impact: 'high', fix: noRlsFix('orders'), autoFixable: false }],
      }),
    )

    const rows = await proposals()
    expect(rows.map((r) => [r.id, r.type, r.status])).toEqual([[row.id, type, 'open']])
    expect(rows[0].details.description).toBe('No row-level security rule covers "orders". Ask your coding agent to add the rules with add_rls or set_rls.')
    expect(rows[0].details.sqlFix).toBeNull()
  })
})

// Last: it gives the tables their indexes, after which the read names none.
describe('the statements', () => {
  it('run in the project’s schema, after which there is nothing left to propose', async () => {
    const timelines = await ownedTablesWithoutTimelineIndex(projectId, REGISTERED)
    const statements = timelineIndexSql(timelines).split('\n')
    expect(statements).toHaveLength(3)

    // As a migration runs them: in the project's own schema, in a transaction.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL search_path = "${schema}"`)
      for (const statement of statements) await tx.$executeRawUnsafe(statement)
    })

    expect(await indexesOn('orders')).toContain('idx_orders_user_id_created_at')
    expect(await indexesOn('reviews')).toContain('idx_reviews_userid_createdat')
    expect(await indexesOn('posts')).toContain('idx_posts_author_id_created_at')
    expect(await ownedTablesWithoutTimelineIndex(projectId, REGISTERED)).toEqual([])
  }, 60_000)
})

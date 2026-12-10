/**
 * A TABLE A PERSON JUST REVIEWED IS NOT CHANGED BY BACKENDLY ON ITS OWN
 * ---------------------------------------------------------------------
 * Production, 2026-12-01: a teammate approved a branch merge that created
 * item_blackout_dates (change #157). 3.5 seconds later autonomy added an index
 * to it on its own (change #158), with no one approving it. The index was
 * sensible, but it was the next change to a table a person had just reviewed,
 * and nobody reviewed it. Its finding read "Sequential scan on
 * item_blackout_dates (no index)", naming no column, for a table of 0 rows.
 *
 * Now, for a day after a reviewed merge, what the repair loop would do to the
 * tables it changed waits for a person, with the reason on the finding. The
 * loop still repairs every other table on its own: the control below.
 *
 * Real loop, real catalog, real change ledger.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals'
import { randomUUID } from 'crypto'
import { PrismaClient } from '@prisma/client'
import { runReconcilerLive } from '@/lib/autonomy/reconciler'
import { reviewedMergesOf, MERGE_HOLD_MS } from '@/lib/authority/reviewed-merges'
import { summariseFinding } from '@/lib/core/finding-summaries'
import { dispatchTool } from '@/lib/ai/brain/tools'
import { holdsOf } from '@/lib/autonomy/finding-holds'

process.env.ENABLE_AUTONOMY_RECONCILER = 'true'
process.env.ENABLE_AUTONOMY_LIVE_EXECUTION = 'true'

const prisma = new PrismaClient()
const q = (sql: string) => prisma.$executeRawUnsafe(sql)

let userId: string
let planId: string
let projectId: string
let schema: string
let mergedAt: Date

async function indexed(table: string, column: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: number }>>(`
    SELECT count(*)::int AS n
      FROM pg_index i
      JOIN pg_class c     ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
     WHERE n.nspname = '${schema}' AND c.relname = '${table}' AND a.attname = '${column}'`)
  return rows[0].n > 0
}

const findingOf = async (table: string) =>
  (await prisma.healthFinding.findMany({ where: { projectId, type: 'missing_fk_index' } }))
    .find((f) => (f.details as any)?.tableName === table)

beforeAll(async () => {
  userId = randomUUID()
  await prisma.user.create({
    data: { id: userId, email: `merge-hold+${userId.slice(0, 8)}@backenly.test`, name: 'Adarsh CJ', password: 'not-a-real-hash' },
  })
  // The most permissive setting a plan allows, so only the merge holds a repair back.
  planId = (await prisma.plan.create({
    data: {
      name: `MERGE_HOLD_${userId.slice(0, 8)}`,
      priceCents: 0,
      autonomyScanIntervalMin: 1,
      autonomyMaxLevel: 'AGGRESSIVE',
      autonomyMaxActionsPerWindow: null,
    } as any,
  })).id
  await prisma.subscription.create({ data: { userId, planId, status: 'ACTIVE' } as any })
  projectId = randomUUID()
  schema = `workspace_${projectId}`
  await prisma.project.create({ data: { id: projectId, name: 'merge-hold', userId, autonomyLevel: 'AGGRESSIVE' } as any })
  await q(`CREATE SCHEMA "${schema}"`)
  // Two tables with an unindexed reference column each: one a reviewed merge
  // just created, one that no merge touched.
  for (const [table, column] of [['item_blackout_dates', 'item_id'], ['invoices', 'order_id']]) {
    await q(`CREATE TABLE "${schema}"."${table}" (id uuid PRIMARY KEY, ${column} uuid)`)
    await prisma.table.create({ data: { projectId, name: table, schema, description: 'fixture' } as any })
  }
  // The merge, as the ledger records one: approved by a person, its footprint
  // the table it created.
  mergedAt = (await prisma.backendChange.create({
    data: {
      projectId, seq: 1, kind: 'change', source: 'branch_merge', actorUserId: userId,
      title: 'Merge branch "owner-availability-blocks" (4 statements)', status: 'healthy',
      checkpoint: { database: { tables: [] } } as any,
      footprint: [{ kind: 'added', before: null, after: 'item_blackout_dates', details: [] }] as any,
    },
  })).createdAt
}, 180_000)

afterAll(async () => {
  await q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.healthFinding.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.auditLog.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.workspaceSchemaSnapshot.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.subscription.deleteMany({ where: { userId } }).catch(() => {})
  await prisma.plan.deleteMany({ where: { id: planId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
  await prisma.$disconnect()
}, 180_000)

describe('the repair loop, the minute after a reviewed merge', () => {
  beforeAll(async () => {
    await runReconcilerLive(projectId)
  }, 300_000)

  it('still repairs a table no merge touched on its own (control)', async () => {
    expect(await indexed('invoices', 'order_id')).toBe(true)
    expect((await findingOf('invoices'))?.status).toBe('auto_fixed')
  })

  it('changes nothing on the table the merge created', async () => {
    expect(await indexed('item_blackout_dates', 'item_id')).toBe(false)
  })

  it('puts that repair in front of a person, naming the merge and who approved it', async () => {
    const finding = await findingOf('item_blackout_dates')
    expect(finding?.status).toBe('pending_approval')
    const held = (finding?.details as any)?.heldByAuthority
    expect(held?.decision).toBe('PROPOSE_ONLY')
    const narrowing = (held?.narrowings ?? []).find((n: any) => n.code === 'recently_merged')
    expect(narrowing?.reason).toMatch(/^item_blackout_dates was changed by a merge Adarsh CJ approved \(change #1\) /)
  })

  it('names the column, and claims no scan it never measured', async () => {
    const finding = await findingOf('item_blackout_dates')
    const text = summariseFinding(finding!.type, finding!.details as any)
    expect(text).toContain('item_blackout_dates.item_id')
    expect(text).not.toMatch(/Sequential scan/)
  })

  // Hack Hour rehearsal on production, 2026-12-10: the agent's findings answer
  // listed the held repair with no status and no reason, so the agent polled for
  // three minutes and reported that Backenly did not repair the table and "may
  // be set to report only". The Autonomy page had the reason all along.
  describe("the agent's findings answer, the minute after a reviewed merge", () => {
    const listed = async () => {
      const res = await dispatchTool('list_findings', {}, { projectId })
      return { summary: res.summary, rows: ((res.data as any)?.findings ?? []) as any[] }
    }

    it('says the repair waits for a person, why, and until when', async () => {
      const { summary, rows } = await listed()
      const row = rows.find((r) => r.target === 'item_blackout_dates.item_id')
      expect(row?.status).toBe('pending_approval')
      expect(row?.hold?.why).toMatch(
        /^item_blackout_dates was changed by a merge Adarsh CJ approved \(change #1\) .+ For a day after a reviewed merge, a change Backenly would make to its tables waits for a person/,
      )
      const until = new Date(mergedAt.getTime() + MERGE_HOLD_MS)
      expect(row?.hold?.until).toBe(until.toISOString())
      expect(summary).toContain(`waits for a person until ${until.toISOString().slice(0, 16).replace('T', ' ')} UTC | item_blackout_dates.item_id`)
    })

    it('says when that day is over, with no time already past', async () => {
      const finding = await findingOf('item_blackout_dates')
      const dayLater = new Date(mergedAt.getTime() + MERGE_HOLD_MS + 60_000)
      const hold = (await holdsOf(projectId, [finding!], dayLater)).get(finding!.id)
      expect(hold?.why).toMatch(/^A reviewed merge changed item_blackout_dates, .+ That day is over, so the merge no longer holds this change\.$/)
      expect(hold?.until).toBeUndefined()
    })

    it('puts no hold on a finding nothing holds', async () => {
      const open = await prisma.healthFinding.create({
        data: { projectId, type: 'function_integration_missing', severity: 'warning', status: 'open', details: { tableName: 'invoices' } },
      })
      const { rows } = await listed()
      const row = rows.find((r) => r.id === open.id)
      expect(row?.status).toBe('open')
      expect(row).not.toHaveProperty('hold')
    })
  })
})

describe('which merges hold a table', () => {
  it('a merge holds only the tables it left changed, for a day', async () => {
    expect(await reviewedMergesOf(projectId, 'item_blackout_dates', mergedAt)).toEqual([
      { seq: 1, approvedBy: 'Adarsh CJ', minutesBefore: 0, at: mergedAt.toISOString() },
    ])
    expect(await reviewedMergesOf(projectId, 'invoices', mergedAt)).toEqual([])
    const dayLater = new Date(mergedAt.getTime() + MERGE_HOLD_MS + 60_000)
    expect(await reviewedMergesOf(projectId, 'item_blackout_dates', dayLater)).toEqual([])
  })

  it('a merge that left nothing on production holds nothing', async () => {
    await prisma.backendChange.create({
      data: {
        projectId, seq: 2, kind: 'change', source: 'branch_merge', actorUserId: userId,
        title: 'Merge branch "nope" (1 statement)', status: 'failed',
        checkpoint: { database: { tables: [] } } as any,
        footprint: [{ kind: 'added', before: null, after: 'invoices', details: [] }] as any,
      },
    })
    expect(await reviewedMergesOf(projectId, 'invoices')).toEqual([])
  })

  it("Backenly's own changes do not hold anything", async () => {
    await prisma.backendChange.create({
      data: {
        projectId, seq: 3, kind: 'change', source: 'autonomy', title: 'Index invoices.order_id', status: 'healthy',
        checkpoint: { database: { tables: [] } } as any,
        footprint: [{ kind: 'modified', before: 'invoices', after: 'invoices', details: ['+ index'] }] as any,
      },
    })
    expect(await reviewedMergesOf(projectId, 'invoices')).toEqual([])
  })
})

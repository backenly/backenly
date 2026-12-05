/**
 * WHAT A PERSON DECIDED ABOUT A FINDING HOLDS ON THE NEXT SCAN
 * ============================================================
 * Two decisions came undone by themselves:
 *   - a dismissed finding: the next scan looked for open findings only, found
 *     none, and filed it again with a fresh time, which was then emailed as new,
 *     and the repair loop minted it again;
 *   - an undone fix: the next scan saw the problem back, counted the fix the
 *     person had just undone as a fix that failed to hold, and escalated it to
 *     a critical saying "Backenly fixed this before and it came back".
 *
 * Real schema, real observer, real repair loop entry point (ensureFinding).
 */
import { PrismaClient } from '@prisma/client'
import { randomUUID } from 'crypto'
import { runObserverForProject } from '@/lib/services/workspace-observer'
import { ensureFinding } from '@/lib/autonomy/reconciler'
import { dismissFinding } from '@/lib/ai/approval-manager'

const prisma = new PrismaClient()
const q = (sql: string) => prisma.$executeRawUnsafe(sql)

let userId: string
let projectId: string
let schema: string

beforeAll(async () => {
  userId = randomUUID()
  projectId = randomUUID()
  schema = `workspace_${projectId}`
  await prisma.user.create({
    data: { id: userId, email: `decisions+${userId.slice(0, 8)}@backenly.test`, name: 'decisions hold', password: 'x' },
  })
  await prisma.project.create({ data: { id: projectId, name: 'decisions-hold', userId } })
  await q(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
  await q(`CREATE TABLE "${schema}"."orders" (id uuid PRIMARY KEY)`)
  await q(`CREATE TABLE "${schema}"."line_items" (id uuid PRIMARY KEY, order_id uuid)`)
  for (const name of ['orders', 'line_items']) {
    await prisma.table.create({ data: { projectId, name, schema, description: 'fixture' } })
  }
}, 120_000)

afterAll(async () => {
  await q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.correctionEvent.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.healthFinding.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.auditLog.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.workspaceSchemaSnapshot.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
  await prisma.$disconnect()
}, 120_000)

const onOrderId = (f: { details: unknown }) =>
  (f.details as any)?.tableName === 'line_items' && (f.details as any)?.columnName === 'order_id'
const findings = async (type: string) =>
  (await prisma.healthFinding.findMany({ where: { projectId, type }, orderBy: { detectedAt: 'asc' } })).filter(onOrderId)

describe('a dismissed finding', () => {
  it('stays dismissed when the next scan finds it again', async () => {
    await runObserverForProject(projectId)
    const [first] = await findings('missing_fk_index')
    expect(first?.status).toBe('open')

    // Dismissed in the Review Queue, by a person.
    await dismissFinding(projectId, first.id, userId)
    await runObserverForProject(projectId)

    const after = await findings('missing_fk_index')
    expect(after.map((f) => f.status)).toEqual(['dismissed'])
    expect((after[0].details as any).dismissedBy).toBe(userId)
  }, 120_000)

  it('is not minted again by the repair loop', async () => {
    const result = await ensureFinding(projectId, {
      invariantId: 'relationships_are_indexed',
      type: 'missing_fk_index',
      severity: 'info',
      tier: 0,
      details: { tableName: 'line_items', columnName: 'order_id' },
    } as any)
    expect(result).toEqual({ findingId: null, skip: 'dismissed_by_person' })
    expect((await findings('missing_fk_index')).map((f) => f.status)).toEqual(['dismissed'])
  }, 60_000)

  it('is raised again when it is worse than when it was dismissed, saying so', async () => {
    // A person dismissed the missing relation while it was only advice.
    await runObserverForProject(projectId)
    const [fk] = await findings('missing_fk')
    expect(fk).toBeDefined()
    await prisma.healthFinding.update({ where: { id: fk.id }, data: { severity: 'info' } })
    await dismissFinding(projectId, fk.id, userId)

    // Found again as a warning: worse than what was dismissed.
    await runObserverForProject(projectId)
    const again = (await findings('missing_fk')).filter((f) => f.status !== 'dismissed')
    expect(again).toHaveLength(1)
    expect(again[0].severity).toBe('warning')
    expect(typeof (again[0].details as any).previouslyDismissedAt).toBe('string')
  }, 120_000)
})

describe('a dismissal made before dismissals were stamped', () => {
  // The Review Queue's dismiss stamped nothing before this release, and the
  // console's nothing before 2026-10-11. Those rows are a person's decision too.
  const onPayments = (f: { details: unknown }) =>
    (f.details as any)?.tableName === 'payments' && (f.details as any)?.columnName === 'order_id'

  it('stays dismissed: the finding is not filed again', async () => {
    await q(`CREATE TABLE "${schema}"."payments" (id uuid PRIMARY KEY, order_id uuid)`)
    await prisma.table.create({ data: { projectId, name: 'payments', schema, description: 'fixture' } })
    await prisma.healthFinding.create({
      data: {
        projectId, type: 'missing_fk_index', severity: 'info', status: 'dismissed', autoFixed: false,
        details: { tableName: 'payments', columnName: 'order_id' },
      },
    })

    await runObserverForProject(projectId)

    const rows = (await prisma.healthFinding.findMany({ where: { projectId, type: 'missing_fk_index' } })).filter(onPayments)
    expect(rows.map((f) => f.status)).toEqual(['dismissed'])
  }, 120_000)

  it('does not hold back what Backenly withdrew itself when the problem is back', async () => {
    // Only the withdrawn row: the scan above filed this one as well.
    await prisma.healthFinding.deleteMany({
      where: { projectId, type: 'missing_fk', details: { path: ['tableName'], equals: 'payments' } },
    })
    await prisma.healthFinding.create({
      data: {
        projectId, type: 'missing_fk', severity: 'warning', status: 'dismissed', autoFixed: false,
        details: { tableName: 'payments', columnName: 'order_id', withdrawnBy: 'fk_reaper', withdrawnAt: new Date(0).toISOString() },
      },
    })

    await runObserverForProject(projectId)

    const live = (await prisma.healthFinding.findMany({ where: { projectId, type: 'missing_fk', status: { in: ['open', 'pending_approval'] } } })).filter(onPayments)
    expect(live).toHaveLength(1)
  }, 120_000)
})

describe('a fix a person undid', () => {
  /** A fix recorded as the approve route records one, for the FK finding. */
  async function recordedFix(findingId: string | null, kind: 'AI_SELF_CORRECT' | 'POST_EXEC_FIX') {
    await prisma.correctionEvent.create({
      data: {
        projectId,
        originalActionType: 'missing_fk',
        correctionType: kind,
        correctionDetail: {
          findingType: 'missing_fk',
          severity: 'warning',
          status: 'auto_fixed',
          details: { tableName: 'line_items', columnName: 'order_id' },
          resolution: 'Added FK constraint',
          automatic: kind === 'AI_SELF_CORRECT',
          ...(findingId ? { findingId } : {}),
        } as any,
        domain: 'schema',
      },
    })
  }

  async function liveFk() {
    const live = (await findings('missing_fk')).filter((f) => f.status === 'open' || f.status === 'pending_approval')
    expect(live).toHaveLength(1)
    return live[0]
  }

  it('is not escalated as a fix that did not hold', async () => {
    const fk = await liveFk()
    await prisma.correctionEvent.deleteMany({ where: { projectId } })
    // The person approved the fix, then undid it: the finding is open again
    // and carries the undo (as POST /health/approve DELETE leaves it).
    await recordedFix(fk.id, 'POST_EXEC_FIX')
    await prisma.healthFinding.update({
      where: { id: fk.id },
      data: { status: 'open', severity: 'warning', details: { ...(fk.details as any), rolledBackAt: new Date().toISOString(), rolledBackBy: userId } },
    })

    await runObserverForProject(projectId)

    const after = await prisma.healthFinding.findUniqueOrThrow({ where: { id: fk.id } })
    expect(after.severity).toBe('warning')
    expect((after.details as any).escalated).toBeUndefined()
  }, 120_000)

  it('is not escalated either when the fix was recorded before fixes named their finding', async () => {
    const fk = await liveFk()
    await prisma.correctionEvent.deleteMany({ where: { projectId } })
    await recordedFix(null, 'POST_EXEC_FIX')
    await prisma.healthFinding.update({
      where: { id: fk.id },
      data: { severity: 'warning', details: { ...(fk.details as any), rolledBackAt: new Date(Date.now() + 1000).toISOString() } },
    })

    await runObserverForProject(projectId)

    const after = await prisma.healthFinding.findUniqueOrThrow({ where: { id: fk.id } })
    expect(after.severity).toBe('warning')
    expect((after.details as any).escalated).toBeUndefined()
  }, 120_000)

  it('still escalates a fix nobody undid, saying who made it', async () => {
    const fk = await liveFk()
    await prisma.correctionEvent.deleteMany({ where: { projectId } })
    const { rolledBackAt: _undo, rolledBackBy: _by, ...details } = fk.details as any
    await prisma.healthFinding.update({ where: { id: fk.id }, data: { severity: 'warning', details } })
    await recordedFix(fk.id, 'POST_EXEC_FIX')

    await runObserverForProject(projectId)

    const after = await prisma.healthFinding.findUniqueOrThrow({ where: { id: fk.id } })
    expect(after.severity).toBe('critical')
    expect((after.details as any).escalationReason).toBe(
      'This was fixed before, with your approval, and it came back, so it is waiting for you rather than being fixed again.',
    )
  }, 120_000)
})

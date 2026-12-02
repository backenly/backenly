/**
 * The agent's monitoring briefing names what can actually be restored.
 *
 * Production, 2026-12-01: get_pending_incidents said "Latest restore point:
 * v48 (16 tables, …)" for a project whose Deploy page listed v1 to v3 and
 * 12 tables. The number was the internal schema-snapshot counter, taken
 * around every migration, drift check and repair; its table count includes
 * Backenly's own tables; and neither restore a person can approve uses it.
 * Now the briefing names the latest published version, from the same
 * authority as the Deploy page, and the latest governed change, whose
 * checkpoint revert_change restores.
 *
 * Real rows in a real database: published versions, governed changes, and an
 * internal snapshot that must no longer be named.
 */
import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { dispatchTool } from '@/lib/ai/brain/tools'

let ownerId: string
let projectId: string
const originalEdition = process.env.BACKENLY_EDITION

const briefing = async (): Promise<string> => {
  const out = await dispatchTool('get_pending_incidents' as any, {}, { projectId, userId: ownerId, createdThisTurn: new Set<string>() } as any)
  expect(out.ok).toBe(true)
  return out.summary
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  const email = `briefing-restore-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'Briefing restore points' } })).id
  projectId = (await prisma.project.create({ data: { name: 'briefing-restore-points', userId: ownerId }, select: { id: true } })).id
}, 60_000)

afterAll(async () => {
  await prisma.workspaceSchemaSnapshot.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.deployment.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  process.env.BACKENLY_EDITION = originalEdition
}, 60_000)

describe('the briefing on a project with nothing to restore', () => {
  it('says nothing about restore points', async () => {
    expect(await briefing()).not.toMatch(/restore/i)
  })
})

describe('the briefing on a project with published versions and changes', () => {
  beforeAll(async () => {
    for (const [version, day] of [[1, 4], [2, 17], [3, 18]] as const) {
      await prisma.deployment.create({
        data: {
          projectId, provider: 'backenly', environment: 'live', status: 'live', version,
          changeSummary: `v${version}`, completedAt: new Date(Date.UTC(2026, 10, day, 9)),
        },
      })
    }
    // A published version that failed is not one: the Deploy page does not list it.
    await prisma.deployment.create({ data: { projectId, provider: 'backenly', environment: 'live', status: 'failed', version: 4 } })
    for (const seq of [1, 2]) {
      await prisma.backendChange.create({
        data: {
          projectId, seq, kind: 'change', source: 'dashboard', title: `change ${seq}`, status: 'healthy',
          checkpoint: { database: { tables: [] } } as any, createdAt: new Date(Date.UTC(2026, 11, seq, 12)),
        },
      })
    }
    // The internal snapshot counter, far ahead of the published versions.
    await prisma.workspaceSchemaSnapshot.create({
      data: { projectId, versionNum: 48, trigger: 'post_migration', tables: [] as any, rawDdl: '', tableCount: 16, columnCount: 80 },
    })
  }, 60_000)

  it('names the latest published version the Deploy page lists, and how to restore one', async () => {
    const text = await briefing()
    expect(text).toContain('v3 is the latest published version (2026-11-18)')
    expect(text).toContain('deploy { action: "rollback", version }')
  })

  it('names the latest governed change, and how to restore the state before one', async () => {
    const text = await briefing()
    expect(text).toContain('change #2 (2026-12-02) is the latest')
    expect(text).toContain('deploy { action: "revert_change", changeId }')
  })

  it('never names the internal snapshot counter, or its count of tables, as a restore point', async () => {
    const text = await briefing()
    expect(text).not.toMatch(/v48|16 tables|Latest restore point/)
  })
})

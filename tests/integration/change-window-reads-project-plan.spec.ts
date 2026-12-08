/**
 * A PROJECT'S RESTORE WINDOW IS ITS OWN PLAN'S, AND AN UNREADABLE PLAN DELETES NOTHING
 * ===================================================================================
 * How long a restore point and its kept data last is the plan's log retention
 * (lib/changes/policy.ts). It was read from the plan of the person who created
 * the project, whose own organization is another account, and any error read
 * as 7 days. A Pro team's project then showed "Restorable for 7 days", refused
 * older restores, and had its kept tables dropped at 14 days instead of 37.
 *
 *   - the window is the plan of the account the project bills to, as deploy
 *     rollback reads it (lib/deployment/rollback.ts);
 *   - when that plan cannot be read, the purge keeps every vault and no
 *     restore is refused for its age.
 *
 * Real database: the organization, the project, its change record and its
 * vault schema are real. The plan provider is the one stand-in, because plans
 * live in Backenly Cloud's private overlay.
 */

const mockPlans: Record<string, number> = {}
let mockPlanFails = false
jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return {
    ...actual,
    cloudEntitlements: async (account: string) => {
      if (mockPlanFails) throw new Error('the billing database did not answer')
      return { ...selfHostedEntitlements(), planName: 'PLAN', logRetentionDays: mockPlans[account] ?? 7 }
    },
    // A person's own account is their personal organization, a different
    // account from the team organization the project belongs to.
    accountOfUser: async (userId: string) => `personal-${userId}`,
  }
})

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { vaultSchemaName } from '@/lib/changes/names'
import { rollbackWindowDays } from '@/lib/changes/policy'
import { purgeExpiredVaults } from '@/lib/changes/retention'
import { availabilityOf } from '@/lib/changes/recovery'

const DAY = 24 * 60 * 60 * 1000
const originalEdition = process.env.BACKENLY_EDITION

let ownerId = ''
let orgId = ''
let projectId = ''

const schemaExists = async (name: string) =>
  (await prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1`, name))[0].n > 0

/** A change, made `daysAgo` days ago, that kept data in a vault schema of its own. */
async function keptData(daysAgo: number): Promise<string> {
  const last = await prisma.backendChange.findFirst({ where: { projectId }, orderBy: { seq: 'desc' }, select: { seq: true } })
  const seq = (last?.seq ?? 0) + 1
  const vault = vaultSchemaName(projectId, seq)
  await prisma.backendChange.create({
    data: {
      projectId, seq, kind: 'change', source: 'dashboard', title: 'drop a table', status: 'healthy',
      checkpoint: { database: {} } as any, completedAt: new Date(),
      createdAt: new Date(Date.now() - daysAgo * DAY),
      preserved: { vault, entries: [] } as any,
    },
  })
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${vault}"`)
  return vault
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  const tag = crypto.randomBytes(6).toString('hex')
  ownerId = (await prisma.user.create({ data: { email: `window-${tag}@example.test`, password: 'x', name: 'Window Owner' } })).id
  orgId = (await prisma.organization.create({ data: { name: `Team ${tag}`, ownerId } })).id
  projectId = (await prisma.project.create({ data: { name: 'team-project', userId: ownerId, organizationId: orgId } })).id
  // The team is on Pro (30 days); the person's own organization is on Free.
  mockPlans[orgId] = 30
  mockPlans[`personal-${ownerId}`] = 7
}, 60_000)

afterEach(() => {
  mockPlanFails = false
})

afterAll(async () => {
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(
    `SELECT nspname FROM pg_namespace WHERE nspname LIKE $1`,
    `workspace_${projectId}_r%`,
  ).catch(() => [])
  for (const v of vaults) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (orgId) await prisma.organization.delete({ where: { id: orgId } }).catch(() => {})
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  process.env.BACKENLY_EDITION = originalEdition
})

describe("the window is the plan the project bills to", () => {
  it("reads the team organization's plan, not its creator's own", async () => {
    expect(await rollbackWindowDays(projectId)).toBe(30)
  })

  it('keeps kept data for the team plan’s window and grace week, then drops it', async () => {
    const recent = await keptData(20) // past 7 + 7, inside 30 + 7
    const old = await keptData(38) // past 30 + 7
    const pass = await purgeExpiredVaults(projectId)
    expect(await schemaExists(recent)).toBe(true)
    expect(await schemaExists(old)).toBe(false)
    expect(pass.purged).toEqual([old])
  })
})

describe('a plan that cannot be read deletes nothing and refuses nothing', () => {
  it('knows no window rather than guessing a short one', async () => {
    mockPlanFails = true
    expect(await rollbackWindowDays(projectId)).toBeNull()
  })

  it('keeps every vault while the plan cannot be read', async () => {
    const vault = await keptData(60)
    mockPlanFails = true
    const pass = await purgeExpiredVaults(projectId)
    expect(pass.purged).toEqual([])
    expect(await schemaExists(vault)).toBe(true)
  })

  it('does not refuse a restore for its age when the window is not known', () => {
    const availability = availabilityOf(
      {
        kind: 'change',
        status: 'healthy',
        footprint: [{ kind: 'table', name: 'orders', action: 'dropped' }] as any,
        createdAt: new Date(Date.now() - 400 * DAY),
        intact: true,
      } as any,
      null,
    )
    expect(availability).toEqual({ available: true })
  })
})

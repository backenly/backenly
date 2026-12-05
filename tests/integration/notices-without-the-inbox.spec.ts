/**
 * REPEAT NOTICES ARE HELD BACK WHATEVER CHANNELS THE OWNER CHOSE
 * ==============================================================
 * Two notices are meant to go out once: "AI credits running low" once a month,
 * and "your agent is waiting for your approval" once per burst of parked calls.
 * Both decided "already sent" by looking for the in-app notice. With "In app"
 * unticked for the type there never was one, so every AI turn past 80% sent
 * another credits email, and every parked call its own approval email.
 * Deleting the in-app credits notice re-armed the email too.
 *
 * Real database: the owner, the project, the preferences, the approval rows,
 * the ledger rows and the notices are real. Only the mail transport is
 * replaced, to count what would have been sent.
 */
const mockSendMail = jest.fn(async () => ({}))
jest.mock('@/lib/email/smtp-transport', () => {
  const actual = jest.requireActual('@/lib/email/smtp-transport')
  return { ...actual, buildEnvSmtpTransport: () => ({ sendMail: mockSendMail }) }
})

import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { checkAndNotifyCreditsLow, CREDITS_LOW_AXIS } from '@/lib/notifications/platform'
import { createApprovalRequest } from '@/lib/mcp/approvals'
import { resetSingleTenantCache } from '@/lib/edition/single-tenant/project-resolver'

const originalEdition = process.env.BACKENLY_EDITION
const users: string[] = []

async function owner(prefs: Array<{ type: string; inAppEnabled: boolean; emailEnabled: boolean }>) {
  const id = (await prisma.user.create({ data: { email: `inbox-${randomUUID()}@test.invalid`, name: 'Inbox Test' } })).id
  users.push(id)
  for (const p of prefs) await prisma.notificationPreference.create({ data: { userId: id, ...p } })
  return id
}

/** Emails addressed to one person, from the transport's calls. */
const mailsTo = async (userId: string) => {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } })
  return mockSendMail.mock.calls.filter((c: any[]) => c[0]?.to === user.email)
}

beforeAll(() => {
  process.env.BACKENLY_EDITION = 'cloud'
  resetSingleTenantCache()
})

afterAll(async () => {
  await prisma.$executeRaw`DELETE FROM "usage_alerts" WHERE "billingAccountId" = ANY(${users}::text[])`
  await prisma.project.deleteMany({ where: { userId: { in: users } } })
  await prisma.user.deleteMany({ where: { id: { in: users } } })
  process.env.BACKENLY_EDITION = originalEdition
  resetSingleTenantCache()
})

describe('AI credits running low', () => {
  it('emails once a month when in-app notices are off for it', async () => {
    const userId = await owner([{ type: 'credits_low', inAppEnabled: false, emailEnabled: true }])
    await checkAndNotifyCreditsLow(userId, '2026-12', 82, 100)
    await checkAndNotifyCreditsLow(userId, '2026-12', 85, 100)
    await checkAndNotifyCreditsLow(userId, '2026-12', 91, 100)
    expect(await mailsTo(userId)).toHaveLength(1)
    expect(await prisma.platformNotification.count({ where: { userId } })).toBe(0)
  })

  it('does not email again after the in-app notice is deleted', async () => {
    const userId = await owner([])
    await checkAndNotifyCreditsLow(userId, '2026-12', 82, 100)
    await prisma.platformNotification.deleteMany({ where: { userId } })
    await checkAndNotifyCreditsLow(userId, '2026-12', 88, 100)
    expect(await mailsTo(userId)).toHaveLength(1)
  })

  it('sends again in a new month, and nothing below 80%', async () => {
    const userId = await owner([{ type: 'credits_low', inAppEnabled: false, emailEnabled: true }])
    await checkAndNotifyCreditsLow(userId, '2026-12', 79, 100)
    expect(await mailsTo(userId)).toHaveLength(0)
    await checkAndNotifyCreditsLow(userId, '2026-12', 80, 100)
    await checkAndNotifyCreditsLow(userId, '2027-01', 80, 100)
    expect(await mailsTo(userId)).toHaveLength(2)
    const recorded = await prisma.usageAlert.findMany({ where: { billingAccountId: userId, axis: CREDITS_LOW_AXIS } })
    expect(recorded.map((r) => r.period).sort()).toEqual(['2026-12', '2027-01'])
  })
})

describe('your agent is waiting for your approval', () => {
  it('emails once for a burst of parked calls when in-app notices are off for it', async () => {
    const userId = await owner([{ type: 'approval_requested', inAppEnabled: false, emailEnabled: true }])
    const projectId = (await prisma.project.create({ data: { name: 'shop', userId }, select: { id: true } })).id
    for (const target of ['carts_a', 'carts_b', 'carts_c']) {
      await createApprovalRequest({
        projectId,
        userId,
        message: `drop ${target}`,
        danger: { tool: 'drop_table', target, rowCount: 1, reversible: false },
        toolArgs: { tableName: target },
      })
    }
    // The notice is sent without holding the agent's answer.
    for (let i = 0; i < 30 && (await mailsTo(userId)).length === 0; i++) await new Promise((r) => setTimeout(r, 100))
    await new Promise((r) => setTimeout(r, 1_000))
    expect(await mailsTo(userId)).toHaveLength(1)
  }, 60_000)
})

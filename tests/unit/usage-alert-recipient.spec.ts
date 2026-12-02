/**
 * A usage alert goes to the person an account's notices go to.
 *
 * Alerts were created with the billing account as the recipient. For a
 * personal account that is the person; for an organization it is the
 * organization's id, which no user has, so the owner of an organization
 * never heard that its database was nearly full. They now go to
 * `accountOwner` (lib/entitlements), as the AI-credit warning already did,
 * and name the organization so its owner knows whose usage it is.
 */

const mockQueryRaw = jest.fn()
const mockOrgFind = jest.fn()
jest.mock('@/lib/db/prisma', () => ({
  prisma: {
    $queryRaw: (...a: unknown[]) => mockQueryRaw(...a),
    organization: { findUnique: (...a: unknown[]) => mockOrgFind(...a) },
  },
}))

const mockOwner = jest.fn()
jest.mock('@/lib/entitlements', () => ({
  accountOwner: (...a: unknown[]) => mockOwner(...a),
}))

const mockNotify = jest.fn(async () => {})
jest.mock('@/lib/notifications/platform', () => ({
  createPlatformNotification: (...a: unknown[]) => (mockNotify as any)(...a),
}))

import { recordQuotaWarning } from '@/lib/usage/alerts'

beforeEach(() => {
  jest.clearAllMocks()
  // The level is new for this account and period, so it is sent.
  mockQueryRaw.mockResolvedValue([{ level: '80' }])
})

it("sends an organization's alert to its owner and names the organization", async () => {
  mockOwner.mockResolvedValue('user-owner')
  mockOrgFind.mockResolvedValue({ name: 'Orbit Labs' })

  await expect(recordQuotaWarning('org-1', 'realtime_connections', 85, 100, '2026-12')).resolves.toBe(true)

  expect(mockOwner).toHaveBeenCalledWith('org-1')
  expect(mockNotify).toHaveBeenCalledTimes(1)
  const [notice] = mockNotify.mock.calls[0] as any[]
  expect(notice.userId).toBe('user-owner')
  expect(notice.type).toBe('usage_limit')
  expect(notice.metadata).toMatchObject({ organization: 'Orbit Labs', billingAccountId: 'org-1', level: '80' })
  expect(notice.body).toContain('December 2026')
})

it("sends a personal account's alert to the account itself, naming no organization", async () => {
  mockOwner.mockResolvedValue('user-1')

  await recordQuotaWarning('user-1', 'realtime_connections', 90, 100, '2026-12')

  expect(mockOrgFind).not.toHaveBeenCalled()
  const [notice] = mockNotify.mock.calls[0] as any[]
  expect(notice.userId).toBe('user-1')
  expect(notice.metadata.organization).toBeUndefined()
})

it('sends nothing for an account that has no owner any more', async () => {
  mockOwner.mockResolvedValue(null)

  await recordQuotaWarning('org-gone', 'realtime_connections', 90, 100, '2026-12')

  expect(mockNotify).not.toHaveBeenCalled()
})

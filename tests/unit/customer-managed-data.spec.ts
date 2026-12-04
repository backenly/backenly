/**
 * What the v1 table routes answer on a project by its security mode
 * (lib/api/v1/customer-managed-data.ts). The routes themselves, against a real
 * Postgres, are tests/integration/legacy-data-routes-customer-managed.spec.ts.
 */

const mockMode: { value: string } = { value: 'managed' }
jest.mock('@/lib/security/security-mode', () => ({
  securityModeOrUnknown: jest.fn(async () => mockMode.value),
}))

import { legacyDataRefusal, SECURITY_MODE_UNREADABLE, USE_REST_API } from '@/lib/api/v1/customer-managed-data'

const PROJECT = '11111111-2222-4333-8444-555555555555'

describe('legacyDataRefusal', () => {
  it('lets a project whose security Backenly manages be served', async () => {
    mockMode.value = 'managed'
    expect(await legacyDataRefusal(PROJECT, false)).toBeNull()
  })

  it('refuses any key but a service-role one on a project whose migrations manage its security, naming the REST API', async () => {
    mockMode.value = 'customer'
    const refusal = await legacyDataRefusal(PROJECT, false)
    expect(refusal).toMatchObject({ status: 403, code: USE_REST_API })
    expect(refusal!.message).toContain(`/api/v2/${PROJECT}/`)
    expect(await legacyDataRefusal(PROJECT, true)).toBeNull()
  })

  it('answers 503, never the data, while the mode cannot be read', async () => {
    mockMode.value = 'unknown'
    expect(await legacyDataRefusal(PROJECT, false)).toMatchObject({ status: 503, code: SECURITY_MODE_UNREADABLE })
    // A server's key is not asked about the mode at all.
    expect(await legacyDataRefusal(PROJECT, true)).toBeNull()
  })
})

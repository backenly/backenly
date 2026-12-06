/**
 * What the v1 table routes answer on a project by its security mode and by a
 * table's row-level security (lib/api/v1/customer-managed-data.ts). The routes
 * themselves, against a real Postgres, are
 * tests/integration/legacy-data-routes-customer-managed.spec.ts; how the
 * request path reuses the mode it reads is security-mode-for-request.spec.ts.
 */

const mockMode: { value: string } = { value: 'managed' }
const mockTable: { rows: Array<{ on: boolean; forced: boolean }>; reads: number; fail: boolean } = { rows: [], reads: 0, fail: false }

jest.mock('@/lib/security/security-mode', () => ({
  securityModeForRequest: jest.fn(async () => mockMode.value),
}))
jest.mock('@/lib/data-plane/regional', () => ({
  workspaceRawClient: jest.fn(async () => ({
    $queryRaw: jest.fn(async () => {
      mockTable.reads += 1
      if (mockTable.fail) throw new Error('connection refused')
      return mockTable.rows
    }),
  })),
}))

import {
  clearTableSecurityCache,
  legacyDataRefusal,
  ROW_SECURITY_NOT_FORCED,
  SECURITY_MODE_UNREADABLE,
  TABLE_SECURITY_UNREADABLE,
  unforcedTableRefusal,
  unforcedTablesRefusal,
  USE_REST_API,
} from '@/lib/api/v1/customer-managed-data'

const PROJECT = '11111111-2222-4333-8444-555555555555'

beforeEach(() => {
  clearTableSecurityCache()
  mockTable.rows = []
  mockTable.reads = 0
  mockTable.fail = false
})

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

describe('unforcedTableRefusal', () => {
  it('serves a table that forces row-level security, one without it, and a missing one', async () => {
    mockTable.rows = [{ on: true, forced: true }]
    expect(await unforcedTableRefusal(PROJECT, false, 'forced')).toBeNull()
    mockTable.rows = [{ on: false, forced: false }]
    expect(await unforcedTableRefusal(PROJECT, false, 'open')).toBeNull()
    mockTable.rows = []
    expect(await unforcedTableRefusal(PROJECT, false, 'missing')).toBeNull()
  })

  it('refuses a table whose row-level security is on but not forced, except to a service-role key', async () => {
    mockTable.rows = [{ on: true, forced: false }]
    const refusal = await unforcedTableRefusal(PROJECT, false, 'notes')
    expect(refusal).toMatchObject({ status: 403, code: ROW_SECURITY_NOT_FORCED })
    expect(refusal!.message).toContain('FORCE ROW LEVEL SECURITY')
    const reads = mockTable.reads
    expect(await unforcedTableRefusal(PROJECT, true, 'notes')).toBeNull()
    expect(mockTable.reads).toBe(reads)
  })

  it('reads a table once in five seconds, and never keeps a failed read', async () => {
    mockTable.rows = [{ on: true, forced: true }]
    await unforcedTableRefusal(PROJECT, false, 'notes')
    await unforcedTableRefusal(PROJECT, false, 'notes')
    expect(mockTable.reads).toBe(1)
    clearTableSecurityCache()
    mockTable.fail = true
    expect(await unforcedTableRefusal(PROJECT, false, 'notes')).toMatchObject({ status: 503, code: TABLE_SECURITY_UNREADABLE })
    mockTable.fail = false
    expect(await unforcedTableRefusal(PROJECT, false, 'notes')).toBeNull()
    expect(mockTable.reads).toBe(3)
  })

  it('refuses a route that touches several tables at the first one that does not force it', async () => {
    mockTable.rows = [{ on: true, forced: false }]
    const refusal = await unforcedTablesRefusal(PROJECT, false, ['orders', 'products'])
    expect(refusal).toMatchObject({ code: ROW_SECURITY_NOT_FORCED })
    expect(refusal!.message).toContain('"orders"')
    expect(await unforcedTablesRefusal(PROJECT, true, ['orders'])).toBeNull()
  })
})

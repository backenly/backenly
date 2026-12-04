/**
 * The project's security mode as the v1 table routes read it on every request
 * (securityModeForRequest, lib/security/security-mode.ts): read once per
 * project in ten seconds, one read shared by requests that arrive together, a
 * request waiting two seconds at most, the last definite answer standing in
 * while the platform database fails or does not answer (a customer-managed one
 * for ten minutes, a managed one for one), and 'unknown' after that. A failed
 * read is never kept, nor one that began before a switch; a read still out
 * after ten seconds is replaced.
 */

const mockRow: { mode: string | null; fail: boolean; reads: number; hold: boolean; release: null | (() => void) } = {
  mode: 'managed',
  fail: false,
  reads: 0,
  hold: false,
  release: null,
}

jest.mock('@/lib/db/prisma', () => ({
  prisma: {
    project: {
      findUnique: jest.fn(async () => {
        mockRow.reads += 1
        const mode = mockRow.mode
        if (mockRow.hold) {
          await new Promise<void>((resolve) => {
            mockRow.release = resolve
          })
        }
        if (mockRow.fail) throw new Error('platform database unavailable')
        return { securityMode: mode }
      }),
    },
  },
}))

import { clearRequestModeCache, securityModeForRequest } from '@/lib/security/security-mode'

const PROJECT = '11111111-2222-4333-8444-555555555555'
const T0 = Date.parse('2026-12-05T00:00:00Z')

beforeEach(() => {
  jest.useRealTimers()
  clearRequestModeCache()
  Object.assign(mockRow, { mode: 'managed', fail: false, reads: 0, release: null, hold: false })
})

afterEach(() => {
  // Let a read a test held settle, so it does not reach the next test.
  mockRow.hold = false
  mockRow.release?.()
})

it('reads the row once in ten seconds', async () => {
  expect(await securityModeForRequest(PROJECT)).toBe('managed')
  expect(await securityModeForRequest(PROJECT)).toBe('managed')
  expect(mockRow.reads).toBe(1)
})

it('shares one read among requests that arrive together', async () => {
  mockRow.hold = true
  const answers = Promise.all([securityModeForRequest(PROJECT), securityModeForRequest(PROJECT), securityModeForRequest(PROJECT)])
  await new Promise((resolve) => setImmediate(resolve))
  mockRow.hold = false
  mockRow.release!()
  expect(await answers).toEqual(['managed', 'managed', 'managed'])
  expect(mockRow.reads).toBe(1)
})

it('answers a switch within ten seconds', async () => {
  jest.useFakeTimers({ now: T0 })
  expect(await securityModeForRequest(PROJECT)).toBe('managed')
  mockRow.mode = 'customer'
  jest.setSystemTime(T0 + 11_000)
  expect(await securityModeForRequest(PROJECT)).toBe('customer')
})

it('keeps a customer-managed answer for ten minutes while the platform database fails, then says unknown', async () => {
  jest.useFakeTimers({ now: T0 })
  mockRow.mode = 'customer'
  expect(await securityModeForRequest(PROJECT)).toBe('customer')
  mockRow.fail = true
  jest.setSystemTime(T0 + 30_000)
  expect(await securityModeForRequest(PROJECT)).toBe('customer')
  jest.setSystemTime(T0 + 9 * 60_000)
  expect(await securityModeForRequest(PROJECT)).toBe('customer')
  jest.setSystemTime(T0 + 10 * 60_000 + 1_000)
  expect(await securityModeForRequest(PROJECT)).toBe('unknown')
  // A failed read is not kept: the next one that succeeds answers at once.
  mockRow.fail = false
  mockRow.mode = 'customer'
  expect(await securityModeForRequest(PROJECT)).toBe('customer')
})

it('keeps a managed answer for a minute only, since a switch it cannot see would leave the routes running as the owner', async () => {
  jest.useFakeTimers({ now: T0 })
  expect(await securityModeForRequest(PROJECT)).toBe('managed')
  mockRow.fail = true
  jest.setSystemTime(T0 + 50_000)
  expect(await securityModeForRequest(PROJECT)).toBe('managed')
  jest.setSystemTime(T0 + 61_000)
  expect(await securityModeForRequest(PROJECT)).toBe('unknown')
})

it('answers from the last definite answer when a read does not answer in two seconds, with no second read', async () => {
  jest.useFakeTimers({ now: T0 })
  expect(await securityModeForRequest(PROJECT)).toBe('managed')
  jest.setSystemTime(T0 + 11_000)
  mockRow.hold = true
  const late = securityModeForRequest(PROJECT)
  const later = securityModeForRequest(PROJECT)
  await jest.advanceTimersByTimeAsync(2_001)
  expect(await late).toBe('managed')
  expect(await later).toBe('managed')
  // The slow read is still the one in flight: no request starts another while it hangs.
  const again = securityModeForRequest(PROJECT)
  await jest.advanceTimersByTimeAsync(2_001)
  expect(await again).toBe('managed')
  expect(mockRow.reads).toBe(2)
})

it('says unknown when it has never read the row', async () => {
  mockRow.fail = true
  expect(await securityModeForRequest(PROJECT)).toBe('unknown')
})

it('does not keep a read that began before a switch', async () => {
  mockRow.hold = true
  const before = securityModeForRequest(PROJECT)
  await new Promise((resolve) => setImmediate(resolve))
  // The switch (setSecurityMode clears the same way) lands while the read is out.
  clearRequestModeCache()
  mockRow.hold = false
  mockRow.release!()
  expect(await before).toBe('managed')
  mockRow.mode = 'customer'
  expect(await securityModeForRequest(PROJECT)).toBe('customer')
  expect(mockRow.reads).toBe(2)
})

it('replaces a read still out after ten seconds, so a hung connection is not waited on for good', async () => {
  jest.useFakeTimers({ now: T0 })
  mockRow.mode = 'customer'
  expect(await securityModeForRequest(PROJECT)).toBe('customer')
  jest.setSystemTime(T0 + 11_000)
  mockRow.hold = true
  const hung = securityModeForRequest(PROJECT)
  await jest.advanceTimersByTimeAsync(2_001)
  expect(await hung).toBe('customer')
  expect(mockRow.reads).toBe(2)
  // Ten seconds on, the next request starts a read of its own, which answers.
  jest.setSystemTime(T0 + 11_000 + 10_001)
  mockRow.hold = false
  mockRow.release = null
  expect(await securityModeForRequest(PROJECT)).toBe('customer')
  expect(mockRow.reads).toBe(3)
})

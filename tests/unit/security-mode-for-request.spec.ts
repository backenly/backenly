/**
 * The project's security mode as the v1 table routes read it on every request
 * (securityModeForRequest, lib/security/security-mode.ts): read once per
 * project in ten seconds, one read shared by requests that arrive together,
 * the last definite answer standing in for up to a minute while the platform
 * database does not answer, and 'unknown' after that. A failed read is never
 * kept.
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
        if (mockRow.release === null && mockRow.hold) {
          await new Promise<void>((resolve) => {
            mockRow.release = resolve
          })
        }
        if (mockRow.fail) throw new Error('platform database unavailable')
        return { securityMode: mockRow.mode }
      }),
    },
  },
}))

import { clearRequestModeCache, securityModeForRequest } from '@/lib/security/security-mode'

const PROJECT = '11111111-2222-4333-8444-555555555555'

beforeEach(() => {
  clearRequestModeCache()
  Object.assign(mockRow, { mode: 'managed', fail: false, reads: 0, release: null, hold: false })
  jest.useRealTimers()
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
  mockRow.release!()
  expect(await answers).toEqual(['managed', 'managed', 'managed'])
  expect(mockRow.reads).toBe(1)
})

it('answers a switch within ten seconds', async () => {
  jest.useFakeTimers({ now: Date.parse('2026-12-05T00:00:00Z') })
  expect(await securityModeForRequest(PROJECT)).toBe('managed')
  mockRow.mode = 'customer'
  jest.setSystemTime(Date.parse('2026-12-05T00:00:11Z'))
  expect(await securityModeForRequest(PROJECT)).toBe('customer')
})

it('keeps the last definite answer for a minute while the platform database does not answer, then says unknown', async () => {
  jest.useFakeTimers({ now: Date.parse('2026-12-05T00:00:00Z') })
  expect(await securityModeForRequest(PROJECT)).toBe('managed')
  mockRow.fail = true
  jest.setSystemTime(Date.parse('2026-12-05T00:00:30Z'))
  expect(await securityModeForRequest(PROJECT)).toBe('managed')
  jest.setSystemTime(Date.parse('2026-12-05T00:01:01Z'))
  expect(await securityModeForRequest(PROJECT)).toBe('unknown')
  // A failed read is not kept: the next one that succeeds answers at once.
  mockRow.fail = false
  mockRow.mode = 'customer'
  expect(await securityModeForRequest(PROJECT)).toBe('customer')
})

it('says unknown when it has never read the row', async () => {
  mockRow.fail = true
  expect(await securityModeForRequest(PROJECT)).toBe('unknown')
})

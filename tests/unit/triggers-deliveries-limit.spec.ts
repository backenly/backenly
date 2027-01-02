/**
 * Triggers deliveries limit parsing (#1144):
 *
 * GET /api/v1/{projectId}/triggers/deliveries must clamp/default invalid
 * or non-positive ?limit= query values instead of forwarding NaN or <= 0
 * to Prisma's take argument.
 */

import '../helpers/next-request-polyfill'
import { NextRequest } from 'next/server'

const mockListDeliveryLogs = jest.fn(async () => [])

jest.mock('@/lib/auth/jwt', () => ({
  verifyToken: jest.fn(async () => ({ userId: 'user-1' })),
}))

jest.mock('@/lib/edition/guard', () => ({
  canAccessProject: jest.fn(async () => true),
  canWriteProject: jest.fn(async () => true),
}))

jest.mock('@/lib/services/trigger-service', () => ({
  listDeliveryLogs: (...args: any[]) => mockListDeliveryLogs(...args),
  replayDelivery: jest.fn(async () => ({ success: true })),
}))

jest.mock('@/lib/traffic/recorded-v1', () => ({
  recordedV1: (handler: any) => handler,
}))

import { GET } from '@/app/api/v1/[projectId]/triggers/deliveries/route'

const PROJECT_ID = '33333333-4444-4555-8666-777777777777'

function makeRequest(query = '') {
  return new NextRequest(`https://backenly.test/api/v1/${PROJECT_ID}/triggers/deliveries${query}`, {
    method: 'GET',
    headers: { cookie: 'auth-token=test-jwt' },
  } as any)
}

describe('GET /api/v1/[projectId]/triggers/deliveries limit sanitization', () => {
  beforeEach(() => {
    mockListDeliveryLogs.mockClear()
  })

  it.each([
    ['', 50],
    ['?limit=abc', 50],
    ['?limit=-5', 50],
    ['?limit=0', 50],
    ['?limit=25', 25],
    ['?limit=999', 200],
  ])('query %s resolves to limit=%i', async (query, expectedLimit) => {
    const res = await GET(makeRequest(query), { params: Promise.resolve({ projectId: PROJECT_ID }) })
    expect(res.status).toBe(200)
    expect(mockListDeliveryLogs).toHaveBeenCalledWith(PROJECT_ID, {
      status: undefined,
      limit: expectedLimit,
    })
  })
})

/**
 * GET & POST /api/learning/patterns (#1148):
 *
 * CorrectionPattern stores deployment-wide learning state (no projectId).
 * Both listing patterns (GET) and running pattern mining (POST) must require
 * platform admin access via requireAdmin(), matching POST /api/learning/patterns/[id]/review.
 */

import '../helpers/next-request-polyfill'
import { NextRequest } from 'next/server'

const mockVerifySession = jest.fn()
const mockFindMany = jest.fn(async () => [])
const mockCount = jest.fn(async () => 0)
const mockMinePatterns = jest.fn(async () => ({ created: 0, updated: 0 }))
const mockGetPatternStatusCounts = jest.fn(async () => ({ PENDING_REVIEW: 0 }))

jest.mock('@/lib/auth/session', () => ({
  verifySession: (...args: any[]) => mockVerifySession(...args),
}))

jest.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(async () => ({ suspendedAt: null, deletedAt: null })),
      update: jest.fn(async () => ({})),
    },
    correctionPattern: {
      findMany: (...args: any[]) => mockFindMany(...args),
      count: (...args: any[]) => mockCount(...args),
    },
  },
}))

jest.mock('@/lib/ai/pattern-miner', () => ({
  minePatterns: (...args: any[]) => mockMinePatterns(...args),
  getPatternStatusCounts: (...args: any[]) => mockGetPatternStatusCounts(...args),
}))

import { GET, POST } from '@/app/api/learning/patterns/route'

function makeRequest(method: 'GET' | 'POST', authenticated: boolean) {
  return new NextRequest('https://backenly.test/api/learning/patterns', {
    method,
    headers: authenticated ? { authorization: 'Bearer test-token' } : {},
  } as any)
}

describe('/api/learning/patterns admin authorization', () => {
  const ORIGINAL_FOUNDER = process.env.FOUNDER_EMAIL

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.FOUNDER_EMAIL
  })

  afterAll(() => {
    if (ORIGINAL_FOUNDER === undefined) delete process.env.FOUNDER_EMAIL
    else process.env.FOUNDER_EMAIL = ORIGINAL_FOUNDER
  })

  it.each(['GET', 'POST'] as const)('%s returns 401 when unauthenticated', async (method) => {
    mockVerifySession.mockResolvedValue({ valid: false })
    const res = await (method === 'GET' ? GET : POST)(makeRequest(method, false))

    expect(res.status).toBe(401)
    expect(mockFindMany).not.toHaveBeenCalled()
    expect(mockMinePatterns).not.toHaveBeenCalled()
  })

  it.each(['GET', 'POST'] as const)('%s returns 403 for signed-in non-admin platform users', async (method) => {
    mockVerifySession.mockResolvedValue({
      valid: true,
      userId: 'user-1',
      email: 'member@example.com',
      role: 'user',
    })
    const res = await (method === 'GET' ? GET : POST)(makeRequest(method, true))

    expect(res.status).toBe(403)
    expect(mockFindMany).not.toHaveBeenCalled()
    expect(mockMinePatterns).not.toHaveBeenCalled()
  })

  it('GET succeeds (200) for platform admins', async () => {
    mockVerifySession.mockResolvedValue({
      valid: true,
      userId: 'admin-1',
      email: 'admin@example.com',
      role: 'admin',
    })
    const res = await GET(makeRequest('GET', true))

    expect(res.status).toBe(200)
    expect(mockFindMany).toHaveBeenCalledTimes(1)
  })

  it('POST succeeds (200) for platform admins', async () => {
    mockVerifySession.mockResolvedValue({
      valid: true,
      userId: 'admin-1',
      email: 'admin@example.com',
      role: 'admin',
    })
    const res = await POST(makeRequest('POST', true))

    expect(res.status).toBe(200)
    expect(mockMinePatterns).toHaveBeenCalledTimes(1)
  })
})

import '../helpers/next-request-polyfill'

const mockVerifyToken = jest.fn()
const mockCanAccessProject = jest.fn()
const mockProjectFindUnique = jest.fn()
const mockGraphFindMany = jest.fn()
const mockGetAccountEntitlements = jest.fn()
const mockAccountOf = jest.fn()

jest.mock('@/lib/auth/jwt', () => ({
  verifyToken: (...args: any[]) => mockVerifyToken(...args),
}))

jest.mock('@/lib/edition/guard', () => ({
  canAccessProject: (...args: any[]) => mockCanAccessProject(...args),
}))

jest.mock('@/lib/entitlements', () => ({
  getAccountEntitlements: (...args: any[]) => mockGetAccountEntitlements(...args),
}))

jest.mock('@/lib/usage/account', () => ({
  accountOf: (...args: any[]) => mockAccountOf(...args),
}))

jest.mock('@/lib/db', () => ({
  prisma: {
    project: {
      findUnique: (...args: any[]) => mockProjectFindUnique(...args),
    },
    backendGraph: {
      findMany: (...args: any[]) => mockGraphFindMany(...args),
    },
  },
}))

import { NextRequest } from 'next/server'
import { GET } from '@/app/api/projects/[id]/timeline/route'

function makeRequest() {
  return new NextRequest('https://app.backenly.test/api/projects/proj-1/timeline', {
    headers: { cookie: 'auth-token=valid-jwt' },
  })
}

describe('GET /api/projects/[id]/timeline history depth (#1162)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockVerifyToken.mockResolvedValue({ userId: 'user-1' })
    mockCanAccessProject.mockResolvedValue(true)
    mockProjectFindUnique.mockResolvedValue({
      id: 'proj-1',
      activeGraphId: 'g-2',
      organizationId: null,
      userId: 'user-1',
    })
    mockAccountOf.mockReturnValue('user-1')
  })

  it('treats maxDeploymentHistory: null as unlimited rather than coercing to 0', async () => {
    mockGetAccountEntitlements.mockResolvedValue({ maxDeploymentHistory: null })
    mockGraphFindMany.mockResolvedValue([
      {
        id: 'g-1',
        sequenceNumber: 1,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        intentId: null,
        graphData: { entities: {} },
      },
      {
        id: 'g-2',
        sequenceNumber: 2,
        createdAt: new Date('2026-01-02T00:00:00Z'),
        intentId: 'intent-2',
        graphData: { entities: { posts: { fields: { id: { type: 'uuid' } } } } },
      },
    ])

    const res = await GET(makeRequest(), { params: Promise.resolve({ id: 'proj-1' }) })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.timeline).toHaveLength(2)
    expect(body.totalVersions).toBe(2)
    expect(mockGraphFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId: 'proj-1' },
        orderBy: { sequenceNumber: 'asc' },
      })
    )
    expect(mockGraphFindMany.mock.calls[0][0].take).toBeUndefined()
  })

  it('returns empty timeline when maxDeploymentHistory is 0 or entitlements is undefined', async () => {
    mockGetAccountEntitlements.mockResolvedValueOnce({ maxDeploymentHistory: 0 })
    const resZero = await GET(makeRequest(), { params: Promise.resolve({ id: 'proj-1' }) })
    const bodyZero = await resZero.json()

    expect(resZero.status).toBe(200)
    expect(bodyZero).toEqual({
      success: true,
      timeline: [],
      totalVersions: 0,
      currentVersion: 0,
    })

    mockGetAccountEntitlements.mockResolvedValueOnce(undefined)
    const resUndef = await GET(makeRequest(), { params: Promise.resolve({ id: 'proj-1' }) })
    const bodyUndef = await resUndef.json()

    expect(resUndef.status).toBe(200)
    expect(bodyUndef).toEqual({
      success: true,
      timeline: [],
      totalVersions: 0,
      currentVersion: 0,
    })
    expect(mockGraphFindMany).not.toHaveBeenCalled()
  })

  it('returns an empty timeline, not an error, when the account has no plan (null)', async () => {
    mockGetAccountEntitlements.mockResolvedValueOnce(null)
    const res = await GET(makeRequest(), { params: Promise.resolve({ id: 'proj-1' }) })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, timeline: [], totalVersions: 0, currentVersion: 0 })
    expect(mockGraphFindMany).not.toHaveBeenCalled()
  })

  it('fetches newest N versions and reverses when maxDeploymentHistory is a positive number', async () => {
    mockGetAccountEntitlements.mockResolvedValue({ maxDeploymentHistory: 2 })
    // Returned descending as Prisma does for orderBy: desc, take: 2
    mockGraphFindMany.mockResolvedValue([
      {
        id: 'g-3',
        sequenceNumber: 3,
        createdAt: new Date('2026-01-03T00:00:00Z'),
        intentId: 'intent-3',
        graphData: { entities: { posts: { fields: { id: { type: 'uuid' }, title: { type: 'text' } } } } },
      },
      {
        id: 'g-2',
        sequenceNumber: 2,
        createdAt: new Date('2026-01-02T00:00:00Z'),
        intentId: 'intent-2',
        graphData: { entities: { posts: { fields: { id: { type: 'uuid' } } } } },
      },
    ])

    const res = await GET(makeRequest(), { params: Promise.resolve({ id: 'proj-1' }) })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(mockGraphFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { sequenceNumber: 'desc' },
        take: 2,
      })
    )
    // Timeline builds diffs chronologically (g-2 -> g-3) and returns newest-first
    expect(body.timeline.map((t: any) => t.id)).toEqual(['g-3', 'g-2'])
  })
})

/**
 * Pagination & limit validation (#1149):
 *
 * All platform list/query routes must sanitize ?page= and ?limit= query
 * parameters via parsePositiveIntParam so malformed (?limit=abc), non-positive
 * (?limit=-5, ?limit=0, ?page=-2), or oversized values never pass NaN,
 * negative bounds, or int32 overflows to Prisma `take`/`skip` or SQL LIMIT/OFFSET.
 */

import '../helpers/next-request-polyfill'
import { NextRequest } from 'next/server'
import { MAX_SAFE_PAGE, parsePositiveIntParam } from '@/lib/validation/pagination'

const mockAuditLogFindMany = jest.fn(async () => [])
const mockAuditLogCount = jest.fn(async () => 0)
const mockDelegationAuditLogFindMany = jest.fn(async () => [])
const mockDelegationAuditLogGroupBy = jest.fn(async () => [])
const mockAiFunctionLogFindMany = jest.fn(async () => [])
const mockNotificationFindMany = jest.fn(async () => [])
const mockNotificationCount = jest.fn(async () => 0)
const mockCorrectionPatternFindMany = jest.fn(async () => [])
const mockCorrectionPatternCount = jest.fn(async () => 0)
const mockBlockedAttackFindMany = jest.fn(async () => [])
const mockBlockedAttackCount = jest.fn(async () => 0)
const mockBlockedAttackGroupBy = jest.fn(async () => [])
const mockSecurityScanFindMany = jest.fn(async () => [])
const mockSecurityScanCount = jest.fn(async () => 0)
const mockTenantSecurityIssueFindMany = jest.fn(async () => [])
const mockQueryRawUnsafe = jest.fn(async () => [])
const mockGetTimeline = jest.fn(async () => [])
const mockBuildTimeline = jest.fn(async () => [])

function makeMockPrisma() {
  return {
    auditLog: {
      findMany: (...args: any[]) => mockAuditLogFindMany(...args),
      count: (...args: any[]) => mockAuditLogCount(...args),
    },
    delegationAuditLog: {
      findMany: (...args: any[]) => mockDelegationAuditLogFindMany(...args),
      groupBy: (...args: any[]) => mockDelegationAuditLogGroupBy(...args),
    },
    aiFunctionLog: {
      findMany: (...args: any[]) => mockAiFunctionLogFindMany(...args),
    },
    platformNotification: {
      findMany: (...args: any[]) => mockNotificationFindMany(...args),
      count: (...args: any[]) => mockNotificationCount(...args),
    },
    correctionPattern: {
      findMany: (...args: any[]) => mockCorrectionPatternFindMany(...args),
      count: (...args: any[]) => mockCorrectionPatternCount(...args),
    },
    blockedAttack: {
      findMany: (...args: any[]) => mockBlockedAttackFindMany(...args),
      count: (...args: any[]) => mockBlockedAttackCount(...args),
      groupBy: (...args: any[]) => mockBlockedAttackGroupBy(...args),
    },
    securityScan: {
      findMany: (...args: any[]) => mockSecurityScanFindMany(...args),
      count: (...args: any[]) => mockSecurityScanCount(...args),
    },
    healthFinding: { count: jest.fn(async () => 0) },
    autonomousAction: { count: jest.fn(async () => 0) },
    $queryRawUnsafe: (...args: any[]) => mockQueryRawUnsafe(...args),
  }
}

jest.mock('@/lib/db', () => ({ prisma: makeMockPrisma() }))
jest.mock('@/lib/db/prisma', () => ({ prisma: makeMockPrisma() }))
jest.mock('@/lib/db/postgres', () => ({ prisma: makeMockPrisma() }))

jest.mock('@/lib/auth/middleware', () => ({
  requireAuth: jest.fn(async () => ({ authenticated: true, userId: 'user-1', userEmail: 'u@test.invalid', userRole: 'admin' })),
  authenticateRequest: jest.fn(async () => ({ authenticated: true, userId: 'user-1', userEmail: 'u@test.invalid', userRole: 'admin' })),
  requireAdmin: jest.fn(async () => null),
}))

jest.mock('@/lib/auth/route-protection', () => ({
  withAuth: (handler: any) => (request: any, context?: any) =>
    handler(request, {
      user: { userId: 'user-1', email: 'u@test.invalid', role: 'admin' },
      params: context?.params ?? Promise.resolve({ id: 'proj-1' }),
    }),
}))

jest.mock('@/lib/auth/jwt', () => ({
  verifyToken: jest.fn(() => ({ userId: 'user-1' })),
}))

jest.mock('@/lib/middleware/projectValidation', () => ({
  withProjectValidation: async (_req: any, handler: any) => handler({ projectId: 'proj-1', userId: 'user-1' }),
}))

jest.mock('@/lib/tenant/isolation', () => ({
  TenantIsolationError: class TenantIsolationError extends Error {},
  withTenantIsolation: async (_req: any, handler: any) => handler('proj-1'),
}))

jest.mock('@/lib/tenant/prisma', () => ({
  createTenantPrisma: () => ({
    securityIssue: {
      findMany: (...args: any[]) => mockTenantSecurityIssueFindMany(...args),
    },
  }),
}))

jest.mock('@/lib/edition/guard', () => ({
  canAccessProject: jest.fn(async () => true),
  canWriteProject: jest.fn(async () => true),
}))

jest.mock('@/lib/ai/pattern-miner', () => ({
  minePatterns: jest.fn(async () => ({})),
  getPatternStatusCounts: jest.fn(async () => ({})),
}))

jest.mock('@/lib/ai/execution-timeline', () => ({
  getTimeline: (...args: any[]) => mockGetTimeline(...args),
  getExecutionSummary: jest.fn(async () => null),
}))

jest.mock('@/lib/ai/execution-tracer', () => ({
  buildTimeline: (...args: any[]) => mockBuildTimeline(...args),
  buildMutationTimeline: jest.fn(async () => []),
}))

jest.mock('@/lib/ai/cost-governor', () => ({
  getCacheStats: jest.fn(() => ({ size: 0 })),
}))

jest.mock('@/lib/services/ai-functions/run-records', () => ({
  deleteFunctionRuns: jest.fn(async () => {}),
  withRunBodies: jest.fn(async (_projectId: string, logs: any[]) => logs),
}))

import { GET as getNotifications } from '@/app/api/notifications/route'
import { GET as getLogs } from '@/app/api/logs/route'
import { GET as getAiFunctionLogs } from '@/app/api/projects/[id]/ai-functions/logs/route'
import { GET as getExecutionTimeline } from '@/app/api/execution-timeline/route'
import { GET as getObservability } from '@/app/api/projects/[id]/observability/route'
import { GET as getAuditLogs } from '@/app/api/audit-logs/route'
import { GET as getProjectAuditLogs } from '@/app/api/projects/[id]/audit-logs/route'
import { GET as getLearningPatterns } from '@/app/api/learning/patterns/route'
import { GET as getSecurityAttacks } from '@/app/api/security/attacks/route'
import { GET as getSecurityIssues } from '@/app/api/security/issues/route'
import { GET as getSecurityScans } from '@/app/api/security/scans/route'

function makeReq(path: string, query: string, headers: Record<string, string> = {}) {
  return new NextRequest(`https://backenly.test${path}?${query}`, {
    method: 'GET',
    headers,
  } as any)
}

describe('parsePositiveIntParam', () => {
  it.each([
    [undefined, 50, 100, 50],
    [null, 50, 100, 50],
    ['', 50, 100, 50],
    ['abc', 50, 100, 50],
    ['-5', 50, 100, 50],
    ['0', 50, 100, 50],
    ['25', 50, 100, 25],
    ['9999', 50, 100, 100],
  ])('parsePositiveIntParam(%p, %i, %i) -> %i', (raw, def, max, expected) => {
    expect(parsePositiveIntParam(raw, def, max)).toBe(expected)
  })
})

describe('Platform pagination routes sanitize NaN, negative, and oversized params', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    ['limit=abc&page=abc', 1],
    ['limit=-5&page=-2', 1],
    ['limit=0&page=0', 1],
  ])('handles %s cleanly across all affected routes', async (badQuery) => {
    await getNotifications(makeReq('/api/notifications', badQuery))
    expect(mockNotificationFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 51 }))

    await getLogs(makeReq('/api/logs', badQuery))
    expect(mockQueryRawUnsafe.mock.calls[0][0]).toContain('LIMIT 50 OFFSET 0')

    await getAiFunctionLogs(makeReq('/api/projects/proj-1/ai-functions/logs', badQuery), {
      params: Promise.resolve({ id: 'proj-1' }),
    })
    expect(mockAiFunctionLogFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }))

    await getExecutionTimeline(makeReq('/api/execution-timeline', `projectId=proj-1&${badQuery}`))
    expect(mockGetTimeline).toHaveBeenCalledWith('proj-1', 50, undefined)

    await getObservability(makeReq('/api/projects/proj-1/observability', badQuery), {
      params: Promise.resolve({ id: 'proj-1' }),
    })
    expect(mockBuildTimeline).toHaveBeenCalledWith('proj-1', expect.objectContaining({ limit: 100 }))

    await getAuditLogs(makeReq('/api/audit-logs', badQuery))
    expect(mockAuditLogFindMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 0, take: 50 }))

    await getProjectAuditLogs(
      makeReq('/api/projects/proj-1/audit-logs', badQuery, { authorization: 'Bearer tok' }),
      { params: Promise.resolve({ id: 'proj-1' }) },
    )
    expect(mockDelegationAuditLogFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }))

    await getLearningPatterns(makeReq('/api/learning/patterns', badQuery))
    expect(mockCorrectionPatternFindMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 0, take: 20 }))

    await getSecurityAttacks(makeReq('/api/security/attacks', `projectId=proj-1&${badQuery}`))
    expect(mockBlockedAttackFindMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 0, take: 50 }))

    await getSecurityIssues(makeReq('/api/security/issues', badQuery))
    expect(mockTenantSecurityIssueFindMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 0, take: 50 }))

    await getSecurityScans(makeReq('/api/security/scans', `projectId=11111111-1111-4111-8111-111111111111&${badQuery}`))
    expect(mockSecurityScanFindMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 0, take: 50 }))
  })

  it('clamps oversized limits and pages safely', async () => {
    const huge = 'limit=999999&page=999999999'

    await getNotifications(makeReq('/api/notifications', huge))
    expect(mockNotificationFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 101 }))

    await getAuditLogs(makeReq('/api/audit-logs', huge))
    expect(mockAuditLogFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: (MAX_SAFE_PAGE - 1) * 200, take: 200 }),
    )

    await getProjectAuditLogs(
      makeReq('/api/projects/proj-1/audit-logs', huge, { authorization: 'Bearer tok' }),
      { params: Promise.resolve({ id: 'proj-1' }) },
    )
    expect(mockDelegationAuditLogFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 200 }))
  })
})

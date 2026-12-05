/**
 * A SUPPORT CASE TAKES THE PLAN OF THE ORGANIZATION IT IS ABOUT
 * =============================================================
 * Severities and the team's reply target came from the person's own account
 * (their personal organization), not the case's. A teammate in a Pro
 * organization filing about its project got Free's options, and "urgent"
 * answered 403 SEVERITY_NEEDS_PAID_PLAN. A case now takes the plan of its
 * project's organization, or of the organization it is filed from, and keeps
 * that account (support_tickets.billingAccountId) for its page.
 *
 * Real organizations, memberships and project rows. Which projects a member
 * may open, and which plan an account has, are Backenly Cloud's: the access
 * rule is the one tests/integration/agent-connection.spec.ts supplies, and the
 * plans come from a provider that gives the team organization Pro.
 */
process.env.BACKENLY_EDITION = 'cloud'

jest.mock('@cloud/project-access', () => {
  try {
    return jest.requireActual('@/lib/cloud/project-access')
  } catch {
    return {
      async organizationRoleForProject(_projectId: string, organizationId: string | null, userId: string) {
        if (!organizationId) return null
        const { prisma: db } = jest.requireActual('@/lib/db')
        const member = await db.organizationMember.findUnique({
          where: { orgId_userId: { orgId: organizationId, userId } },
          select: { role: true },
        })
        return member?.role ?? null
      },
      async organizationProjectClauses(userId: string) {
        return [
          { organization: { members: { some: { userId, restricted: false } } } },
          { projectMembers: { some: { userId } } },
        ]
      },
    }
  }
})

// Plans: the team organization is on Pro; every other account has none (Free).
const PRO = {
  planName: 'BUILDER',
  supportResponseHours: 24,
  prioritySupport: false,
}
let proAccount = ''
jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@/lib/edition/oss/entitlements')
  return {
    ...actual,
    async cloudEntitlements(billingAccountId: string) {
      return billingAccountId === proAccount ? PRO : null
    },
    // As Backenly Cloud answers (lib/billing/accounts.ts): the person's own
    // organization, and an organization they name when they belong to it.
    async accountOfUser(userId: string) {
      const { prisma: db } = jest.requireActual('@/lib/db')
      const own = await db.organization.findFirst({ where: { ownerId: userId }, orderBy: { createdAt: 'asc' }, select: { id: true } })
      return own?.id ?? userId
    },
    async accountForCaller(userId: string, requested: string | null) {
      const { prisma: db } = jest.requireActual('@/lib/db')
      if (!requested) {
        const own = await db.organization.findFirst({ where: { ownerId: userId }, orderBy: { createdAt: 'asc' }, select: { id: true } })
        return own?.id ?? userId
      }
      const member = await db.organizationMember.findUnique({ where: { orgId_userId: { orgId: requested, userId } }, select: { orgId: true } })
      return member ? requested : null
    },
  }
})

import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createSession } from '@/lib/auth/session'
import { setSupportAiDispatchForTests } from '@/lib/support/ai'
import { supportBudgetKey } from '@/lib/support/http'
import { reset as resetLimit } from '@/lib/security/auth-rate-limit'
import { GET as listGET, POST as createPOST } from '@/app/api/support/tickets/route'
import { GET as detailGET } from '@/app/api/support/tickets/[id]/route'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

/** jest.setup.js replaces global Request, so NextRequest cannot be built here. */
function req(opts: { bearer: string; method?: string; path?: string; body?: unknown }): any {
  const path = opts.path ?? '/api/support/tickets'
  const headers: Record<string, string> = { authorization: `Bearer ${opts.bearer}` }
  return {
    method: opts.method ?? 'GET',
    url: `http://localhost:3000${path}`,
    nextUrl: { pathname: path.split('?')[0], searchParams: new URLSearchParams(path.split('?')[1] ?? '') },
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    cookies: { get: () => undefined, getAll: () => [] },
    json: async () => opts.body ?? {},
  }
}

const userIds: string[] = []
const orgIds: string[] = []
let teammate = { id: '', token: '' }
let teamProjectId = ''

async function makeUser(name: string) {
  const email = `support-plan-${randomUUID()}@test.invalid`
  const { id } = await prisma.user.create({ data: { email, name }, select: { id: true } })
  userIds.push(id)
  return { id, token: (await createSession(id, email, 'user')).token }
}

async function makeOrg(ownerId: string, name: string) {
  const { id } = await prisma.organization.create({ data: { name, ownerId }, select: { id: true } })
  orgIds.push(id)
  await prisma.organizationMember.create({ data: { orgId: id, userId: ownerId, role: 'OWNER' } })
  return id
}

const body = (extra: Record<string, unknown>) => ({
  subject: 'Checkout answers 500 for every customer',
  message: 'Since the last publish every POST to /fn/checkout answers 500 for every customer.',
  category: 'functions',
  ...extra,
})

beforeAll(async () => {
  assertSafeTestDatabase()
  setSupportAiDispatchForTests(async () => {})
  const owner = await makeUser('Team owner')
  teammate = await makeUser('Teammate')
  // The teammate's own organization is on Free; the team they work in is on Pro.
  await makeOrg(teammate.id, 'Teammate personal')
  const team = await makeOrg(owner.id, 'Northwind')
  proAccount = team
  await prisma.organizationMember.create({ data: { orgId: team, userId: teammate.id, role: 'DEVELOPER' } })
  teamProjectId = (
    await prisma.project.create({ data: { name: `northwind-${randomUUID().slice(0, 6)}`, userId: owner.id, organizationId: team }, select: { id: true } })
  ).id
}, 60_000)

beforeEach(async () => {
  await resetLimit(supportBudgetKey('create', teammate.id))
})

afterAll(async () => {
  setSupportAiDispatchForTests(null)
  await prisma.supportMessage.deleteMany({ where: { ticket: { userId: { in: userIds } } } }).catch(() => {})
  await prisma.supportTicket.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {})
  await prisma.platformNotification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: teamProjectId } }).catch(() => {})
  await prisma.organizationMember.deleteMany({ where: { orgId: { in: orgIds } } }).catch(() => {})
  await prisma.organization.deleteMany({ where: { id: { in: orgIds } } }).catch(() => {})
  await prisma.session.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {})
})

describe('a case about a project', () => {
  it('may be filed urgent on the project’s Pro plan, though the person’s own is Free', async () => {
    const res = await createPOST(req({ bearer: teammate.token, method: 'POST', body: body({ severity: 'urgent', projectId: teamProjectId }) }))
    expect(res.status).toBe(201)
    const { ticket } = await res.json()
    expect(ticket.severity).toBe('urgent')
    expect(ticket.billingAccountId).toBe(proAccount)

    // Its page says the reply target of the plan it was filed under.
    const detail = await detailGET(req({ bearer: teammate.token, path: `/api/support/tickets/${ticket.id}` }), { params: Promise.resolve({ id: ticket.id }) })
    expect((await detail.json()).level).toMatchObject({ targetResponseHours: 24, allowedSeverities: ['low', 'normal', 'high', 'urgent'] })
  })

  it('offers the project’s plan’s severities before it is filed', async () => {
    const res = await listGET(req({ bearer: teammate.token, path: `/api/support/tickets?status=open&projectId=${teamProjectId}` }))
    expect((await res.json()).level).toMatchObject({ targetResponseHours: 24, allowedSeverities: ['low', 'normal', 'high', 'urgent'] })
  })
})

describe('a case not about a project', () => {
  it('takes the plan of the organization it is filed from, when the person belongs to it', async () => {
    const res = await createPOST(req({ bearer: teammate.token, method: 'POST', body: body({ severity: 'high', orgId: proAccount }) }))
    expect(res.status).toBe(201)
    expect((await res.json()).ticket.billingAccountId).toBe(proAccount)
  })

  it('is on the person’s own Free plan otherwise, and production severities are refused there', async () => {
    const res = await createPOST(req({ bearer: teammate.token, method: 'POST', body: body({ severity: 'urgent' }) }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('SEVERITY_NEEDS_PAID_PLAN')
    const level = await listGET(req({ bearer: teammate.token, path: '/api/support/tickets?status=open' }))
    expect((await level.json()).level.allowedSeverities).toEqual(['low', 'normal'])
  })

  it('cannot borrow an organization the person does not belong to', async () => {
    const outsider = await makeUser('Outsider')
    await resetLimit(supportBudgetKey('create', outsider.id))
    const res = await createPOST(req({ bearer: outsider.token, method: 'POST', body: body({ severity: 'urgent', orgId: proAccount }) }))
    expect(res.status).toBe(403)
  })
})

/**
 * GET /api/security/attacks and GET /api/security/stats report one project's
 * security events and summary. Asked without a projectId, both skipped their
 * access check and project filter (`where = {}`), leaking every tenant's
 * BlockedAttack records, project names, and security stats to any signed-in
 * account (#1147).
 */

let cookieToken: string | null = null
jest.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (name === 'auth-token' && cookieToken ? { value: cookieToken } : undefined) }),
  headers: async () => new Map<string, string>(),
}))

import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createSession } from '@/lib/auth/session'
import { resetSingleTenantCache } from '@/lib/edition/single-tenant/project-resolver'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

const ORIGINAL_EDITION = process.env.BACKENLY_EDITION
const userIds: string[] = []
const projectIds: string[] = []

interface Account {
  token: string
  project: { id: string; name: string }
  patternMarker: string
  issueMarker: string
}
let alice: Account
let bob: Account

async function account(label: string): Promise<Account> {
  const email = `sec-${label}-${randomUUID()}@test.invalid`
  const user = await prisma.user.create({ data: { email, name: label }, select: { id: true } })
  userIds.push(user.id)
  const { token } = await createSession(user.id, email, 'user')
  const project = await prisma.project.create({
    data: { name: `sec-${label}-${randomUUID().slice(0, 8)}`, userId: user.id },
    select: { id: true, name: true },
  })
  projectIds.push(project.id)
  const patternMarker = `attack-pattern-${label}-${randomUUID()}`
  const issueMarker = `issue-title-${label}-${randomUUID()}`
  await prisma.blockedAttack.create({
    data: {
      projectId: project.id,
      attackType: 'sql_injection',
      pattern: patternMarker,
      endpoint: `/v1/${project.id}/database/query`,
      method: 'POST',
    },
  })
  await prisma.securityIssue.create({
    data: {
      projectId: project.id,
      severity: 'high',
      category: 'rls',
      title: issueMarker,
      description: 'test issue',
      fixed: false,
    },
  })
  return { token, project, patternMarker, issueMarker }
}

function req(pathname: string, query = ''): any {
  return {
    method: 'GET',
    url: `http://localhost:3000${pathname}${query ? `?${query}` : ''}`,
    nextUrl: { pathname, searchParams: new URLSearchParams(query) },
    headers: { get: () => null },
    cookies: { get: () => undefined },
  }
}

async function callAttacks(query = '') {
  const route = await import('@/app/api/security/attacks/route')
  const res: any = await route.GET(req('/api/security/attacks', query) as any)
  const body = await res.json()
  return { status: res.status, body, text: JSON.stringify(body) }
}

async function callStats(query = '') {
  const route = await import('@/app/api/security/stats/route')
  const res: any = await route.GET(req('/api/security/stats', query) as any)
  const body = await res.json()
  return { status: res.status, body, text: JSON.stringify(body) }
}

beforeAll(async () => {
  assertSafeTestDatabase()
  alice = await account('alice')
  bob = await account('bob')
})

beforeEach(() => {
  process.env.BACKENLY_EDITION = 'cloud'
  cookieToken = alice.token
})

afterEach(() => {
  if (ORIGINAL_EDITION === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = ORIGINAL_EDITION
  resetSingleTenantCache()
})

afterAll(async () => {
  cookieToken = null
  await prisma.blockedAttack.deleteMany({ where: { projectId: { in: projectIds } } }).catch(() => {})
  await prisma.securityIssue.deleteMany({ where: { projectId: { in: projectIds } } }).catch(() => {})
  await prisma.session.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } })
  await prisma.user.deleteMany({ where: { id: { in: userIds } } })
})

describe('GET /api/security/attacks', () => {
  it('refuses requests without projectId and leaks no other tenant records', async () => {
    const r = await callAttacks()

    expect(r.status).toBe(400)
    expect(r.body.code).toBe('PROJECT_ID_REQUIRED')
    expect(r.text).not.toContain(bob.project.id)
    expect(r.text).not.toContain(bob.project.name)
    expect(r.text).not.toContain(bob.patternMarker)
  })

  it("lists only the caller's own project attacks", async () => {
    const r = await callAttacks(`projectId=${alice.project.id}`)

    expect(r.status).toBe(200)
    expect(r.body.attacks.length).toBeGreaterThan(0)
    expect(r.body.attacks.every((a: { projectId: string }) => a.projectId === alice.project.id)).toBe(true)
    expect(r.text).toContain(alice.patternMarker)
    expect(r.text).not.toContain(bob.patternMarker)
  })

  it("refuses another account's project", async () => {
    const r = await callAttacks(`projectId=${bob.project.id}`)

    expect(r.status).toBe(403)
    expect(r.text).not.toContain(bob.patternMarker)
  })

  it('refuses unauthenticated requests', async () => {
    cookieToken = null
    const r = await callAttacks(`projectId=${alice.project.id}`)

    expect(r.status).toBe(401)
  })
})

describe('GET /api/security/stats', () => {
  it('refuses requests without projectId', async () => {
    const r = await callStats()

    expect(r.status).toBe(400)
    expect(r.body.code).toBe('PROJECT_ID_REQUIRED')
  })

  it("returns stats scoped strictly to the caller's own project", async () => {
    const r = await callStats(`projectId=${alice.project.id}`)

    expect(r.status).toBe(200)
    expect(r.body.issues.total).toBe(1)
    expect(r.body.issues.unfixed).toBe(1)
    expect(r.body.attacks.total).toBe(1)
  })

  it("refuses another account's project", async () => {
    const r = await callStats(`projectId=${bob.project.id}`)

    expect(r.status).toBe(403)
  })

  it('refuses unauthenticated requests', async () => {
    cookieToken = null
    const r = await callStats(`projectId=${alice.project.id}`)

    expect(r.status).toBe(401)
  })
})

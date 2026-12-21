/**
 * THE PROJECT ROUTE ANSWERS THE CLIENT TYPE, NEVER THE RAW ROW
 * ============================================================
 * GET/PUT /api/projects/[id] spread the raw Prisma Project row (plus relations)
 * into the response. The raw row carries `jwtSecret` — the key that signs any
 * end user's identity for the whole project, frequently stored in plaintext —
 * plus the domain verification token and internal state. The route answers to
 * every VIEWER, so each of them (and the browser cache, and any extension on
 * the console page) received the material to mint arbitrary end-user tokens.
 *
 * The route now selects exactly the client type's fields, so the secret never
 * leaves the database layer. This drives the REAL handlers (auth wrapper
 * delegated — its decision is pinned elsewhere; the shape is what is under
 * test) against a real database.
 */

import { randomUUID } from 'crypto'

let currentUserId = ''
jest.mock('@/lib/auth/route-protection', () => {
  const actual = jest.requireActual('@/lib/auth/route-protection')
  return {
    ...actual,
    withAuth: (handler: any) => async (request: any, ctx: any = {}) =>
      handler(request, { user: { userId: currentUserId }, params: ctx.params }),
  }
})

import { prisma } from '@/lib/db/prisma'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

const SECRET = `route-shape-secret-${'s'.repeat(32)}`
let ownerId = ''
let projectId = ''

const SECRET_FIELDS = [
  'jwtSecret',
  'anonKey',
  'domainVerificationToken',
  'projectBrain',
  'architecturalMemory',
  'authManifest',
  'workerContainerId',
]

function req(method: string, body?: unknown): any {
  return {
    method,
    url: `http://localhost:3000/api/projects/${projectId}`,
    nextUrl: { pathname: `/api/projects/${projectId}` },
    headers: new Headers(),
    cookies: { get: () => undefined },
    json: async () => body ?? {},
  }
}

beforeAll(async () => {
  assertSafeTestDatabase()
  ownerId = (
    await prisma.user.create({
      data: { email: `shape-${randomUUID()}@test.invalid`, name: 'Shape Test' },
      select: { id: true },
    })
  ).id
  projectId = (
    await prisma.project.create({
      data: {
        name: `shape-${randomUUID().slice(0, 8)}`,
        userId: ownerId,
        jwtSecret: SECRET,
        domainVerificationToken: 'dvt-not-for-clients',
      },
      select: { id: true },
    })
  ).id
  currentUserId = ownerId
}, 120_000)

afterAll(async () => {
  await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
})

describe('GET /api/projects/[id]', () => {
  it('answers the client fields and NOT the signing secret or internals', async () => {
    const { GET } = await import('@/app/api/projects/[id]/route')
    const res: any = await GET(req('GET') as any, {} as any)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.success).toBe(true)
    expect(body.data.id).toBe(projectId)
    expect(typeof body.data.storageLimit).toBe('number')
    expect(body.data.metrics.totalTables).toBe(0)
    // Every member reads this, and Connect → Postgres warns about other
    // projects only where it says the database is shared.
    expect(body.data.databaseTenancy).toBe('shared')

    for (const field of SECRET_FIELDS) {
      expect(body.data[field]).toBeUndefined()
    }
    expect(JSON.stringify(body)).not.toContain(SECRET)
    // Relations are not part of the client type and must not ride along.
    expect(body.data.tables).toBeUndefined()
    expect(body.data.workspaces).toBeUndefined()
    expect(body.data.user).toBeUndefined()
  }, 60_000)
})

describe('a failed publish, read again', () => {
  afterAll(async () => {
    await prisma.project
      .update({ where: { id: projectId }, data: { projectStatus: 'PRIVATE', deploymentError: null } })
      .catch(() => {})
  })

  it('answers why the last publish failed, so the Deploy page can still say it after a reload', async () => {
    await prisma.project.update({
      where: { id: projectId },
      data: { projectStatus: 'FAILED', deploymentError: 'Table "orders" has no primary key.' },
    })
    const { GET } = await import('@/app/api/projects/[id]/route')
    const res: any = await GET(req('GET') as any, {} as any)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.projectStatus).toBe('FAILED')
    expect(body.data.deploymentError).toBe('Table "orders" has no primary key.')
  }, 60_000)
})

describe('the API address GET /api/projects/[id] answers', () => {
  const API_VARIABLE = 'PUBLIC_API_ORIGIN_US_EAST_1'
  const savedEdition = process.env.BACKENLY_EDITION
  let regionalId = ''

  // Regions are Backenly Cloud's, and this block needs a second project, which
  // the single-tenant edition (one deployment, one project) would not resolve.
  beforeAll(() => {
    process.env.BACKENLY_EDITION = 'cloud'
  })

  afterAll(async () => {
    if (savedEdition === undefined) delete process.env.BACKENLY_EDITION
    else process.env.BACKENLY_EDITION = savedEdition
    delete process.env[API_VARIABLE]
    if (regionalId) await prisma.project.delete({ where: { id: regionalId } }).catch(() => {})
  })

  const get = async (id: string) => {
    const { GET } = await import('@/app/api/projects/[id]/route')
    const request = { ...req('GET'), url: `http://localhost:3000/api/projects/${id}`, nextUrl: { pathname: `/api/projects/${id}` } }
    const res: any = await GET(request as any, {} as any)
    expect(res.status).toBe(200)
    return { request, data: (await res.json()).data }
  }

  it("is this host for a home project and the region's own address for one elsewhere", async () => {
    const { resolvePublicBaseUrl } = await import('@/lib/services/public-url')
    const home = await get(projectId)
    expect(home.data.apiBaseUrl).toBe(`${resolvePublicBaseUrl(home.request as any)}/api/v1/${projectId}`)

    regionalId = (
      await prisma.project.create({
        data: { name: `shape-region-${randomUUID().slice(0, 8)}`, userId: ownerId, region: 'us-east-1' },
        select: { id: true },
      })
    ).id

    // No address configured for the region: none is shown, never the home one.
    delete process.env[API_VARIABLE]
    expect((await get(regionalId)).data.apiBaseUrl).toBeNull()

    process.env[API_VARIABLE] = 'https://us-east-1.api.example.test'
    expect((await get(regionalId)).data.apiBaseUrl).toBe(`https://us-east-1.api.example.test/api/v1/${regionalId}`)
  }, 60_000)
})

describe('PUT /api/projects/[id]', () => {
  it('updates and answers the same clean shape', async () => {
    const { PUT } = await import('@/app/api/projects/[id]/route')
    const res: any = await PUT(req('PUT', { name: 'renamed-by-shape-test' }) as any, {} as any)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.name).toBe('renamed-by-shape-test')
    for (const field of SECRET_FIELDS) {
      expect(body.data[field]).toBeUndefined()
    }
    expect(JSON.stringify(body)).not.toContain(SECRET)
  }, 60_000)
})

/**
 * The project routes answered apiRequests, avgLatency and errorCount (and
 * activeUsers, lastMetricsUpdate) from Project columns nothing ever writes, so
 * every project read 0 requests however much traffic it served, and
 * totalFunctions was hard-coded to 0 (production audit 2026-12-05, D15). The
 * never-written fields are gone and totalFunctions counts the functions.
 */
describe('the usage GET /api/projects and GET /api/projects/[id] answer', () => {
  const NEVER_WRITTEN = ['apiRequests', 'avgLatency', 'errorCount', 'activeUsers', 'lastMetricsUpdate']
  const savedEdition = process.env.BACKENLY_EDITION

  beforeAll(async () => {
    // The listing below needs an edition that lists an account's projects.
    process.env.BACKENLY_EDITION = 'cloud'
    for (const name of ['send-receipt', 'nightly-digest']) {
      await prisma.aiFunction.create({
        data: { projectId, name, description: name, generatedCode: 'return null', triggerType: 'manual' },
      })
    }
  })

  afterAll(async () => {
    if (savedEdition === undefined) delete process.env.BACKENLY_EDITION
    else process.env.BACKENLY_EDITION = savedEdition
    await prisma.aiFunction.deleteMany({ where: { projectId } }).catch(() => {})
  })

  const expectUsage = (project: any) => {
    expect(project.metrics.totalFunctions).toBe(2)
    for (const field of NEVER_WRITTEN) {
      expect(project[field]).toBeUndefined()
      expect(project.metrics[field]).toBeUndefined()
    }
  }

  it('the single project counts its functions and carries no never-written usage', async () => {
    const { GET } = await import('@/app/api/projects/[id]/route')
    const res: any = await GET(req('GET') as any, {} as any)
    expect(res.status).toBe(200)
    expectUsage((await res.json()).data)
  }, 60_000)

  it('the list does the same for each project', async () => {
    const { GET } = await import('@/app/api/projects/route')
    const request = { ...req('GET'), url: 'http://localhost:3000/api/projects', nextUrl: new URL('http://localhost:3000/api/projects') }
    const res: any = await GET(request as any, {} as any)
    expect(res.status).toBe(200)
    const listed = (await res.json()).data.find((p: any) => p.id === projectId)
    expect(listed).toBeDefined()
    expectUsage(listed)
  }, 60_000)
})

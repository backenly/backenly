/**
 * WHAT MONITORING → LOGS ANSWERS
 * ==============================
 * The console's log explorer (GET /api/logs, components/monitoring/LogsPane.tsx)
 * read against a real database through the real route, with a real platform
 * session for the project.
 *
 *   - Choosing a level kept counting the other levels as 0: the counts beside
 *     each level in the Level menu were taken with the level applied.
 */

// The console's routes read the session through next/headers, which only a
// real Next request carries. The session behind the token is a real row.
let mockSessionToken = ''
jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'auth-token' && mockSessionToken ? { value: mockSessionToken } : undefined),
  }),
  headers: async () => new Map<string, string>(),
}))

import '@/tests/helpers/real-web-standard'
import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createSession } from '@/lib/auth/session'
import { GET } from '@/app/api/logs/route'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

const originalEdition = process.env.BACKENLY_EDITION
let ownerId = ''
let sessionToken = ''
let projectId = ''
const MINUTE = 60_000
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE)

interface LogsAnswer {
  logs: Array<{ type: string; severity: string; message: string; endpoint: string | null; statusCode: number | null }>
  pagination: { total: number }
  stats: { total: number; error: number; warning: number; info: number; debug: number }
}

/** GET /api/logs for the project, as the console asks it (the range covers the last hour). */
async function logs(query: Record<string, string> = {}): Promise<LogsAnswer> {
  mockSessionToken = sessionToken
  const qs = new URLSearchParams({
    projectId,
    startDate: ago(60).toISOString(),
    endDate: new Date(Date.now() + MINUTE).toISOString(),
    ...query,
  })
  const url = `http://localhost:3000/api/logs?${qs}`
  const headers: Record<string, string> = { authorization: `Bearer ${sessionToken}`, 'x-project-id': projectId }
  const res: any = await GET({
    method: 'GET',
    url,
    nextUrl: new URL(url),
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    cookies: { get: () => undefined },
  } as any)
  expect(res.status).toBe(200)
  return res.json()
}

async function request(path: string, statusCode: number, minutesAgo: number, method = 'GET'): Promise<void> {
  await prisma.apiRequestLog.create({
    data: { projectId, userId: ownerId, method, path, statusCode, duration: 40, timestamp: ago(minutesAgo) },
  })
}

beforeAll(async () => {
  assertSafeTestDatabase()
  process.env.BACKENLY_EDITION = 'cloud'
  const email = `logs-explorer-${randomUUID()}@test.invalid`
  ownerId = (await prisma.user.create({ data: { email, name: 'Logs Explorer' }, select: { id: true } })).id
  sessionToken = (await createSession(ownerId, email, 'user')).token
  projectId = (await prisma.project.create({ data: { name: `logs-${randomUUID().slice(0, 8)}`, userId: ownerId }, select: { id: true } })).id

  // The project's API traffic: two successes, a refused sign-in, a server error.
  await request('/db/products', 200, 5)
  await request('/auth/signup', 200, 4, 'POST')
  await request('/auth/signin', 401, 3, 'POST')
  await request('/db/orders', 500, 2, 'POST')
}, 60_000)

afterAll(async () => {
  await prisma.apiRequestLog.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.session.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
})

describe('the Level menu', () => {
  it('counts every level while one is chosen', async () => {
    const all = await logs()
    const errors = await logs({ severity: 'error' })
    // The page is the errors.
    expect(errors.logs.every((l) => l.severity === 'error')).toBe(true)
    expect(errors.pagination.total).toBe(all.stats.error)
    // The menu still says how many of each level there are.
    expect(errors.stats.warning).toBe(all.stats.warning)
    expect(errors.stats.info).toBe(all.stats.info)
    expect(errors.stats.warning).toBeGreaterThan(0)
    expect(errors.stats.info).toBeGreaterThan(0)
  })
})

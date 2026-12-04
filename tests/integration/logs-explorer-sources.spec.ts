/**
 * WHAT MONITORING → LOGS ANSWERS
 * ==============================
 * The console's log explorer (GET /api/logs, components/monitoring/LogsPane.tsx)
 * read against a real database through the real route, with a real platform
 * session for the project.
 *
 *   - Choosing a level kept counting the other levels as 0: the counts beside
 *     each level in the Level menu were taken with the level applied.
 *   - Of the five sources only API ever had rows: Auth, Functions, Database
 *     and System read the Log table, where nothing writes a project's auth,
 *     function, database or system events. Functions read the function runs
 *     (ai_function_logs), Auth the requests to the end-user auth API, and
 *     Database and System are no longer offered.
 *   - Each question to the dashboard assistant showed as API traffic
 *     ("POST /api/ai/chat -> 200"), which Monitoring and Overview leave out.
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
import { LOG_SOURCES } from '@/components/monitoring/data'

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
  // Backenly's own call, as the assistant's rate limiter recorded each question.
  await request('/api/ai/chat', 200, 1, 'POST')

  // A row-update function that ran once and failed once.
  const fn = await prisma.aiFunction.create({
    data: {
      projectId,
      name: 'order-shipped',
      description: 'Emails the customer when an order ships',
      generatedCode: 'export default async () => {}',
      triggerType: 'on_db_update',
      triggerTable: 'orders',
    },
    select: { id: true },
  })
  await prisma.aiFunctionLog.create({
    data: { functionId: fn.id, projectId, success: true, logs: [], durationMs: 12, triggerType: 'on_db_update', createdAt: ago(6) },
  })
  await prisma.aiFunctionLog.create({
    data: {
      functionId: fn.id,
      projectId,
      success: false,
      logs: [],
      error: 'Resend answered 422: the from address is not verified\n    at send (fn.js:3)',
      durationMs: 30,
      triggerType: 'on_db_update',
      createdAt: ago(1),
    },
  })
}, 60_000)

afterAll(async () => {
  await prisma.aiFunctionLog.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.aiFunction.deleteMany({ where: { projectId } }).catch(() => {})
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

describe('the sources', () => {
  it('Functions lists the function’s runs, and its name finds them, as the Functions page links it', async () => {
    const runs = await logs({ type: 'function', search: 'order-shipped' })
    expect(runs.pagination.total).toBe(2)
    expect(runs.logs.map((l) => l.type)).toEqual(['function', 'function'])
    // Newest first: the failure, with the first line of its error.
    expect(runs.logs[0]).toMatchObject({
      severity: 'error',
      message: 'order-shipped failed (on update): Resend answered 422: the from address is not verified',
    })
    expect(runs.logs[1]).toMatchObject({ severity: 'info', message: 'order-shipped ran (on update)' })
    expect(runs.stats).toMatchObject({ error: 1, info: 1, warning: 0 })
  })

  it('Auth lists the requests to the end-user auth API, and nothing else', async () => {
    const auth = await logs({ type: 'auth' })
    expect(auth.logs.map((l) => [l.type, l.endpoint, l.statusCode])).toEqual([
      ['auth', '/auth/signin', 401],
      ['auth', '/auth/signup', 200],
    ])
    expect(auth.stats).toMatchObject({ warning: 1, info: 1, error: 0 })
  })

  it('All has every request once, and the function runs', async () => {
    const all = await logs()
    expect(all.logs.filter((l) => l.type === 'api')).toHaveLength(4)
    expect(all.logs.filter((l) => l.type === 'function')).toHaveLength(2)
    expect(all.pagination.total).toBe(6)
  })

  it('offers only sources that have rows to show', () => {
    expect(LOG_SOURCES.map((s) => s.value)).toEqual(['all', 'api', 'auth', 'function'])
  })
})

describe('Backenly’s own calls', () => {
  it('are not the project’s API traffic', async () => {
    const all = await logs()
    expect(all.logs.some((l) => (l.endpoint ?? '').startsWith('/api/'))).toBe(false)
    const api = await logs({ type: 'api' })
    expect(api.pagination.total).toBe(4)
    expect(api.stats).toMatchObject({ error: 1, warning: 1, info: 2 })
  })
})

/**
 * EVERY SURFACE COUNTS WHAT THE API SERVES THE SAME WAY
 * =====================================================
 * For one project the Deploy page said "38 endpoints" while `backenly status`
 * and read_backend_state said "6 endpoints". Deploy's number came from
 * GET /api/projects/[id]/state: five per REST table, six for auth, one per
 * function of any trigger (a row-change function has no URL). The CLI's came
 * from GET /api/cli/overview: the REST tables. Both now answer the same two
 * counts, named for what they count (lib/api/api-surface.ts): the tables on the
 * REST API and the functions that answer HTTP.
 *
 * Both routes as they run, against a real database: the state route with a
 * real platform session, the CLI route with a real MCP key.
 */

import { randomBytes, randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createSession } from '@/lib/auth/session'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { GET as stateGET } from '@/app/api/projects/[id]/state/route'
import { GET as overviewGET } from '@/app/api/cli/overview/route'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

let userId = ''
let projectId = ''
let schema = ''
let sessionToken = ''
let rawKey = ''

beforeAll(async () => {
  assertSafeTestDatabase()
  const email = `surface-${randomUUID()}@test.invalid`
  userId = (await prisma.user.create({ data: { email }, select: { id: true } })).id
  sessionToken = (await createSession(userId, email, 'user')).token
  projectId = (await prisma.project.create({ data: { name: `surface-${randomUUID().slice(0, 8)}`, userId }, select: { id: true } })).id
  schema = `workspace_${projectId}`
  const raw = (sql: string) => prisma.$executeRawUnsafe(sql)
  await raw(`CREATE SCHEMA "${schema}"`)
  // Two tables on the REST API; the end-user users table is served by /auth, not there.
  await raw(`CREATE TABLE "${schema}"."orders" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), total numeric)`)
  await raw(`CREATE TABLE "${schema}"."products" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text)`)
  await raw(`CREATE TABLE "${schema}"."users" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text)`)
  // Registered as a build registers them, so the state route reads a built project.
  await prisma.table.createMany({
    data: ['orders', 'products', 'users'].map((name) => ({ projectId, name, schema })),
  })
  // A function a row change runs (no URL) and one that answers HTTP.
  await prisma.aiFunction.createMany({
    data: [
      { projectId, name: 'order-shipped', description: 'Emails on shipping', generatedCode: 'export default async () => {}', triggerType: 'on_db_update', triggerTable: 'orders' },
      { projectId, name: 'checkout', description: 'Starts a checkout', generatedCode: 'export default async () => {}', triggerType: 'manual', triggerTable: 'POST /checkout' },
    ],
  })
  // An MCP key, as app/api/projects/[id]/mcp/keys/route.ts mints it.
  rawKey = `mcp_live_${randomBytes(32).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'MCP Key',
      keyHash: hashApiKey(rawKey),
      keyPrefix: rawKey.substring(0, 16),
      projectId,
      userId,
      permissions: ['read', 'write', 'admin'],
      capabilities: [],
      rateLimit: 600,
      keyType: 'mcp',
      scope: 'mcp',
      serviceRole: true,
    },
  })
}, 60_000)

afterAll(async () => {
  // The guard records the CLI call's usage without waiting for it: let it land, then remove it.
  await new Promise((resolve) => setTimeout(resolve, 300))
  const keys = await prisma.apiKey.findMany({ where: { projectId }, select: { id: true } })
  await prisma.apiKeyUsage.deleteMany({ where: { apiKeyId: { in: keys.map((k) => k.id) } } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.aiFunction.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.session.deleteMany({ where: { userId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
})

async function state(): Promise<Record<string, any>> {
  const url = `http://localhost:3000/api/projects/${projectId}/state`
  const res: any = await stateGET(
    { url, nextUrl: new URL(url), method: 'GET', headers: new Headers(), cookies: { get: (n: string) => (n === 'auth-token' ? { value: sessionToken } : undefined) } } as any,
    { params: Promise.resolve({ id: projectId }) },
  )
  expect(res.status).toBe(200)
  return res.json()
}

async function overview(): Promise<Record<string, any>> {
  const url = 'http://localhost:3000/api/cli/overview'
  const res: any = await overviewGET({
    url,
    nextUrl: new URL(url),
    method: 'GET',
    headers: { get: (k: string) => (k.toLowerCase() === 'x-api-key' ? rawKey : null) },
  } as any)
  expect(res.status).toBe(200)
  return res.json()
}

it('the Deploy page and the CLI count the same tables and HTTP functions', async () => {
  const s = await state()
  const o = await overview()
  expect(s.restTableCount).toBe(2)
  expect(s.httpFunctionCount).toBe(1)
  expect(o.counts).toMatchObject({ restTables: 2, httpFunctions: 1 })
  // The CLI's old field keeps its meaning, the tables on the REST API.
  expect(o.counts.endpoints).toBe(2)
  // No number counts a row-change function as an endpoint any more.
  expect(s.endpointCount).toBeUndefined()
})

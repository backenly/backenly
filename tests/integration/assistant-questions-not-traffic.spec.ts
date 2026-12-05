/**
 * THE ASSISTANT'S QUESTIONS ARE NOT THE PROJECT'S API TRAFFIC
 * ===========================================================
 * The dashboard assistant's rate limiter (lib/middleware/rateLimiter.ts)
 * counted questions by writing each one into the project's request log
 * (api_request_logs, path /api/ai/chat, 200 in 0 ms), the table Monitoring,
 * Logs and `backenly logs` read as the project's own traffic. So every
 * question showed as "POST /api/ai/chat -> 200" wherever a reader did not
 * remember to leave /api/ paths out.
 *
 * The limit is now counted in the deployment's rate-limit store, as every other
 * limit is, and nothing is written to the request log. `backenly logs` leaves
 * out the rows written before (the request log is never pruned).
 */

import { randomBytes, randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { enforceAiChatRateLimit } from '@/lib/middleware/rateLimiter'
import { reset as resetLimit } from '@/lib/security/auth-rate-limit'
import { GET as cliLogs } from '@/app/api/cli/logs/route'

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

beforeAll(async () => {
  assertSafeTestDatabase()
  userId = (await prisma.user.create({ data: { email: `assistant-${randomUUID()}@test.invalid` }, select: { id: true } })).id
  projectId = (await prisma.project.create({ data: { name: `assistant-${randomUUID().slice(0, 8)}`, userId }, select: { id: true } })).id
}, 60_000)

afterAll(async () => {
  // The guard records the CLI call's usage without waiting for it: let it land, then remove it.
  await new Promise((resolve) => setTimeout(resolve, 300))
  const keys = await prisma.apiKey.findMany({ where: { projectId }, select: { id: true } })
  await prisma.apiKeyUsage.deleteMany({ where: { apiKeyId: { in: keys.map((k) => k.id) } } }).catch(() => {})
  await prisma.apiRequestLog.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
})

describe('the assistant’s rate limit', () => {
  // The limiter stands aside under jest (NODE_ENV test, ENGINE_MODE
  // integration); these questions are counted as they are on a server.
  const saved = { node: process.env.NODE_ENV, engine: process.env.ENGINE_MODE }
  beforeAll(async () => {
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    delete process.env.ENGINE_MODE
    await resetLimit(`ai-route:/api/ai/chat:${userId}`)
  })
  afterAll(() => {
    ;(process.env as Record<string, string | undefined>).NODE_ENV = saved.node
    if (saved.engine === undefined) delete process.env.ENGINE_MODE
    else process.env.ENGINE_MODE = saved.engine
  })

  it('still refuses the 21st question in a minute, and writes nothing to the project’s request log', async () => {
    for (let i = 0; i < 20; i++) {
      expect((await enforceAiChatRateLimit(userId, projectId)).allowed).toBe(true)
    }
    const refused = await enforceAiChatRateLimit(userId, projectId)
    expect(refused.allowed).toBe(false)
    expect(refused.retryAfter).toBeGreaterThan(0)
    expect(await prisma.apiRequestLog.count({ where: { projectId } })).toBe(0)
  })
})

describe('backenly logs', () => {
  it('leaves out Backenly’s own calls the limiter wrote before', async () => {
    await prisma.apiRequestLog.createMany({
      data: [
        { projectId, userId, method: 'GET', path: '/db/products', statusCode: 200, duration: 30 },
        { projectId, userId, method: 'POST', path: '/api/ai/chat', statusCode: 200, duration: 0 },
      ],
    })
    // An MCP key, as app/api/projects/[id]/mcp/keys/route.ts mints it.
    const raw = `mcp_live_${randomBytes(32).toString('hex')}`
    await prisma.apiKey.create({
      data: {
        name: 'MCP Key',
        keyHash: hashApiKey(raw),
        keyPrefix: raw.substring(0, 16),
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
    const url = 'http://localhost:3000/api/cli/logs?limit=50'
    const res: any = await cliLogs({
      url,
      nextUrl: new URL(url),
      method: 'GET',
      headers: { get: (k: string) => (k.toLowerCase() === 'x-api-key' ? raw : null) },
    } as any)
    expect(res.status).toBe(200)
    const body = await res.json()
    const paths = body.logs.map((r: { path: string }) => r.path)
    expect(paths).toContain('/db/products')
    expect(paths).not.toContain('/api/ai/chat')
  })
})

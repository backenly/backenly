/**
 * THE AUTH USER DRAWER SHOWS THE PERSON'S SESSIONS
 * ================================================
 * The drawer's "Sign-in logs" link opened Monitoring filtered by the person's
 * email, which no log line carries, so it was always empty. Every sign-in
 * starts a session in the project's `_sessions` table
 * (lib/auth/end-user-sessions.ts); GET /api/auth/users/{userId}/sessions reads
 * that person's live ones, read-only, for the drawer: when each started and
 * how, when it was refreshed, when it ends, and the browser. Not the address
 * it came from.
 *
 * The real route with a real platform session, against sessions started the
 * way sign-in starts them.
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
import { startEndUserSession, revokeSession } from '@/lib/auth/end-user-sessions'
import { GET } from '@/app/api/auth/users/[userId]/sessions/route'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

const CHROME_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
let ownerId = ''
let sessionToken = ''
let projectId = ''
let schema = ''
const endUser = randomUUID()

async function sessions(userId: string) {
  mockSessionToken = sessionToken
  const url = `http://localhost:3000/api/auth/users/${userId}/sessions`
  const headers: Record<string, string> = { authorization: `Bearer ${sessionToken}`, 'x-project-id': projectId }
  const res: any = await GET(
    { method: 'GET', url, nextUrl: new URL(url), headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }, cookies: { get: () => undefined } } as any,
    { params: Promise.resolve({ userId }) },
  )
  return { status: res.status, body: await res.json() }
}

beforeAll(async () => {
  assertSafeTestDatabase()
  const email = `sessions-${randomUUID()}@test.invalid`
  ownerId = (await prisma.user.create({ data: { email, name: 'Sessions Owner' }, select: { id: true } })).id
  sessionToken = (await createSession(ownerId, email, 'user')).token
  projectId = (await prisma.project.create({ data: { name: `sessions-${randomUUID().slice(0, 8)}`, userId: ownerId }, select: { id: true } })).id
  schema = `workspace_${projectId}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
  const start = (method: 'password' | 'otp', lifetimeDays: number | null) =>
    startEndUserSession({
      db: prisma as any,
      schemaName: schema,
      projectId,
      secret: 's'.repeat(48),
      user: { id: endUser, email: 'maya@example.test' },
      method,
      lifetimeDays,
      userAgent: CHROME_MAC,
      ip: '203.0.113.7',
    })
  await start('password', null)
  await start('otp', 30)
  // A session signed out is not one the person is signed in on.
  const ended = await start('password', null)
  await revokeSession(prisma as any, schema, ended.sessionId, 'signed out', endUser)
}, 60_000)

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.session.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
})

it('lists the person’s live sessions, newest first, with how and until when, and no address', async () => {
  const { status, body } = await sessions(endUser)
  expect(status).toBe(200)
  expect(body.sessions).toHaveLength(2)
  const [newest, older] = body.sessions
  expect(newest).toMatchObject({ method: 'otp', userAgent: CHROME_MAC, refreshedAt: null })
  expect(typeof newest.endsAt).toBe('string')
  expect(older).toMatchObject({ method: 'password', endsAt: null })
  expect(JSON.stringify(body)).not.toContain('203.0.113.7')
})

it('answers an empty list for someone with no session', async () => {
  const { status, body } = await sessions(randomUUID())
  expect(status).toBe(200)
  expect(body.sessions).toEqual([])
})

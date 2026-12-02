/**
 * A FUNCTION'S verifyToken HONOURS SIGN-OUT AND BLOCKING
 * =====================================================
 *
 * A route function's verifyToken answered for any token the project signed, by
 * its signature alone. A signed-out user's session (its jti revoked by
 * /auth/logout) and a blocked user's kept working for a function that verified
 * the token and then acted as the service role, for up to the session's seven
 * days, though every data door and the caller's own database identity refuse
 * both (server/lib/end-user-identity.ts). Found by the review of #931.
 *
 * Real database, real end-user sessions (signEndUserToken) signed out through
 * /auth/logout's own path (logoutEndUser), the real runner. Covered: verifyToken
 * on a token in a header, a cookie, the body and an owner's test event, and
 * jsonwebtoken.verify with the withheld secret. Each session is checked once
 * per request, and at most four besides the caller's own. A token with no
 * project claim, which only code holding the project's secret signs, is read
 * by its signature as it always was.
 */

import '@/tests/helpers/real-web-standard'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as jsonwebtoken from 'jsonwebtoken'
import { Client } from 'pg'
import { prisma } from '@/lib/db'
import { signEndUserToken } from '@/lib/auth/end-user-session'
import { logoutEndUser } from '@/lib/services/end-user-auth-flows'
import { executeRouteModuleFunction } from '@/lib/services/ai-functions/route-module-runner'
import { forgetFunctionDbClient, functionRoleName } from '@/lib/services/ai-functions/function-db-role'

jest.setTimeout(120_000)

const jwt: typeof jsonwebtoken = (jsonwebtoken as any).default ?? jsonwebtoken
const SECRET = 'verify-token-sign-out-secret-not-a-real-one'
const LIVE = randomUUID()
const BLOCKED = randomUUID()
let ownerId = ''
let projectId = ''
const schema = () => `workspace_${projectId}`

async function sql(text: string, params: unknown[] = []): Promise<any[]> {
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    return (await client.query(text, params)).rows
  } finally {
    await client.end()
  }
}

beforeAll(async () => {
  for (const file of ['scripts/setup-direct-access.sql', 'scripts/sql/function-roles.sql']) {
    execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', file, '-d', process.env.TEST_DATABASE_URL!], { stdio: 'pipe' })
  }
  ownerId = (await prisma.user.create({ data: { email: `verify-${randomUUID()}@example.test`, name: 'owner' }, select: { id: true } })).id
  projectId = (
    await prisma.project.create({
      data: { name: `verify-${randomUUID().slice(0, 8)}`, userId: ownerId, jwtSecret: SECRET },
      select: { id: true },
    })
  ).id
  const s = schema()
  await sql(`
    CREATE SCHEMA "${s}";
    CREATE TABLE "${s}".users (id uuid PRIMARY KEY, email text, role text NOT NULL DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false);
    CREATE TABLE "${s}"."_token_blacklist" (jti text PRIMARY KEY, expires_at timestamptz NOT NULL, revoked_at timestamptz NOT NULL DEFAULT now());
  `)
  await sql(`INSERT INTO "${s}".users (id, email, is_blocked) VALUES ($1, 'live@example.test', false), ($2, 'blocked@example.test', true)`, [LIVE, BLOCKED])
})

afterAll(async () => {
  if (projectId) {
    await forgetFunctionDbClient(projectId).catch(() => {})
    await sql(`DROP SCHEMA IF EXISTS "${schema()}" CASCADE`).catch(() => {})
    const r = functionRoleName(schema())
    await sql(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN
                 EXECUTE 'DROP OWNED BY ${r}'; EXECUTE 'DROP ROLE ${r}'; END IF; END $$`).catch(() => {})
    await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  }
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
})

const whoAmI = `
  import { verifyToken } from '@backenly/functions'

  export async function POST(request) {
    const payload = verifyToken((request.headers.get('authorization') || '').replace(/^Bearer /i, ''))
    return Response.json({ userId: payload ? String(payload.userId) : null })
  }
`

/** What a function that verifies the caller's token sees. */
async function seenAs(token: string): Promise<string | null> {
  const { returnValue } = await executeRouteModuleFunction(whoAmI, projectId, { type: 'http', data: {} }, 'POST /fn/whoami', {
    authMaterial: { jwtSecret: SECRET, adminKey: null },
    headers: { authorization: `Bearer ${token}` },
  })
  return (returnValue as { body: { userId: string | null } }).body.userId
}

const session = (id: string, email: string) => signEndUserToken(SECRET, projectId, { id, email, role: 'user' }, null)
const liveSession = () => session(LIVE, 'live@example.test')

/** Sign a session out the way /auth/logout does. */
async function signOut(token: string): Promise<void> {
  expect((await logoutEndUser(projectId, token)).status).toBe(200)
}

it('answers for a live session (the control)', async () => {
  expect(await seenAs(liveSession())).toBe(LIVE)
})

it('is null for a session its user signed out of', async () => {
  const token = liveSession()
  expect(await seenAs(token)).toBe(LIVE)
  await signOut(token)
  expect(await seenAs(token)).toBeNull()
})

it("is null for a blocked user's session", async () => {
  expect(await seenAs(session(BLOCKED, 'blocked@example.test'))).toBeNull()
})

it('still reads a token with no project claim by its signature, as before', async () => {
  const legacy = jwt.sign({ userId: 'legacy-1' }, SECRET, { algorithm: 'HS256' })
  expect(await seenAs(legacy)).toBe('legacy-1')
})

/** Every way function code reads a token: verifyToken in each place a request carries one, and jsonwebtoken. */
const everyReading = `
  import jwt from 'jsonwebtoken'
  import { verifyToken } from '@backenly/functions'

  const seen = (token) => {
    const payload = token ? verifyToken(token) : null
    return payload ? String(payload.userId) : null
  }
  const signature = (token) => {
    try {
      return String(jwt.verify(token, process.env.JWT_SECRET).userId)
    } catch {
      return null
    }
  }

  export async function POST(request) {
    const body = await request.json().catch(() => ({}))
    const header = (request.headers.get('authorization') || '').replace(/^Bearer /i, '')
    const cookie = (request.headers.get('cookie') || '').replace(/^session=/, '')
    return Response.json({
      header: seen(header),
      jsonwebtoken: header ? signature(header) : null,
      cookie: seen(cookie),
      body: seen(body.session),
    })
  }
`

async function readings(opts: { header?: string; cookie?: string; body?: string }) {
  const headers: Record<string, string> = {}
  if (opts.header) headers.authorization = `Bearer ${opts.header}`
  if (opts.cookie) headers.cookie = `session=${opts.cookie}`
  const { returnValue } = await executeRouteModuleFunction(
    everyReading,
    projectId,
    { type: 'http', data: opts.body ? { session: opts.body } : {} },
    'POST /fn/readings',
    { authMaterial: { jwtSecret: SECRET, adminKey: null }, headers },
  )
  return (returnValue as { body: Record<string, string | null> }).body
}

it('answers jsonwebtoken.verify with the withheld secret as verifyToken: the live session, never a signed-out one', async () => {
  const token = liveSession()
  expect(await readings({ header: token })).toMatchObject({ header: LIVE, jsonwebtoken: LIVE })
  await signOut(token)
  expect(await readings({ header: token })).toMatchObject({ header: null, jsonwebtoken: null })
})

it('reads a signed-out session as no session in a cookie and in the body too', async () => {
  const live = liveSession()
  expect(await readings({ cookie: live, body: live })).toMatchObject({ cookie: LIVE, body: LIVE })
  const out = liveSession()
  await signOut(out)
  expect(await readings({ cookie: out, body: out })).toMatchObject({ cookie: null, body: null })
})

it("reads a session in an owner's test event as the user while it is live, and as no one once signed out", async () => {
  const run = async (token: string) => {
    const { returnValue } = await executeRouteModuleFunction(whoAmI, projectId, { type: 'manual', data: { token } }, 'POST /fn/whoami', {
      testRun: true,
      authMaterial: { jwtSecret: SECRET, adminKey: null },
    })
    return (returnValue as { body: { userId: string | null } }).body.userId
  }
  const token = liveSession()
  expect(await run(token)).toBe(LIVE)
  await signOut(token)
  expect(await run(token)).toBeNull()
})

it("checks the caller's session and at most four others a request carries, so a request cannot buy a database read per token", async () => {
  const caller = liveSession()
  const others = Array.from({ length: 6 }, () => liveSession())
  const code = `
    import { verifyToken } from '@backenly/functions'
    export async function POST(request) {
      const body = await request.json()
      const caller = verifyToken((request.headers.get('authorization') || '').replace(/^Bearer /i, ''))
      return Response.json({
        caller: caller ? String(caller.userId) : null,
        verified: Object.keys(body).filter((name) => verifyToken(body[name])),
      })
    }
  `
  const data = Object.fromEntries(others.map((token, i) => [`t${i + 1}`, token]))
  const { returnValue } = await executeRouteModuleFunction(code, projectId, { type: 'http', data }, 'POST /fn/many', {
    authMaterial: { jwtSecret: SECRET, adminKey: null },
    headers: { authorization: `Bearer ${caller}` },
  })
  expect((returnValue as { body: unknown }).body).toEqual({ caller: LIVE, verified: ['t1', 't2', 't3', 't4'] })
})

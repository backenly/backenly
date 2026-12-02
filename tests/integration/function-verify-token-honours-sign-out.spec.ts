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
 * Real database, real end-user sessions (signEndUserToken), the real runner.
 * A token with no project claim, which only code holding the project's secret
 * signs, is read by its signature as it always was.
 */

import '@/tests/helpers/real-web-standard'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as jsonwebtoken from 'jsonwebtoken'
import { Client } from 'pg'
import { prisma } from '@/lib/db'
import { signEndUserToken } from '@/lib/auth/end-user-session'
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

it('answers for a live session (the control)', async () => {
  expect(await seenAs(session(LIVE, 'live@example.test'))).toBe(LIVE)
})

it('is null for a session its user signed out of', async () => {
  const token = session(LIVE, 'live@example.test')
  expect(await seenAs(token)).toBe(LIVE)
  const { jti } = jwt.decode(token) as { jti: string }
  await sql(`INSERT INTO "${schema()}"."_token_blacklist" (jti, expires_at) VALUES ($1, now() + interval '7 days')`, [jti])
  expect(await seenAs(token)).toBeNull()
})

it("is null for a blocked user's session", async () => {
  expect(await seenAs(session(BLOCKED, 'blocked@example.test'))).toBeNull()
})

it('still reads a token with no project claim by its signature, as before', async () => {
  const legacy = jwt.sign({ userId: 'legacy-1' }, SECRET, { algorithm: 'HS256' })
  expect(await seenAs(legacy)).toBe('legacy-1')
})

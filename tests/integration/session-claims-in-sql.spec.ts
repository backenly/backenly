/**
 * THE CALLER'S SESSION, IN SQL
 * ============================
 *
 * A project's own policies and functions decide who may do what, and some of
 * those decisions are about the session rather than the user: a write allowed
 * only from a session that is still signed in, a step allowed only within
 * minutes of signing in. Before this, SQL saw `sub`, `role` and `user_role`
 * alone, one text claim at a time (backenly_jwt_claim).
 *
 * Now both builders of the claims SQL reads carry the session: the token the
 * gateway mints for PostgREST (lib/postgrest/gateway.ts internalClaimsFor) and
 * a function's transaction (lib/services/rls-session.ts jwtClaimsJson). And
 * every schema with sessions has three helpers (lib/postgrest/rls-translation.ts):
 * backenly_jwt(), backenly_auth_time() and backenly_session_is_live().
 *
 * Real PostgreSQL, run as the REST API's `authenticated` role, with the claims
 * set the way PostgREST and the function runner set them, and also set by hand,
 * as a caller who reaches SQL directly could.
 */

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import {
  forgetSessionsTables,
  ensureSessionsTable,
  revokeSession,
  startEndUserSession,
  type SessionClaims,
} from '@/lib/auth/end-user-sessions'
import { jwtClaimsJson } from '@/lib/services/rls-session'
import { functionDbClaims } from '@/lib/services/ai-functions/rls-aware-db'
import { internalClaimsFor } from '@/lib/postgrest/gateway'

const schema = `workspace_${crypto.randomUUID()}`
const SECRET = crypto.randomBytes(32).toString('hex')

/** Run `sql` as `authenticated` with these claims, in one transaction. */
async function asAuthenticated<T = any>(claims: string | null, sql: string, params: unknown[] = []): Promise<T[]> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL ROLE authenticated`)
    if (claims !== null) await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, claims)
    return tx.$queryRawUnsafe<T[]>(sql, ...params)
  })
}

async function signIn(userId: string): Promise<SessionClaims> {
  const started = await startEndUserSession({
    db: prisma,
    schemaName: schema,
    projectId: schema.slice('workspace_'.length),
    secret: SECRET,
    user: { id: userId, email: `${userId}@example.test` },
    method: 'otp',
  })
  return started.claims
}

const claimsOf = (userId: string, session: SessionClaims) =>
  jwtClaimsJson({ userId, isServiceRole: false, userRole: 'user', email: `${userId}@example.test`, session, iat: 1, exp: 2 })

beforeAll(async () => {
  // The REST API's roles are cluster-wide and made by the PostgREST install;
  // made here only where this cluster has never had it.
  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  END $$`)
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
  await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA "${schema}" TO authenticated`)
  await ensureSessionsTable(prisma, schema)
  // A table whose writes the project allows only from a live session.
  await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}".notes (id serial PRIMARY KEY, owner text NOT NULL, body text)`)
  await prisma.$executeRawUnsafe(`ALTER TABLE "${schema}".notes ENABLE ROW LEVEL SECURITY`)
  await prisma.$executeRawUnsafe(
    `CREATE POLICY live_session_writes ON "${schema}".notes FOR INSERT TO authenticated
       WITH CHECK (owner = "${schema}".backenly_jwt_claim('sub') AND "${schema}".backenly_session_is_live())`,
  )
  await prisma.$executeRawUnsafe(`CREATE POLICY own_reads ON "${schema}".notes FOR SELECT TO authenticated USING (owner = "${schema}".backenly_jwt_claim('sub'))`)
  await prisma.$executeRawUnsafe(`GRANT SELECT, INSERT ON "${schema}".notes TO authenticated`)
  await prisma.$executeRawUnsafe(`GRANT USAGE ON SEQUENCE "${schema}".notes_id_seq TO authenticated`)
}, 60_000)

afterAll(async () => {
  forgetSessionsTables()
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
}, 60_000)

describe('the helpers, as the authenticated role', () => {
  it('read every claim, the sign-in time and whether the session is live', async () => {
    const alice = crypto.randomUUID()
    const session = await signIn(alice)
    const [row] = await asAuthenticated(
      claimsOf(alice, session),
      `SELECT "${schema}".backenly_jwt() AS jwt,
              "${schema}".backenly_auth_time() AS auth_time,
              "${schema}".backenly_session_is_live() AS live`,
    )
    expect(row.jwt).toMatchObject({
      role: 'authenticated',
      sub: alice,
      email: `${alice}@example.test`,
      user_role: 'user',
      session_id: session.session_id,
      amr: [{ method: 'otp', timestamp: session.auth_time }],
      aal: 'aal1',
      auth_time: session.auth_time,
    })
    expect(new Date(row.auth_time).getTime()).toBe(session.auth_time * 1000)
    expect(row.live).toBe(true)
  })

  it('say the session is not live once it is revoked', async () => {
    const alice = crypto.randomUUID()
    const session = await signIn(alice)
    await revokeSession(prisma, schema, session.session_id, 'logout')
    const [row] = await asAuthenticated(claimsOf(alice, session), `SELECT "${schema}".backenly_session_is_live() AS live`)
    expect(row.live).toBe(false)
  })

  it('say the session is not live past its absolute limit', async () => {
    const alice = crypto.randomUUID()
    const session = await signIn(alice)
    await prisma.$executeRawUnsafe(`UPDATE "${schema}"."_sessions" SET not_after = now() - interval '1 second' WHERE id = $1::uuid`, session.session_id)
    const [row] = await asAuthenticated(claimsOf(alice, session), `SELECT "${schema}".backenly_session_is_live() AS live`)
    expect(row.live).toBe(false)
  })

  it('answer false, never an error, for no claims, malformed claims, another user\'s session or an unknown one', async () => {
    const alice = crypto.randomUUID()
    const bob = crypto.randomUUID()
    const session = await signIn(alice)
    const live = async (claims: string | null) =>
      (await asAuthenticated(claims, `SELECT "${schema}".backenly_session_is_live() AS live`))[0].live
    expect(await live(null)).toBe(false)
    expect(await live('this is not json')).toBe(false)
    expect(await live('[1,2]')).toBe(false)
    expect(await live(JSON.stringify({ role: 'authenticated', sub: alice }))).toBe(false)
    expect(await live(claimsOf(bob, session))).toBe(false)
    expect(await live(claimsOf(alice, { ...session, session_id: crypto.randomUUID() }))).toBe(false)
    expect(await live(JSON.stringify({ role: 'authenticated', sub: alice, session_id: "x' OR '1'='1" }))).toBe(false)
    const [row] = await asAuthenticated('{}', `SELECT "${schema}".backenly_jwt() AS jwt, "${schema}".backenly_auth_time() AS t`)
    expect(row).toEqual({ jwt: {}, t: null })
  })

  it('cannot read the sessions table themselves, only through the helper', async () => {
    await expect(asAuthenticated(null, `SELECT count(*) FROM "${schema}"."_sessions"`)).rejects.toThrow(/permission denied/)
  })
})

describe("a project's own write policy that requires a live session", () => {
  it('admits a live session and refuses the same claims once the session is revoked, even set by hand', async () => {
    const alice = crypto.randomUUID()
    const session = await signIn(alice)
    const claims = claimsOf(alice, session)
    await asAuthenticated(claims, `INSERT INTO "${schema}".notes (owner, body) VALUES ($1, 'from a live session')`, [alice])
    expect(await asAuthenticated(claims, `SELECT body FROM "${schema}".notes`)).toEqual([{ body: 'from a live session' }])

    await revokeSession(prisma, schema, session.session_id, 'logout')
    await expect(
      asAuthenticated(claims, `INSERT INTO "${schema}".notes (owner, body) VALUES ($1, 'after sign-out')`, [alice]),
    ).rejects.toThrow(/row-level security/)
  })
})

describe('the claims each door hands to SQL', () => {
  const session = {
    sub: 'user-1',
    session_id: crypto.randomUUID(),
    amr: [{ method: 'password' as const, timestamp: 1_700_000_000 }],
    aal: 'aal1' as const,
    auth_time: 1_700_000_000,
  }

  it("carry the session through PostgREST's token for a signed-in user, and nothing of a user otherwise", () => {
    const claims = internalClaimsFor({
      projectId: crypto.randomUUID(),
      endUserId: 'user-1',
      endUser: { email: 'u@example.test', role: 'admin', session },
    })
    expect(claims).toMatchObject({
      role: 'authenticated',
      sub: 'user-1',
      email: 'u@example.test',
      user_role: 'admin',
      session_id: session.session_id,
      amr: session.amr,
      aal: 'aal1',
      auth_time: session.auth_time,
    })
    const anon = internalClaimsFor({ projectId: crypto.randomUUID(), endUser: { email: 'u@example.test', session } })
    expect(anon).not.toHaveProperty('session_id')
    expect(anon).not.toHaveProperty('email')
    const service = internalClaimsFor({ projectId: crypto.randomUUID(), serviceRole: true, endUserId: 'user-1', endUser: { session } })
    expect(service).not.toHaveProperty('session_id')
  })

  it("carry the session through a function's transaction, and stay as they were without one", () => {
    const withSession = JSON.parse(functionDbClaims({ userId: 'user-1', userRole: 'user', email: 'u@example.test', session, iat: 10, exp: 20 })[3])
    expect(withSession).toEqual({
      role: 'authenticated',
      sub: 'user-1',
      user_role: 'user',
      email: 'u@example.test',
      session_id: session.session_id,
      amr: session.amr,
      aal: 'aal1',
      auth_time: session.auth_time,
      iat: 10,
      exp: 20,
    })
    expect(JSON.parse(jwtClaimsJson({ userId: 'user-1', userRole: 'user' }))).toEqual({ role: 'authenticated', sub: 'user-1', user_role: 'user' })
    expect(JSON.parse(jwtClaimsJson({ isServiceRole: true, session }))).toEqual({ role: 'service_role' })
  })
})

/**
 * A PROJECT'S OWN POSTGRESQL FUNCTIONS OVER HTTP: /v1/{projectId}/rpc/{fn}
 * =======================================================================
 *
 * Two halves, each against what it depends on.
 *
 * The gateway (server/routes/rpc-handler.ts, lib/postgrest/rpc.ts), through the
 * runtime app, with a stand-in for PostgREST that records what it was sent:
 * off until turned on, customer-managed or not; a call spends the key's rate
 * limit; Backenly's helper
 * names refused before anything is sent; the call forwarded to /rpc/{fn} with
 * the caller's role and verified claims in the internal token and the project
 * schema's profile; the result passed through as data; errors in PostgREST's
 * shape with the schema's name taken out; and a call never sent twice unless
 * PostgREST refused it before running it.
 *
 * The SQL (real PostgreSQL), run the way PostgREST runs a call: one
 * transaction, the caller's role, request.jwt.claims set. A SECURITY INVOKER
 * function sees the claims and row-level security; a SECURITY DEFINER one
 * with a fixed search_path works; EXECUTE revoked from PUBLIC and granted to
 * authenticated refuses anonymous callers; an error midway leaves nothing; and
 * of two compare-and-set calls on one locked row exactly one wins, the other
 * ending on 40001, which PostgREST answers 409.
 */

import '@/tests/helpers/real-web-standard'

import http from 'http'
import type { AddressInfo } from 'net'
import { randomBytes, randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'

import app from '@/server/app'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { clearRpcAllowedCache } from '@/lib/postgrest/rpc'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'
import { startSessionFor } from '@/lib/auth/end-user-session'
import { mainAuthEnvironment } from '@/lib/branches/auth-environment'
import { forgetSessionsTables, ensureSessionHelpers } from '@/lib/auth/end-user-sessions'
import { internalClaimsFor } from '@/lib/postgrest/gateway'
import { resolveJwtSecret } from '@/lib/services/jwtSecretManager'

jest.setTimeout(120_000)

const PGRST_SECRET = 'rpc-suite-postgrest-secret-at-least-32-characters'
const saved = { url: process.env.POSTGREST_URL, secret: process.env.POSTGREST_JWT_SECRET }

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }
type Reply = { status: number; body?: unknown; drop?: boolean }
const seen: Seen[] = []
let replies: Reply[] = []

const stub = http.createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body })
    const next = replies.shift() ?? { status: 200, body: { ok: true } }
    if (next.drop) {
      req.socket.destroy()
      return
    }
    res.writeHead(next.status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(next.body === undefined ? '' : JSON.stringify(next.body))
  })
})

let server: http.Server
let base: string
let ownerId: string
let projectId: string
let schema: string
let publicKey: string
let serviceKey: string
let readOnlyKey: string
let userToken: string
let userId: string

async function listen(s: http.Server): Promise<string> {
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}

async function makeKey(opts: { serviceRole?: boolean; permissions?: string[]; rateLimit?: number }): Promise<string> {
  const raw = `proj_live_${randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: `rpc-${opts.serviceRole ? 'service' : 'public'}`,
      keyPrefix: raw.slice(0, 16),
      keyHash: hashApiKey(raw),
      permissions: opts.permissions ?? ['read', 'write'],
      capabilities: [],
      userId: ownerId,
      projectId,
      keyType: 'public',
      scope: 'runtime',
      serviceRole: opts.serviceRole === true,
      rateLimit: opts.rateLimit ?? 1000,
    },
  })
  return raw
}

async function rpc(
  fn: string,
  opts: { method?: string; key?: string; body?: unknown; query?: string; userToken?: string } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await fetch(`${base}/api/v1/${projectId}/rpc/${fn}${opts.query ? `?${opts.query}` : ''}`, {
    method: opts.method ?? 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': opts.key ?? publicKey,
      ...(opts.userToken ? { 'x-user-token': opts.userToken } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
  const text = await res.text()
  let body: any = text
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    /* as sent */
  }
  return { status: res.status, body, headers: res.headers }
}

const claimsOf = (seenRequest: Seen) =>
  jwt.verify(String(seenRequest.headers.authorization ?? '').replace(/^Bearer /, ''), PGRST_SECRET) as Record<string, unknown>

async function setRpc(enabled: boolean, securityMode: 'managed' | 'customer' = 'managed') {
  await prisma.project.update({ where: { id: projectId }, data: { rpcEnabled: enabled, securityMode } })
  clearRpcAllowedCache(projectId)
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  process.env.POSTGREST_URL = await listen(stub)
  process.env.POSTGREST_JWT_SECRET = PGRST_SECRET

  ownerId = (await prisma.user.create({ data: { email: `rpc-${randomUUID()}@example.test`, name: 'owner' }, select: { id: true } })).id
  projectId = (
    await prisma.project.create({
      data: { name: `rpc-${randomUUID().slice(0, 8)}`, userId: ownerId, jwtSecret: randomBytes(32).toString('hex') },
      select: { id: true },
    })
  ).id
  schema = `workspace_${projectId}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
  publicKey = await makeKey({})
  serviceKey = await makeKey({ serviceRole: true })
  readOnlyKey = await makeKey({ permissions: ['read'] })

  // A signed-in end user, with a session of their own.
  const users = await ensureAuthUsersTable(projectId, { email: 'rpc-user@example.test' })
  const [row] = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "${schema}"."users" (email, "${users.passwordColumn}", role) VALUES ('rpc-user@example.test', 'x', 'coach') RETURNING id::text AS id`,
  )
  userId = row.id
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { jwtSecret: true } })
  const started = await startSessionFor({
    projectId,
    env: mainAuthEnvironment(projectId),
    projectSecret: resolveJwtSecret(project!.jwtSecret!),
    user: { id: userId, email: 'rpc-user@example.test', role: 'coach' },
    method: 'password',
  })
  userToken = started.token

  server = http.createServer(app)
  base = await listen(server)
}, 120_000)

beforeEach(() => {
  seen.length = 0
  replies = []
})

afterAll(async () => {
  for (const [key, value] of [['POSTGREST_URL', saved.url], ['POSTGREST_JWT_SECRET', saved.secret]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  forgetSessionsTables()
  await flushRecordedRequests().catch(() => {})
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  stub.closeAllConnections()
  await new Promise<void>((resolve) => stub.close(() => resolve()))
}, 120_000)

describe('the gateway', () => {
  it('answers 404 while RPC is off, and sends nothing', async () => {
    await setRpc(false)
    const r = await rpc('publish_backup', { body: { account: 1 } })
    expect(r.status).toBe(404)
    expect(r.body).toMatchObject({ code: 'RPC_DISABLED' })
    expect(seen).toHaveLength(0)
  })

  it('takes calls on a customer-managed project while switched on, and none once its owner turns it off', async () => {
    await setRpc(true, 'customer')
    replies = [{ status: 200, body: 1 }]
    expect((await rpc('publish_backup', { body: {} })).status).toBe(200)
    expect(seen).toHaveLength(1)

    await setRpc(false, 'customer')
    const r = await rpc('publish_backup', { body: {} })
    expect(r.status).toBe(404)
    expect(r.body).toMatchObject({ code: 'RPC_DISABLED' })
    expect(seen).toHaveLength(1)
    await setRpc(false, 'managed')
  })

  describe('with RPC on', () => {
    beforeAll(async () => {
      await setRpc(true)
    })

    it("spends the key's rate limit, and past it answers 429 without calling the function", async () => {
      // A service-role key counts per key (a publishable key counts per address).
      const limited = await makeKey({ serviceRole: true, rateLimit: 2 })
      replies = [{ status: 200, body: 1 }, { status: 200, body: 2 }]
      expect((await rpc('publish_backup', { key: limited, body: {} })).status).toBe(200)
      expect((await rpc('publish_backup', { key: limited, body: {} })).status).toBe(200)
      const third = await rpc('publish_backup', { key: limited, body: {} })
      expect(third.status).toBe(429)
      expect(third.body).toMatchObject({ error: { code: 'RATE_LIMIT_EXCEEDED' } })
      expect(third.headers.get('retry-after')).toBeTruthy()
      expect(seen).toHaveLength(2)
    })

    it('forwards the call to /rpc/{fn} as the anonymous role, with the project schema, and passes the result through as data', async () => {
      replies = [{ status: 200, body: [{ generation: 4 }] }]
      const r = await rpc('publish_backup', { body: { account: 7, expected: 3 } })
      expect(r.status).toBe(200)
      expect(r.body).toEqual([{ generation: 4 }])
      expect(r.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
      expect(r.headers.get('content-type')).toContain('application/json')

      expect(seen).toHaveLength(1)
      expect(seen[0].method).toBe('POST')
      expect(seen[0].url).toBe('/rpc/publish_backup')
      expect(JSON.parse(seen[0].body)).toEqual({ account: 7, expected: 3 })
      expect(seen[0].headers['content-profile']).toBe(schema)
      expect(seen[0].headers['accept-profile']).toBe(schema)
      expect(seen[0].headers['x-api-key']).toBeUndefined()
      expect(claimsOf(seen[0])).toMatchObject({ role: 'anon' })
    })

    it('carries a signed-in user\'s verified identity and session in the claims', async () => {
      replies = [{ status: 200, body: 'ok' }]
      expect((await rpc('publish_backup', { body: {}, userToken })).status).toBe(200)
      const claims = claimsOf(seen[0])
      const user = jwt.decode(userToken) as any
      expect(claims).toMatchObject({
        role: 'authenticated',
        sub: userId,
        user_role: 'coach',
        session_id: user.session_id,
        aal: 'aal1',
        auth_time: user.auth_time,
      })
    })

    it('runs a service-role key\'s call as service_role', async () => {
      replies = [{ status: 200, body: 'ok' }]
      expect((await rpc('publish_backup', { body: {}, key: serviceKey })).status).toBe(200)
      expect(claimsOf(seen[0])).toMatchObject({ role: 'service_role' })
    })

    describe('EXECUTE is asked for before a call is sent', () => {
      // PostgREST keeps one plan per connection for every caller, and a simple
      // SQL function's privilege is checked only as it is planned
      // (lib/postgrest/rpc.ts rpcPermission).
      const q = (statement: string) => prisma.$executeRawUnsafe(statement)
      const f = (signature: string) => `"${schema}".${signature}`

      beforeAll(async () => {
        for (const role of ['anon', 'authenticated', 'service_role']) {
          await q(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`)
        }
        await q(`CREATE FUNCTION ${f('members_only()')} RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'pong'::text $$`)
        await q(`CREATE FUNCTION ${f('server_only()')} RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'pong'::text $$`)
        // Two functions of one name: a public one by slug, a members' one by id with an optional flag.
        await q(`CREATE FUNCTION ${f('lookup(slug text)')} RETURNS text LANGUAGE sql STABLE AS $$ SELECT slug $$`)
        await q(`CREATE FUNCTION ${f('lookup(id int, full_row boolean DEFAULT false, OUT label text)')} LANGUAGE sql STABLE AS $$ SELECT id::text $$`)
        for (const signature of ['members_only()', 'server_only()', 'lookup(text)', 'lookup(int, boolean)']) {
          await q(`REVOKE EXECUTE ON FUNCTION ${f(signature)} FROM PUBLIC`)
        }
        await q(`GRANT EXECUTE ON FUNCTION ${f('members_only()')} TO authenticated, service_role`)
        await q(`GRANT EXECUTE ON FUNCTION ${f('server_only()')} TO service_role`)
        await q(`GRANT EXECUTE ON FUNCTION ${f('lookup(text)')} TO anon, authenticated`)
        await q(`GRANT EXECUTE ON FUNCTION ${f('lookup(int, boolean)')} TO authenticated`)
      })

      const refused = async (call: Promise<{ status: number; body: any }>, status: number) => {
        const r = await call
        expect({ status: r.status, code: r.body?.code, sent: seen.length }).toEqual({ status, code: '42501', sent: 0 })
      }
      const runs = async (call: Promise<{ status: number; body: any }>) => {
        expect((await call).status).toBe(200)
        expect(seen).toHaveLength(1)
        seen.length = 0
      }

      it('of each role, and a refusal reaches neither PostgREST nor the function', async () => {
        replies = [1, 2, 3].map(() => ({ status: 200, body: 'pong' }))
        await refused(rpc('members_only', { body: {} }), 401)
        await refused(rpc('server_only', { body: {} }), 401)
        await refused(rpc('server_only', { body: {}, userToken }), 403)
        await runs(rpc('members_only', { body: {}, userToken }))
        await runs(rpc('members_only', { body: {}, key: serviceKey }))
        await runs(rpc('server_only', { body: {}, key: serviceKey }))
      })

      it('of the one function the arguments mean, where a name has several', async () => {
        replies = [1, 2, 3, 4].map(() => ({ status: 200, body: 'row' }))
        await runs(rpc('lookup', { body: { slug: 'a' } }))
        await refused(rpc('lookup', { body: { id: 1 } }), 401)
        await refused(rpc('lookup', { body: { id: 1, full_row: true } }), 401)
        await runs(rpc('lookup', { method: 'GET', query: 'slug=a&select=*' }))
        await refused(rpc('lookup', { method: 'GET', query: 'id=1&select=*' }), 401)
        await runs(rpc('lookup', { body: { id: 1, full_row: true }, userToken }))
      })

      it('read as PostgREST reads them: `columns`, an array\'s first element, and never a filter', async () => {
        // Which of the body's keys are arguments is `columns`' to say.
        await refused(rpc('lookup', { query: 'columns=id', body: { slug: 'a', id: 1 } }), 401)
        await refused(rpc('lookup', { body: [{ id: 1 }] }), 401)
        replies = [1, 2, 3].map(() => ({ status: 200, body: 'row' }))
        await runs(rpc('lookup', { query: 'columns=slug', body: { slug: 'a', id: 1 } }))
        await runs(rpc('lookup', { body: [{ slug: 'a' }] }))
        // id=eq.1 filters what comes back; the argument is slug.
        await runs(rpc('lookup', { method: 'GET', query: 'slug=a&id=eq.1' }))
      })

      it('and a call that is none of them is answered here, as PostgREST would, with nothing sent', async () => {
        for (const call of [{ body: { nothing: 1 } }, { method: 'GET', query: 'x.id=1' }]) {
          const r = await rpc('lookup', call)
          expect({ status: r.status, code: r.body?.code, sent: seen.length }).toEqual({ status: 404, code: 'PGRST202', sent: 0 })
        }
        // From someone who may run every function of the name, it is PostgREST's to answer.
        await runs(rpc('lookup', { body: { nothing: 1 }, userToken }))
      })
    })

    it('sends a GET call\'s arguments in the query, never a key sent there', async () => {
      replies = [{ status: 200, body: [] }]
      expect((await rpc('member_photos', { method: 'GET', query: `submission=12&apiKey=${publicKey}` })).status).toBe(200)
      expect(seen[0].method).toBe('GET')
      expect(seen[0].url).toBe('/rpc/member_photos?submission=12')
    })

    it('refuses Backenly\'s own names and a name that is not one, sending nothing', async () => {
      for (const name of ['backenly_session_is_live', 'bkn_sync_x', 'pgrst_watch', '_internal']) {
        const r = await rpc(name, { body: {} })
        expect(r.status).toBe(403)
        expect(r.body).toMatchObject({ code: 'RESERVED_FUNCTION' })
      }
      expect((await rpc('drop%20table', { body: {} })).status).toBe(400)
      expect(seen).toHaveLength(0)
    })

    it('refuses a method a call does not take, and a POST with a key that may only read', async () => {
      expect((await rpc('publish_backup', { method: 'PUT', body: {} })).status).toBe(405)
      const refused = await rpc('publish_backup', { body: {}, key: readOnlyKey })
      expect(refused.status).toBe(403)
      expect(refused.body).toMatchObject({ code: 'INSUFFICIENT_KEY_PERMISSIONS' })
      replies = [{ status: 200, body: [] }]
      expect((await rpc('member_photos', { method: 'GET', key: readOnlyKey })).status).toBe(200)
      expect(seen).toHaveLength(1)
    })

    it('passes the function\'s own errors on in PostgREST\'s shape, without the schema\'s name', async () => {
      replies = [
        {
          status: 400,
          body: { code: 'P0001', message: `generation mismatch on "${schema}".ledger`, details: 'expected 3, found 4', hint: 'Reload and try again' },
        },
      ]
      const raised = await rpc('publish_backup', { body: {} })
      expect(raised.status).toBe(400)
      expect(raised.body).toMatchObject({ code: 'P0001', message: 'generation mismatch on ledger', details: 'expected 3, found 4', hint: 'Reload and try again' })

      replies = [{ status: 409, body: { code: '40001', message: 'publication lost the race', details: null, hint: null } }]
      const conflict = await rpc('publish_backup', { body: {} })
      expect(conflict.status).toBe(409)
      expect(conflict.body).toMatchObject({ code: '40001', message: 'publication lost the race' })
    })

    it('says not what a missing function might have been, nor what a server fault was', async () => {
      replies = [
        {
          status: 404,
          body: { code: 'PGRST202', message: `Could not find the function ${schema}.publish_bakup(account) in the schema cache`, hint: `Perhaps you meant to call the function ${schema}.publish_backup` },
        },
      ]
      const missing = await rpc('publish_bakup', { body: { account: 1 } })
      expect(missing.status).toBe(404)
      expect(missing.body.code).toBe('PGRST202')
      expect(JSON.stringify(missing.body)).not.toContain('workspace_')
      expect(JSON.stringify(missing.body)).not.toContain('publish_backup')

      replies = [{ status: 500, body: { code: 'XX000', message: `internal error in ${schema}` } }]
      const fault = await rpc('publish_backup', { body: {} })
      expect(fault.status).toBe(500)
      expect(fault.body).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Internal server error' })

      replies = [{ status: 401, body: { code: '42501', message: 'permission denied for function publish_backup' } }]
      const anonymous = await rpc('publish_backup', { body: {} })
      expect(anonymous.status).toBe(401)
      expect(anonymous.body).toMatchObject({ code: '42501', message: 'Not authorized to call this function' })
    })

    it('never sends a call twice when its answer was lost or it failed', async () => {
      replies = [{ status: 500, body: { code: 'XX000', message: 'boom' } }]
      await rpc('publish_backup', { body: {} })
      expect(seen).toHaveLength(1)

      seen.length = 0
      replies = [{ status: 0, drop: true }]
      const dropped = await rpc('publish_backup', { body: {} })
      expect(dropped.status).toBe(502)
      expect(seen).toHaveLength(1)
    })

    it('sends a call again only when PostgREST refused it before running it', async () => {
      replies = [
        { status: 503, body: { code: 'PGRST002', message: 'Could not query the database for the schema cache. Retrying.' } },
        { status: 200, body: 5 },
      ]
      const r = await rpc('publish_backup', { body: { account: 2 } })
      expect(r.status).toBe(200)
      expect(r.body).toBe(5)
      expect(seen).toHaveLength(2)
      expect(seen[1].body).toBe(seen[0].body)
    })
  })
})

describe('the SQL a call runs, as PostgREST runs it', () => {
  const sql = `workspace_${randomUUID()}`
  const alice = randomUUID()
  const bob = randomUUID()
  const claims = (role: 'anon' | 'authenticated', sub?: string) =>
    JSON.stringify(sub ? internalClaimsFor({ projectId: sql.slice('workspace_'.length), endUserId: sub }) : { role })

  /** One call: a transaction, the caller's role and claims, the function. */
  async function call<T = any>(role: 'anon' | 'authenticated', sub: string | undefined, statement: string, params: unknown[] = []): Promise<T[]> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`)
      await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, claims(role, sub))
      return tx.$queryRawUnsafe<T[]>(statement, ...params)
    })
  }

  beforeAll(async () => {
    await prisma.$executeRawUnsafe(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    END $$`)
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${sql}"`)
    await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA "${sql}" TO anon, authenticated`)
    await ensureSessionHelpers(prisma, sql)
    await prisma.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION "${sql}".backenly_jwt_claim(text) TO anon, authenticated`)

    // Each member's photos, visible only to their owner.
    await prisma.$executeRawUnsafe(`CREATE TABLE "${sql}".photos (id serial PRIMARY KEY, owner text NOT NULL, path text NOT NULL)`)
    await prisma.$executeRawUnsafe(`ALTER TABLE "${sql}".photos ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(
      `CREATE POLICY own ON "${sql}".photos FOR ALL TO authenticated USING (owner = "${sql}".backenly_jwt_claim('sub')) WITH CHECK (owner = "${sql}".backenly_jwt_claim('sub'))`,
    )
    await prisma.$executeRawUnsafe(`GRANT SELECT, INSERT ON "${sql}".photos TO authenticated`)
    // anon may read the table, as a public listing would, but no policy admits it:
    // row-level security, not a missing grant, is what shows it no rows.
    await prisma.$executeRawUnsafe(`GRANT SELECT ON "${sql}".photos TO anon`)
    await prisma.$executeRawUnsafe(`GRANT USAGE ON SEQUENCE "${sql}".photos_id_seq TO authenticated`)
    await prisma.$executeRawUnsafe(`INSERT INTO "${sql}".photos (owner, path) VALUES ($1, 'a/1.jpg'), ($1, 'a/2.jpg'), ($2, 'b/1.jpg')`, alice, bob)

    // An invoker: whose rows it sees is the caller's.
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "${sql}".my_photos() RETURNS SETOF "${sql}".photos
      LANGUAGE sql STABLE SECURITY INVOKER AS $$ SELECT * FROM "${sql}".photos ORDER BY id $$`)
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "${sql}".whoami() RETURNS text
      LANGUAGE sql STABLE SECURITY INVOKER AS $$ SELECT "${sql}".backenly_jwt_claim('sub') $$`)
    await prisma.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION "${sql}".my_photos(), "${sql}".whoami() TO anon, authenticated`)

    // A definer with a fixed search_path and its own caller check: counts every photo, for a signed-in caller only.
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "${sql}".photo_count() RETURNS integer
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, "${sql}" AS $$
      BEGIN
        IF backenly_jwt_claim('sub') IS NULL THEN RAISE EXCEPTION 'sign in first' USING ERRCODE = '42501'; END IF;
        RETURN (SELECT count(*) FROM photos);
      END $$`)
    // Narrow EXECUTE: signed-in callers only.
    await prisma.$executeRawUnsafe(`REVOKE EXECUTE ON FUNCTION "${sql}".photo_count() FROM PUBLIC`)
    await prisma.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION "${sql}".photo_count() TO authenticated`)

    // A write that fails half way.
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "${sql}".add_two_then_fail() RETURNS void
      LANGUAGE plpgsql SECURITY INVOKER AS $$
      BEGIN
        INSERT INTO photos (owner, path) VALUES (backenly_jwt_claim('sub'), 'half/1.jpg');
        INSERT INTO photos (owner, path) VALUES (backenly_jwt_claim('sub'), 'half/2.jpg');
        RAISE EXCEPTION 'quota reached' USING ERRCODE = 'P0001';
      END $$ SET search_path = pg_catalog, "${sql}"`)
    await prisma.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION "${sql}".add_two_then_fail() TO authenticated`)

    // A ledger whose head moves only from the generation a caller expects.
    await prisma.$executeRawUnsafe(`CREATE TABLE "${sql}".heads (account int PRIMARY KEY, generation int NOT NULL)`)
    await prisma.$executeRawUnsafe(`INSERT INTO "${sql}".heads VALUES (1, 0)`)
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "${sql}".publish(p_account int, p_expected int) RETURNS int
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, "${sql}" AS $$
      DECLARE current_generation int;
      BEGIN
        SELECT generation INTO current_generation FROM heads WHERE account = p_account FOR UPDATE;
        PERFORM pg_sleep(0.2);
        IF current_generation <> p_expected THEN
          RAISE EXCEPTION 'generation moved' USING ERRCODE = '40001', DETAIL = format('expected %s, found %s', p_expected, current_generation);
        END IF;
        UPDATE heads SET generation = generation + 1 WHERE account = p_account;
        RETURN current_generation + 1;
      END $$`)
    await prisma.$executeRawUnsafe(`REVOKE EXECUTE ON FUNCTION "${sql}".publish(int, int) FROM PUBLIC`)
    await prisma.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION "${sql}".publish(int, int) TO authenticated`)
  }, 60_000)

  afterAll(async () => {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${sql}" CASCADE`).catch(() => {})
  })

  it('lets a SECURITY INVOKER function see the caller\'s claims and holds it to row-level security', async () => {
    expect(await call('authenticated', alice, `SELECT "${sql}".whoami() AS sub`)).toEqual([{ sub: alice }])
    const mine = await call<{ path: string }>('authenticated', alice, `SELECT path FROM "${sql}".my_photos()`)
    expect(mine.map((p) => p.path)).toEqual(['a/1.jpg', 'a/2.jpg'])
    expect(await call('anon', undefined, `SELECT path FROM "${sql}".my_photos()`)).toEqual([])
  })

  it('runs a SECURITY DEFINER function with a fixed search_path, behind its own caller check', async () => {
    expect(await call('authenticated', bob, `SELECT "${sql}".photo_count() AS n`)).toEqual([{ n: 3 }])
  })

  it('refuses an anonymous call once EXECUTE is revoked from PUBLIC and granted to authenticated', async () => {
    await expect(call('anon', undefined, `SELECT "${sql}".photo_count() AS n`)).rejects.toThrow(/permission denied for function photo_count/)
  })

  it('leaves no partial write when the function fails midway', async () => {
    await expect(call('authenticated', alice, `SELECT "${sql}".add_two_then_fail()`)).rejects.toThrow(/quota reached/)
    const left = await prisma.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${sql}".photos WHERE path LIKE 'half/%'`)
    expect(left).toHaveLength(0)
  })

  it('lets exactly one of two compare-and-set calls on one locked row win; the other ends on 40001', async () => {
    const outcomes = await Promise.allSettled([
      call<{ g: number }>('authenticated', alice, `SELECT "${sql}".publish(1, 0) AS g`),
      call<{ g: number }>('authenticated', bob, `SELECT "${sql}".publish(1, 0) AS g`),
    ])
    const won = outcomes.filter((o) => o.status === 'fulfilled') as PromiseFulfilledResult<Array<{ g: number }>>[]
    const lost = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[]
    expect(won).toHaveLength(1)
    expect(won[0].value).toEqual([{ g: 1 }])
    expect(lost).toHaveLength(1)
    expect(String(lost[0].reason?.message ?? lost[0].reason)).toMatch(/generation moved|40001/)
    expect(await prisma.$queryRawUnsafe(`SELECT generation FROM "${sql}".heads WHERE account = 1`)).toEqual([{ generation: 1 }])
  })
})

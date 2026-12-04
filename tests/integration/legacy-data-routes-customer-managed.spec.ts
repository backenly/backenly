/**
 * THE v1 TABLE ROUTES SERVE SERVER KEYS ONLY ON A PROJECT WHOSE MIGRATIONS
 * MANAGE ITS SECURITY
 * ========================================================================
 * /database/query, /database/insert, /database/update, /database/delete,
 * vector search, the cart, checkout, the payment session and the store's
 * summary run a caller's query themselves, as the
 * application's database role with the caller's claims set
 * (executeWithUserContext). On a project whose own migrations write its
 * policies, usually TO authenticated on tables that do not force row-level
 * security, that role owns the tables and PostgreSQL does not filter it: a
 * signed-in user read another user's rows through /database/query (reproduced
 * before the mode could be switched on, 2026-12-05). The REST API, /api/v2,
 * runs as the caller's own role, so the project's policies apply there.
 *
 * Pinned against a real Postgres, through both servers' routes
 * (lib/api/v1/customer-managed-data.ts):
 *
 *  1. A signed-in user's publishable-key request to each of these routes, on
 *     such a project, is refused 403 USE_REST_API, and no row comes back.
 *  2. A service-role key, from a server, still reads every row.
 *  3. A project whose security Backenly manages is served as before on a table
 *     that forces row-level security, as every table Backenly makes does.
 *  4. The cause, not the mode, decides on the generic table routes: a table
 *     whose row-level security is on but not forced (as a project switched
 *     back from managing its own security keeps it) is refused to every key
 *     but a service-role one, 403 ROW_SECURITY_NOT_FORCED, in either mode.
 */

import '@/tests/helpers/real-web-standard'
import http from 'http'
import type { AddressInfo } from 'net'
import { randomBytes, randomUUID } from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { ensureSessionsTable, startEndUserSession } from '@/lib/auth/end-user-sessions'
import { JWTSecretManager } from '@/lib/services/jwtSecretManager'

let ownerId = ''
let server: http.Server
let base = ''

interface Fixture {
  projectId: string
  publishable: string
  service: string
  userToken: string
}
let customer: Fixture
let managed: Fixture

async function makeKey(projectId: string, serviceRole: boolean): Promise<string> {
  const raw = `${serviceRole ? 'svc' : 'proj'}_live_${randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: serviceRole ? 'server' : 'browser',
      keyPrefix: raw.slice(0, 16),
      keyHash: hashApiKey(raw),
      permissions: ['read', 'write'],
      capabilities: [],
      userId: ownerId,
      projectId,
      serviceRole,
      ...(serviceRole ? {} : { keyType: 'public', scope: 'runtime', rateLimit: 1000 }),
    },
  })
  return raw
}

/**
 * A project with an end-users table, a signed-in user B, and a notes table
 * holding a row of user A's, which an owner-only policy keeps from B.
 */
async function project(mode: 'customer' | 'managed'): Promise<Fixture> {
  const projectId = (
    await prisma.project.create({ data: { name: `legacy-${mode}-${randomUUID().slice(0, 8)}`, userId: ownerId, securityMode: mode }, select: { id: true } })
  ).id
  const schema = `workspace_${projectId}`
  const s = `"${schema}"`
  const userA = randomUUID()
  const userB = randomUUID()
  await prisma.$executeRawUnsafe(`CREATE SCHEMA ${s}`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE ${s}.users (id uuid PRIMARY KEY, email text UNIQUE NOT NULL, password text NOT NULL DEFAULT 'x', name text,
       role text DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(),
       updated_at timestamptz NOT NULL DEFAULT now())`,
  )
  await prisma.$executeRawUnsafe(`INSERT INTO ${s}.users (id, email) VALUES ($1::uuid, 'a@example.test'), ($2::uuid, 'b@example.test')`, userA, userB)
  await ensureSessionsTable(prisma, schema)
  // A customer-managed project's notes: its own migration, row-level security
  // on and not forced, a policy for authenticated users. A managed project's:
  // forced, with a policy for every role, as Backenly makes tables; and beside
  // it a table left unforced, as a switch back from customer-managed keeps it.
  await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.notes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner text NOT NULL, body text)`)
  await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.notes ENABLE ROW LEVEL SECURITY`)
  if (mode === 'customer') {
    await prisma.$executeRawUnsafe(`CREATE POLICY own_read ON ${s}.notes FOR SELECT TO authenticated USING (owner = ${s}.backenly_jwt_claim('sub'))`)
  } else {
    await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.notes FORCE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`CREATE POLICY own_rows ON ${s}.notes FOR ALL USING (owner = ${s}.backenly_jwt_claim('sub'))`)
    await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.loose (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner text NOT NULL, body text)`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.loose ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`CREATE POLICY own_read ON ${s}.loose FOR SELECT TO authenticated USING (owner = ${s}.backenly_jwt_claim('sub'))`)
    await prisma.$executeRawUnsafe(`INSERT INTO ${s}.loose (owner, body) VALUES ($1, 'a secret of A')`, userA)
    await prisma.table.create({ data: { projectId, name: 'loose' } })
  }
  await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA ${s} TO authenticated`)
  await prisma.$executeRawUnsafe(`GRANT SELECT ON ${s}.notes TO authenticated`)
  await prisma.$executeRawUnsafe(`INSERT INTO ${s}.notes (owner, body) VALUES ($1, 'a secret of A')`, userA)
  // As drift adoption records a table the developer's migration made.
  await prisma.table.create({ data: { projectId, name: 'notes' } })

  const secret = await JWTSecretManager.getOrCreateSecret(projectId)
  const session = await startEndUserSession({ db: prisma, schemaName: schema, projectId, secret, user: { id: userB, email: 'b@example.test' }, method: 'password' })
  return { projectId, publishable: await makeKey(projectId, false), service: await makeKey(projectId, true), userToken: session.token }
}

const query = (_f: Fixture, table = 'notes') => `table=${table}`

async function nextRoute(
  path: string,
  method: 'GET' | 'POST',
  f: Fixture,
  key: string,
  body?: unknown,
  table = 'notes',
): Promise<{ status: number; text: string }> {
  const route = await import(`@/app/api/v1/[projectId]/${path}/route`)
  const url = `https://backenly.test/api/v1/${f.projectId}/${path}${method === 'GET' ? `?${query(f, table)}` : ''}`
  const headers: Record<string, string> = { 'x-api-key': key, 'x-user-token': f.userToken }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res: Response = await route[method](
    new NextRequest(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    { params: Promise.resolve({ projectId: f.projectId, tableName: table }) },
  )
  return { status: res.status, text: await res.text() }
}

async function runtimeRoute(path: string, f: Fixture, key: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`${base}/api/v1/${f.projectId}/${path}`, {
    method: 'POST',
    headers: { 'x-api-key': key, 'x-user-token': f.userToken, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, text: await res.text() }
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  ownerId = (await prisma.user.create({ data: { email: `legacy-${randomUUID()}@example.test`, name: 'legacy routes' }, select: { id: true } })).id
  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  END $$`)
  customer = await project('customer')
  managed = await project('managed')
  const { default: app } = await import('@/server/app')
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)

afterAll(async () => {
  if (server) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const f of [customer, managed].filter(Boolean)) {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${f.projectId}" CASCADE`).catch(() => {})
    await prisma.table.deleteMany({ where: { projectId: f.projectId } }).catch(() => {})
    await prisma.apiKey.deleteMany({ where: { projectId: f.projectId } }).catch(() => {})
  }
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('a signed-in user on a customer-managed project', () => {
  it('is refused 403 USE_REST_API by every v1 table route of the web service, and sees no row', async () => {
    const calls: Array<[string, 'GET' | 'POST', unknown?]> = [
      ['database/query', 'GET'],
      ['database/query', 'POST', { table: 'notes' }],
      ['database/insert', 'POST', { table: 'notes', data: { owner: 'x', body: 'y' } }],
      ['database/update', 'POST', { table: 'notes', data: { body: 'z' }, where: { owner: 'x' } }],
      ['database/delete', 'POST', { table: 'notes', where: { owner: 'x' } }],
      ['db/[tableName]/vector-search', 'GET'],
      ['cart/items', 'POST', { productId: 'p1', quantity: 1 }],
      ['checkout', 'POST', { items: [{ productId: 'p1', quantity: 1 }] }],
      ['stripe/session', 'POST', { orderId: 'o1' }],
      ['stats/summary', 'GET'],
    ]
    for (const [path, method, body] of calls) {
      const out = await nextRoute(path, method, customer, customer.publishable, body)
      expect({ path, status: out.status }).toEqual({ path, status: 403 })
      expect(out.text).toContain('USE_REST_API')
      expect(out.text).not.toContain('a secret of A')
    }
  })

  it('is refused the same way by the runtime’s table routes', async () => {
    for (const [path, body] of [
      ['database/query', { table: 'notes' }],
      ['database/insert', { table: 'notes', data: { owner: 'x', body: 'y' } }],
      ['database/update', { table: 'notes', data: { body: 'z' }, where: { owner: 'x' } }],
      ['database/delete', { table: 'notes', where: { owner: 'x' } }],
    ] as const) {
      const out = await runtimeRoute(path, customer, customer.publishable, body)
      expect({ path, status: out.status }).toEqual({ path, status: 403 })
      expect(out.text).toContain('USE_REST_API')
      expect(out.text).not.toContain('a secret of A')
    }
  })
})

describe('a service-role key on a customer-managed project', () => {
  it('still reads every row, from a server', async () => {
    const out = await nextRoute('database/query', 'GET', customer, customer.service)
    expect(out.status).toBe(200)
    expect(out.text).toContain('a secret of A')
  })
})

describe('a project whose security Backenly manages', () => {
  it('is served as before', async () => {
    const out = await nextRoute('database/query', 'GET', managed, managed.publishable)
    expect(out.status).toBe(200)
    expect(out.text).not.toContain('USE_REST_API')
  })
})

describe('a table whose row-level security is on but not forced, in a managed project', () => {
  it('is refused 403 ROW_SECURITY_NOT_FORCED by the generic table routes of both servers, with no row', async () => {
    for (const [path, method, body] of [
      ['database/query', 'GET'],
      ['database/query', 'POST', { table: 'loose' }],
      ['database/insert', 'POST', { table: 'loose', data: { owner: 'x', body: 'y' } }],
      ['database/update', 'POST', { table: 'loose', data: { body: 'z' }, where: { owner: 'x' } }],
      ['database/delete', 'POST', { table: 'loose', where: { owner: 'x' } }],
    ] as Array<[string, 'GET' | 'POST', unknown?]>) {
      const out = await nextRoute(path, method, managed, managed.publishable, body, 'loose')
      expect({ path, method, status: out.status }).toEqual({ path, method, status: 403 })
      expect(out.text).toContain('ROW_SECURITY_NOT_FORCED')
      expect(out.text).not.toContain('a secret of A')
    }
    for (const [path, body] of [
      ['database/query', { table: 'loose' }],
      ['database/insert', { table: 'loose', data: { owner: 'x', body: 'y' } }],
      ['database/update', { table: 'loose', data: { body: 'z' }, where: { owner: 'x' } }],
      ['database/delete', { table: 'loose', where: { owner: 'x' } }],
    ] as const) {
      const out = await runtimeRoute(path, managed, managed.publishable, body)
      expect({ path, status: out.status }).toEqual({ path, status: 403 })
      expect(out.text).toContain('ROW_SECURITY_NOT_FORCED')
      expect(out.text).not.toContain('a secret of A')
    }
  })

  it('is still served to a service-role key, from a server', async () => {
    const out = await nextRoute('database/query', 'GET', managed, managed.service, undefined, 'loose')
    expect(out.status).toBe(200)
    expect(out.text).toContain('a secret of A')
  })
})

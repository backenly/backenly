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
 *     but a service-role one, 403 ROW_SECURITY_NOT_FORCED, in either mode;
 *     so is a related table an include names, the commerce routes' tables,
 *     and a Function's ctx.db when an end user calls it.
 *
 * The production application role is NOSUPERUSER NOBYPASSRLS, and a member of
 * the role that owns a project's tables. CI's connection is a superuser, which
 * no row-level security filters, so every query these routes run as the owner
 * runs here under such a role (as __tests__/database/realtime-row-visibility
 * does): a forced table's policies then filter it, as in production, and an
 * unforced one's do not, which is the leak these routes refuse.
 */

import '@/tests/helpers/real-web-standard'

const mockPremise = { role: '' }
jest.mock('@/lib/services/workspace-rls', () => {
  const actual = jest.requireActual('@/lib/services/workspace-rls')
  return {
    ...actual,
    executeWithUserContext: async (
      projectId: string,
      userId: string,
      isServiceRole: boolean,
      sql: string,
      values: unknown[] = [],
      userRole = 'user',
      endUser: Record<string, unknown> | null = null,
    ) => {
      if (!mockPremise.role) return actual.executeWithUserContext(projectId, userId, isServiceRole, sql, values, userRole, endUser)
      const { prisma: db } = jest.requireActual('@/lib/db/prisma')
      const { rlsSessionSql, rlsSessionParams } = jest.requireActual('@/lib/services/rls-session')
      return db.$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${mockPremise.role}`)
        await tx.$executeRawUnsafe(rlsSessionSql(), ...rlsSessionParams({ userId, isServiceRole, userRole, ...(endUser ?? {}) }))
        return tx.$queryRawUnsafe(sql, ...values)
      })
    },
  }
})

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
  userA: string
  userB: string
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
    // A channel every user may read (forced), and its messages, unforced, with
    // a policy that keeps A's message from B: an include must not read them.
    await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.channels (id text PRIMARY KEY DEFAULT gen_random_uuid()::text, name text)`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.channels ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.channels FORCE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`CREATE POLICY open_read ON ${s}.channels FOR SELECT USING (true)`)
    await prisma.$executeRawUnsafe(
      `CREATE TABLE ${s}.messages (id text PRIMARY KEY DEFAULT gen_random_uuid()::text, channel_id text REFERENCES ${s}.channels(id), owner text NOT NULL, body text)`,
    )
    await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.messages ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`CREATE POLICY own_read ON ${s}.messages FOR SELECT TO authenticated USING (owner = ${s}.backenly_jwt_claim('sub'))`)
    const [channel] = await prisma.$queryRawUnsafe<Array<{ id: string }>>(`INSERT INTO ${s}.channels (name) VALUES ('general') RETURNING id`)
    await prisma.$executeRawUnsafe(`INSERT INTO ${s}.messages (channel_id, owner, body) VALUES ($1, $2, 'a secret of A')`, channel.id, userA)
    await prisma.table.create({ data: { projectId, name: 'channels' } })
    await prisma.table.create({ data: { projectId, name: 'messages' } })
    // A store's orders, row-level security on and not forced.
    await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner text NOT NULL, total numeric)`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.orders ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`INSERT INTO ${s}.orders (owner, total) VALUES ($1, 4242)`, userA)
    await prisma.table.create({ data: { projectId, name: 'orders' } })
  }
  await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA ${s} TO authenticated`)
  await prisma.$executeRawUnsafe(`GRANT SELECT ON ${s}.notes TO authenticated`)
  await prisma.$executeRawUnsafe(`INSERT INTO ${s}.notes (owner, body) VALUES ($1, 'a secret of A')`, userA)
  // As drift adoption records a table the developer's migration made.
  await prisma.table.create({ data: { projectId, name: 'notes' } })

  const secret = await JWTSecretManager.getOrCreateSecret(projectId)
  const session = await startEndUserSession({ db: prisma, schemaName: schema, projectId, secret, user: { id: userB, email: 'b@example.test' }, method: 'password' })
  return {
    projectId,
    publishable: await makeKey(projectId, false),
    service: await makeKey(projectId, true),
    userToken: session.token,
    userA,
    userB,
  }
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
  const [who] = await prisma.$queryRawUnsafe<Array<{ rolsuper: boolean; user: string }>>(
    `SELECT rolsuper, current_user AS "user" FROM pg_roles WHERE rolname = current_user`,
  )
  if (who.rolsuper) {
    await prisma.$executeRawUnsafe(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backenly_rls_premise') THEN
        CREATE ROLE backenly_rls_premise NOSUPERUSER NOBYPASSRLS;
      END IF;
    END $$`)
    await prisma.$executeRawUnsafe(`GRANT "${who.user}" TO backenly_rls_premise`)
    mockPremise.role = 'backenly_rls_premise'
  }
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
  it('is served as before, its forced table filtered by its policy: user B reads none of the rows of A', async () => {
    const out = await nextRoute('database/query', 'GET', managed, managed.publishable)
    expect(out.status).toBe(200)
    expect(out.text).not.toContain('USE_REST_API')
    expect(out.text).not.toContain('a secret of A')
    const runtime = await runtimeRoute('database/query', managed, managed.publishable, { table: 'notes' })
    expect(runtime.status).toBe(200)
    expect(runtime.text).not.toContain('a secret of A')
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

describe('an include, the commerce routes and a Function, on tables whose row-level security is not forced', () => {
  it('refuses an include naming such a table, 403 ROW_SECURITY_NOT_FORCED, with none of its rows', async () => {
    const out = await runtimeRoute('database/query', managed, managed.publishable, { table: 'channels', include: { messages: true } })
    expect(out.status).toBe(403)
    expect(out.text).toContain('ROW_SECURITY_NOT_FORCED')
    expect(out.text).toContain('messages')
    expect(out.text).not.toContain('a secret of A')
    // The channel alone is served, and a server's key gets the include.
    expect((await runtimeRoute('database/query', managed, managed.publishable, { table: 'channels' })).status).toBe(200)
    const server = await runtimeRoute('database/query', managed, managed.service, { table: 'channels', include: { messages: true } })
    expect(server.status).toBe(200)
    expect(server.text).toContain('a secret of A')
  })

  it('refuses the store summary while its orders table does not force row-level security', async () => {
    const out = await nextRoute('stats/summary', 'GET', managed, managed.publishable)
    expect(out.status).toBe(403)
    expect(out.text).toContain('ROW_SECURITY_NOT_FORCED')
    expect(out.text).not.toContain('4242')
  })

  it('refuses a Function ctx.db for an end user where the policies of the table would not apply, and serves the service role', async () => {
    const { __testing } = await import('@/lib/services/ai-functions/executor')
    const endUser = (f: Fixture) => __testing.buildDbProxy(f.projectId, { serviceRole: false, endUserId: f.userB, endUserRole: 'user' })
    await expect(endUser(customer)['db.query'](['notes', undefined, undefined])).rejects.toMatchObject({ code: 'USE_REST_API' })
    await expect(endUser(customer)['db.insert'](['notes', { owner: 'x', body: 'y' }])).rejects.toMatchObject({ code: 'USE_REST_API' })
    await expect(endUser(managed)['db.query'](['loose', undefined, undefined])).rejects.toMatchObject({ code: 'ROW_SECURITY_NOT_FORCED' })
    await expect(endUser(managed)['db.delete'](['loose', { owner: 'x' }])).rejects.toMatchObject({ code: 'ROW_SECURITY_NOT_FORCED' })
    // A forced table is read with its policy applied: B sees none of the notes of A.
    expect(await endUser(managed)['db.query'](['notes', undefined, undefined])).toEqual([])
    // The service role is not asked, and reads every row.
    const rows = await __testing.buildDbProxy(customer.projectId, { serviceRole: true })['db.query'](['notes', undefined, undefined])
    expect(JSON.stringify(rows)).toContain('a secret of A')
  })
})

/**
 * A write the table's row-level security refuses answers 401 or 403 on the
 * SDK's data routes, as on /db and /api/v2.
 *
 * PostgreSQL refuses such a write with SQLSTATE 42501, which
 * lib/api/v1/data-errors.ts did not map, so /database/insert answered 500
 * "Failed to insert data" for the publishable key alone and for a signed-in
 * user the rules did not allow, and each counted against the project's error
 * rate (production audit 2026-12-05, D5). Now: 401 with how to sign in when
 * no user is signed in, 403 when one is, through both servers.
 *
 * The local test role is a superuser, which row-level security exempts, so
 * the workspace is handed to a NOSUPERUSER NOBYPASSRLS login with FORCE ROW
 * LEVEL SECURITY, as production's application role holds it, and the routes'
 * database connections use that login.
 */

import '@/tests/helpers/real-web-standard'

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import crypto, { randomUUID } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'

import { POST as nextInsert } from '@/app/api/v1/[projectId]/database/insert/route'
import { POST as nextUpdate } from '@/app/api/v1/[projectId]/database/update/route'
import app from '@/server/app'
import { prisma } from '@/lib/db'
import { disconnectRegionalClients } from '@/lib/data-plane/regional'
import { jwtClaimFunctionSql, ownRowsPolicies } from '@/lib/postgrest/rls-translation'
import { ANONYMOUS_REFUSAL } from '@/lib/postgrest/translate'
import { closeAllWorkspacePools } from '@/lib/services/workspace-pool'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { hashApiKey } from '@/server/lib/end-user-identity'

/** The words /db gives the same refusal of a signed-in caller (lib/postgrest/translate.ts). */
const NOT_AUTHORIZED = 'Not authorized to perform this operation'
const ADMIN_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || ''
const originalUrl = process.env.DATABASE_URL
const run = crypto.randomBytes(4).toString('hex')
const PLATFORM = `bkn_refusal_plat_${run}`
const PASSWORD = crypto.randomBytes(12).toString('hex')

let ownerId = ''
let projectId = ''
let schema = ''
let publishableKey = ''
let jwtSecret = ''
let alice = ''
let bob = ''
let aliceNote = ''
let server: http.Server | undefined
let runtime = ''

const ddl = (sql: string) => prisma.$executeRawUnsafe(sql)
const tokenFor = (userId: string) =>
  jwt.sign({ userId, email: `${userId}@refusals.test`, projectId, role: 'user', jti: randomUUID() }, jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '1h',
  })

type Answer = { status: number; body: any }
type Door = (path: 'insert' | 'update', body: unknown, token?: string) => Promise<Answer>

const headers = (token?: string): Record<string, string> => ({
  'x-api-key': publishableKey,
  'content-type': 'application/json',
  ...(token ? { 'x-user-token': token } : {}),
})

const throughNext: Door = async (path, body, token) => {
  const route = path === 'insert' ? nextInsert : nextUpdate
  const res = await route(
    new NextRequest(`https://next.backenly.test/api/v1/${projectId}/database/${path}`, {
      method: 'POST', headers: headers(token), body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

const throughRuntime: Door = async (path, body, token) => {
  const res = await fetch(`${runtime}/api/v1/${projectId}/database/${path}`, {
    method: 'POST', headers: headers(token), body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  ownerId = (await prisma.user.create({
    data: { email: `refusals-${run}@example.test`, name: 'refusals fixture' },
    select: { id: true },
  })).id
  jwtSecret = crypto.randomBytes(32).toString('hex')
  projectId = (await prisma.project.create({
    data: { name: `refusals-${run}`, userId: ownerId, jwtSecret },
    select: { id: true },
  })).id
  schema = `workspace_${projectId}`
  const T = (t: string) => `"${schema}"."${t}"`

  const database = new URL(ADMIN_URL).pathname.slice(1)
  await ddl(`CREATE ROLE "${PLATFORM}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`)
  await ddl(`GRANT CREATE, CONNECT ON DATABASE "${database}" TO "${PLATFORM}"`)
  await ddl(`GRANT USAGE ON SCHEMA public TO "${PLATFORM}"`)
  await ddl(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${PLATFORM}"`)
  await ddl(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${PLATFORM}"`)

  await ddl(`CREATE SCHEMA "${schema}"`)
  await ddl(jwtClaimFunctionSql(schema))
  await ddl(
    `CREATE TABLE ${T('users')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, ` +
    `password text NOT NULL, role text DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false, ` +
    `created_at timestamptz NOT NULL DEFAULT now())`,
  )
  alice = (await prisma.$queryRawUnsafe<{ id: string }[]>(`INSERT INTO ${T('users')} (email, password) VALUES ('alice@refusals.test', 'x') RETURNING id`))[0].id
  bob = (await prisma.$queryRawUnsafe<{ id: string }[]>(`INSERT INTO ${T('users')} (email, password) VALUES ('bob@refusals.test', 'x') RETURNING id`))[0].id
  // Each user may write only their own notes.
  await ddl(`CREATE TABLE ${T('notes')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, title text NOT NULL)`)
  for (const statement of ownRowsPolicies(schema, 'notes', 'user_id').statements) await ddl(statement)
  aliceNote = (await prisma.$queryRawUnsafe<{ id: string }[]>(`INSERT INTO ${T('notes')} (user_id, title) VALUES ('${alice}', 'mine') RETURNING id`))[0].id
  await prisma.table.create({ data: { name: 'notes', projectId } })

  await ddl(`ALTER SCHEMA "${schema}" OWNER TO "${PLATFORM}"`)
  for (const t of ['users', 'notes']) await ddl(`ALTER TABLE ${T(t)} OWNER TO "${PLATFORM}"`)

  const raw = `proj_live_${crypto.randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'refusals', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write'], capabilities: [],
      userId: ownerId, projectId, keyType: 'public', serviceRole: false, keyHash: hashApiKey(raw),
    },
  })
  publishableKey = raw

  server = http.createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  runtime = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  // From here the routes' workspace connections are the platform login.
  const url = new URL(ADMIN_URL)
  url.username = PLATFORM
  url.password = PASSWORD
  process.env.DATABASE_URL = url.toString()
}, 120_000)

afterAll(async () => {
  await flushRecordedRequests().catch(() => {})
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  await disconnectRegionalClients().catch(() => {})
  await closeAllWorkspacePools().catch(() => {})
  process.env.DATABASE_URL = originalUrl
  await prisma.$executeRawUnsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${PLATFORM}'`).catch(() => {})
  if (schema) await ddl(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await ddl(`DROP OWNED BY "${PLATFORM}"`).catch(() => {})
  await ddl(`DROP ROLE IF EXISTS "${PLATFORM}"`).catch(() => {})
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe.each([
  ['Next (the ingress on AWS)', throughNext],
  ['the runtime (server/routes/database.ts)', throughRuntime],
])('writes the rules refuse, through %s', (_door, send) => {
  it('answer 401 with how to sign in when no user is signed in', async () => {
    const answer = await send('insert', { table: 'notes', data: { user_id: alice, title: 'anonymous' } })
    expect(answer.status).toBe(401)
    expect(answer.body.error).toEqual({ code: 'UNAUTHORIZED', message: ANONYMOUS_REFUSAL })
  })

  it('answer 403 when the signed-in user may not write the row', async () => {
    const answer = await send('insert', { table: 'notes', data: { user_id: bob, title: 'for bob' } }, tokenFor(alice))
    expect(answer.status).toBe(403)
    expect(answer.body.error).toEqual({ code: 'FORBIDDEN', message: NOT_AUTHORIZED })
  })

  it('answer 403 when an update would hand the row to another user', async () => {
    const answer = await send('update', { table: 'notes', where: { id: aliceNote }, data: { user_id: bob } }, tokenFor(alice))
    expect(answer.status).toBe(403)
    expect(answer.body.error).toEqual({ code: 'FORBIDDEN', message: NOT_AUTHORIZED })
  })

  it('still write what the rules allow', async () => {
    const answer = await send('insert', { table: 'notes', data: { user_id: alice, title: 'allowed' } }, tokenFor(alice))
    expect(answer.status).toBe(200)
    expect(answer.body.data.data).toMatchObject({ user_id: alice, title: 'allowed' })
  })
})

/**
 * THE CALLER'S SESSION, THROUGH EVERY DOOR THAT RUNS ITS OWN SQL (#1122)
 * =====================================================================
 *
 * A project's policy can ask about the session and not only the user: is it
 * still signed in (backenly_session_is_live), whose address is it
 * (backenly_jwt). SQL answers from the claims the door hands it
 * (lib/services/rls-session.ts), so a door that leaves the session out is
 * refused by such a policy for every user, however they signed in. Three did:
 *
 *  1. the runtime's /database/{query,insert,update,delete}
 *     (server/routes/database.ts), which a self-hosted install answers with;
 *  2. the related rows an `include` loads, on both servers
 *     (lib/services/relational-include.ts);
 *  3. /fn/{name} (server/routes/dynamic.ts), for what a function reads and
 *     writes through ctx.db.
 *
 * Both servers answer the same questions here: the Next routes, and the
 * runtime app (server/app.ts) with a real function in a real runner process.
 * What each hands SQL is read back from SQL, through a column that defaults to
 * the claims, and compared with the token.
 *
 * The production application role is NOSUPERUSER NOBYPASSRLS. CI's connection is
 * a superuser, which no policy filters, so every statement on the project's
 * database runs under such a role here (as in
 * __tests__/auth/end-user-token-paths.test.ts).
 */

import '@/tests/helpers/real-web-standard'

const mockPremise = { role: '' }
jest.mock('@/lib/data-plane/regional', () => {
  const actual = jest.requireActual('@/lib/data-plane/regional')
  const asRole = (db: any) => {
    const scoped = (run: (tx: any) => Promise<unknown>) =>
      db.$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${mockPremise.role}`)
        return run(tx)
      })
    return {
      $queryRaw: (...args: any[]) => scoped((tx) => tx.$queryRaw(...args)),
      $queryRawUnsafe: (...args: any[]) => scoped((tx) => tx.$queryRawUnsafe(...args)),
      $executeRaw: (...args: any[]) => scoped((tx) => tx.$executeRaw(...args)),
      $executeRawUnsafe: (...args: any[]) => scoped((tx) => tx.$executeRawUnsafe(...args)),
      $transaction: (run: any) => (Array.isArray(run) ? Promise.all(run) : scoped(run)),
    }
  }
  return {
    ...actual,
    workspaceRawClient: async (projectId: string) => {
      const db = await actual.workspaceRawClient(projectId)
      return mockPremise.role ? asRole(db) : db
    },
  }
})

import http from 'http'
import type { AddressInfo } from 'net'
import { randomBytes, randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'

import app from '@/server/app'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { ensureSessionsTable, startEndUserSession } from '@/lib/auth/end-user-sessions'
import { JWTSecretManager } from '@/lib/services/jwtSecretManager'
import { closeAllWorkspacePools } from '@/lib/services/workspace-pool'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'

interface User {
  id: string
  email: string
  token: string
}
interface Answer {
  status: number
  body: any
}
type Door = (path: string, body: unknown, token?: string) => Promise<Answer>

const FOLDER = 'shared'

let ownerId = ''
let projectId = ''
let schema = ''
let secret = ''
let key = ''
let alice: User
let bob: User
let server: http.Server | undefined
let base = ''

const headersFor = (token?: string): Record<string, string> => ({
  'x-api-key': key,
  'content-type': 'application/json',
  ...(token ? { 'x-user-token': token } : {}),
})

/** The Next route for a path, called as Next calls it. */
const web: Door = async (path, body, token) => {
  const route = await import(`@/app/api/v1/[projectId]/${path}/route`)
  const res: Response = await route.POST(
    new NextRequest(`https://backenly.test/api/v1/${projectId}/${path}`, { method: 'POST', headers: headersFor(token), body: JSON.stringify(body) }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

/** The same path on the runtime, over HTTP. */
const runtime: Door = async (path, body, token) => {
  const res = await fetch(`${base}/api/v1/${projectId}/${path}`, { method: 'POST', headers: headersFor(token), body: JSON.stringify(body) })
  return { status: res.status, body: await res.json() }
}

async function signUp(name: string): Promise<User> {
  const id = randomUUID()
  const email = `${name}-${randomBytes(4).toString('hex')}@example.test`
  await prisma.$executeRawUnsafe(`INSERT INTO "${schema}".users (id, email) VALUES ($1::uuid, $2)`, id, email)
  const session = await startEndUserSession({ db: prisma, schemaName: schema, projectId, secret, user: { id, email, role: 'user' }, method: 'password' })
  return { id, email, token: session.token }
}

/** What SQL is to read of a token: what it says of its user and session, and nothing else. */
function claimsOf(token: string) {
  const t = jwt.decode(token) as any
  expect(t.session_id).toMatch(/^[0-9a-f-]{36}$/)
  return {
    role: 'authenticated', sub: t.userId, user_role: t.role, email: t.email,
    session_id: t.session_id, amr: t.amr, aal: t.aal, auth_time: t.auth_time, iat: t.iat, exp: t.exp,
  }
}

const addNote = async (owner: string, body: string) =>
  (
    await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `INSERT INTO "${schema}".notes (folder_id, owner, body) VALUES ($1, $2, $3) RETURNING id::text AS id`,
      FOLDER, owner, body,
    )
  )[0].id
const noteBody = async (id: string): Promise<string | null> =>
  (await prisma.$queryRawUnsafe<Array<{ body: string }>>(`SELECT body FROM "${schema}".notes WHERE id = $1::uuid`, id))[0]?.body ?? null

const addFunction = (name: string, code: string) =>
  prisma.aiFunction.create({
    data: { projectId, name, description: name, triggerType: 'manual', status: 'active', generatedCode: code },
    select: { id: true },
  })

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  ownerId = (await prisma.user.create({ data: { email: `session-doors-${randomUUID()}@example.test`, name: 'session doors' }, select: { id: true } })).id
  projectId = (await prisma.project.create({ data: { name: `session-doors-${randomUUID().slice(0, 8)}`, userId: ownerId }, select: { id: true } })).id
  schema = `workspace_${projectId}`
  secret = await JWTSecretManager.getOrCreateSecret(projectId)
  const s = `"${schema}"`

  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  END $$`)
  await prisma.$executeRawUnsafe(`CREATE SCHEMA ${s}`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE ${s}.users (id uuid PRIMARY KEY, email text UNIQUE NOT NULL, password text NOT NULL DEFAULT 'x', name text,
       role text DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(),
       updated_at timestamptz NOT NULL DEFAULT now())`,
  )
  await ensureSessionsTable(prisma, schema)

  // Folders everyone may read; in them, notes only their owner may touch, and
  // only from a session that is still signed in. `seen` keeps the claims SQL
  // had when a row was written.
  await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.folders (id text PRIMARY KEY, name text)`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE ${s}.notes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), folder_id text REFERENCES ${s}.folders(id), owner text NOT NULL, body text)`,
  )
  await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.seen (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), door text, claims jsonb DEFAULT ${s}.backenly_jwt())`)
  const mine = `owner = ${s}.backenly_jwt_claim('sub') AND ${s}.backenly_session_is_live()`
  for (const [table, rule] of [
    ['folders', 'FOR SELECT USING (true)'],
    ['notes', `FOR ALL USING (${mine}) WITH CHECK (${mine})`],
    ['seen', 'FOR ALL USING (true) WITH CHECK (true)'],
  ]) {
    await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.${table} ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.${table} FORCE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`CREATE POLICY rule ON ${s}.${table} ${rule}`)
    await prisma.table.create({ data: { projectId, name: table } })
  }
  await prisma.$executeRawUnsafe(`INSERT INTO ${s}.folders (id, name) VALUES ($1, 'Shared')`, FOLDER)

  key = `proj_live_${randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'session doors', keyPrefix: key.slice(0, 16), keyHash: hashApiKey(key), keyType: 'public', scope: 'runtime',
      serviceRole: false, permissions: ['read', 'write'], capabilities: [], rateLimit: 1000, projectId, userId: ownerId,
    },
  })
  alice = await signUp('alice')
  bob = await signUp('bob')

  server = http.createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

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
}, 180_000)

afterEach(async () => {
  await prisma.$executeRawUnsafe(`DELETE FROM "${schema}".notes`)
})

afterAll(async () => {
  mockPremise.role = ''
  await flushRecordedRequests().catch(() => {})
  if (server?.listening) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server!.close(() => resolve()))
  }
  await closeAllWorkspacePools()
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.aiFunction.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 120_000)

describe.each<[string, Door]>([['the web service', web], ['the runtime', runtime]])('the table routes of %s', (_name, door) => {
  it('hand SQL the address, session and times of the token they verified', async () => {
    const made = await door('database/insert', { table: 'seen', data: { door: 'insert' } }, alice.token)
    expect(made.status).toBe(200)
    expect(made.body.data.data.claims).toEqual(claimsOf(alice.token))
  })

  it('read, write, change and delete a table whose policy asks for a live session', async () => {
    await addNote(alice.id, 'mine')
    const read = await door('database/query', { table: 'notes' }, alice.token)
    expect({ status: read.status, count: read.body.data.count }).toEqual({ status: 200, count: 1 })
    expect(read.body.data.data).toEqual([expect.objectContaining({ body: 'mine' })])

    const made = await door('database/insert', { table: 'notes', data: { folder_id: FOLDER, owner: alice.id, body: 'new' } }, alice.token)
    expect(made.status).toBe(200)
    const id = made.body.data.data.id as string

    const changed = await door('database/update', { table: 'notes', where: { id }, data: { body: 'changed' } }, alice.token)
    expect({ status: changed.status, updated: changed.body.data.updated }).toEqual({ status: 200, updated: 1 })
    expect(await noteBody(id)).toBe('changed')

    const gone = await door('database/delete', { table: 'notes', where: { id } }, alice.token)
    expect({ status: gone.status, deleted: gone.body.data.deleted }).toEqual({ status: 200, deleted: 1 })
    expect(await noteBody(id)).toBeNull()
  })

  it('include related rows by the same policy', async () => {
    await addNote(alice.id, 'mine')
    await addNote(bob.id, 'not mine')
    const out = await door('database/query', { table: 'folders', include: { notes: true } }, alice.token)
    expect(out.status).toBe(200)
    expect(out.body.data.data).toHaveLength(1)
    expect(out.body.data.data[0].notes).toEqual([expect.objectContaining({ owner: alice.id, body: 'mine' })])
  })

  it("keep a user's rows from another user's live session, and from a caller with none", async () => {
    const id = await addNote(alice.id, 'mine')
    for (const token of [bob.token, undefined]) {
      const read = await door('database/query', { table: 'notes' }, token)
      expect({ status: read.status, rows: read.body.data.data, count: read.body.data.count }).toEqual({ status: 200, rows: [], count: 0 })
      const included = await door('database/query', { table: 'folders', include: { notes: true } }, token)
      expect(included.body.data.data[0].notes).toEqual([])
      expect((await door('database/update', { table: 'notes', where: { id }, data: { body: 'taken' } }, token)).body.data.updated).toBe(0)
      expect((await door('database/delete', { table: 'notes', where: { id } }, token)).body.data.deleted).toBe(0)
      const planted = await door('database/insert', { table: 'notes', data: { folder_id: FOLDER, owner: alice.id, body: 'planted' } }, token)
      expect(planted.status).toBe(token ? 403 : 401)
    }
    expect(await noteBody(id)).toBe('mine')
  })

  it('claim no session for a token from before sessions, which the policy goes on refusing', async () => {
    await addNote(alice.id, 'mine')
    const before = jwt.sign({ userId: alice.id, email: alice.email, projectId, role: 'user', jti: randomUUID() }, secret, { algorithm: 'HS256', expiresIn: '1h' })
    const made = await door('database/insert', { table: 'seen', data: { door: 'insert' } }, before)
    expect(made.status).toBe(200)
    expect(made.body.data.data.claims).toMatchObject({ role: 'authenticated', sub: alice.id, email: alice.email })
    expect(made.body.data.data.claims).not.toHaveProperty('session_id')
    expect((await door('database/query', { table: 'notes' }, before)).body.data.data).toEqual([])
  })
})

describe('a function reading and writing through ctx.db', () => {
  const EVERY_OPERATION = `
    const before = await ctx.db.query('notes')
    const made = await ctx.db.insert('notes', { folder_id: event.data.folder, owner: event.data.owner, body: 'new' })
    const id = made.id ?? made[0].id
    await ctx.db.update('notes', { id }, { body: 'changed' })
    const changed = await ctx.db.query('notes', { id })
    await ctx.db.delete('notes', { id })
    const after = await ctx.db.query('notes')
    const seen = await ctx.db.insert('seen', { door: 'function' })
    return {
      before: before.map((n) => n.body), changed: changed.map((n) => n.body), after: after.map((n) => n.body),
      claims: (seen.claims ?? seen[0].claims),
    }
  `
  const byName = (name: string, data: Record<string, unknown>, token?: string) => runtime(`fn/${name}`, data, token)
  const byBody = (name: string, data: Record<string, unknown>, token?: string) => web('functions', { name, data }, token)

  beforeAll(async () => {
    await addFunction('every-operation', EVERY_OPERATION)
    await addFunction('read-notes', `return (await ctx.db.query('notes')).map((n) => n.body)`)
  })

  it.each([['/fn/{name}', byName], ['/functions', byBody]])('has the session of its caller on %s', async (_path, call) => {
    await addNote(alice.id, 'mine')
    const out = await call('every-operation', { folder: FOLDER, owner: alice.id }, alice.token)
    expect({ status: out.status, error: out.body.error }).toEqual({ status: 200, error: undefined })
    const result = out.body.result ?? out.body.data.result
    expect(result).toEqual({ before: ['mine'], changed: ['changed'], after: ['mine'], claims: claimsOf(alice.token) })
  }, 60_000)

  it("reads none of a user's rows for another user or for a caller who is not signed in", async () => {
    await addNote(alice.id, 'mine')
    expect((await byName('read-notes', {}, alice.token)).body.result).toEqual(['mine'])
    expect((await byName('read-notes', {}, bob.token)).body.result).toEqual([])
    expect((await byName('read-notes', {})).body.result).toEqual([])
  }, 60_000)
})

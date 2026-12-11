/**
 * THE SDK'S DATA METHODS, THROUGH THE ROUTES THAT SERVE THEM
 * ==========================================================
 * The data routes answer `{ data: <result> }`, and each result carries its rows
 * under a `data` of its own. The SDK read one level too few: create() and
 * update() resolved `{ data: row }`, so `(await backend.notes.create(...)).id`
 * was undefined, and delete() and the query builder resolved the whole answer.
 *
 * Two servers answer these paths. The Next routes
 * (app/api/v1/[projectId]/database/*) serve them wherever Next is the ingress,
 * as on AWS. The runtime (server/routes/database.ts) serves them where traffic
 * reaches it first. The client is driven through each against a real table,
 * and each one's insert answer is pinned, because that shape is what
 * packages/sdk/src/database.ts reads. Both take several rows in one insert,
 * all of them or none (lib/api/v1/insert-rows.ts): the Next route refused an
 * array until 2026-12-05, and the runtime wrote each row in a transaction of
 * its own.
 */

import '@/tests/helpers/real-web-standard'

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'

import { BackenlyClient, type TableClient } from '@backenly/sdk'
import { POST as insertRoute } from '@/app/api/v1/[projectId]/database/insert/route'
import { POST as updateRoute } from '@/app/api/v1/[projectId]/database/update/route'
import { POST as deleteRoute } from '@/app/api/v1/[projectId]/database/delete/route'
import { POST as queryRoute } from '@/app/api/v1/[projectId]/database/query/route'
import app from '@/server/app'
import { mintKey } from '@/lib/auth/key-prefix'
import { prisma } from '@/lib/db'
import { closeAllWorkspacePools } from '@/lib/services/workspace-pool'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { MAX_INSERT_ROWS, MAX_OBJECT_KEYS } from '@/server/routes/database'

interface Note {
  id: string
  title: string
  done: boolean
}

const TABLE = 'notes'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** The origin the in-process transport below answers for. */
const NEXT = 'https://next.backenly.test'

let ownerId = ''
let projectId = ''
let key = ''
let server: http.Server | undefined
let runtime = ''
const schema = () => `workspace_${projectId}`

type Route = (request: NextRequest, props: { params: Promise<{ projectId: string }> }) => Promise<Response>
const NEXT_ROUTES: Record<string, Route> = {
  '/database/insert': insertRoute,
  '/database/update': updateRoute,
  '/database/delete': deleteRoute,
  '/database/query': queryRoute,
}

const realFetch = globalThis.fetch

/**
 * fetch, answered by the Next route handlers in this process: the request the
 * SDK builds goes to the handler as a NextRequest and the handler's own
 * Response comes back. Anything not addressed to NEXT goes to the network.
 */
const nextFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input))
  if (url.origin !== NEXT) return realFetch(input, init)
  const route = NEXT_ROUTES[url.pathname.slice(`/api/v1/${projectId}`.length)]
  if (!route) throw new Error(`no Next route for ${url.pathname}`)
  return route(new NextRequest(url, init as ConstructorParameters<typeof NextRequest>[1]), {
    params: Promise.resolve({ projectId }),
  })
}) as typeof fetch

/** The published client, pointed at one of the two servers. */
const sdk = (apiUrl: string) =>
  new BackenlyClient({ projectId, apiKey: key, apiUrl }) as BackenlyClient & { notes: TableClient<Note> }

/** A raw insert, to see the answer itself rather than what the client makes of it. */
const insert = (base: string, data: unknown) =>
  (base === NEXT ? nextFetch : realFetch)(`${base}/api/v1/${projectId}/database/insert`, {
    method: 'POST',
    headers: { 'x-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ table: TABLE, data }),
  })

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  ownerId = (
    await prisma.user.create({
      data: { email: `sdk-data-routes-${randomUUID()}@example.test`, name: 'sdk data routes fixture' },
      select: { id: true },
    })
  ).id
  projectId = (
    await prisma.project.create({
      data: { name: `sdk-data-routes-${randomUUID()}`, userId: ownerId },
      select: { id: true },
    })
  ).id

  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema()}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "${schema()}".${TABLE} (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       title text NOT NULL,
       done boolean NOT NULL DEFAULT false
     )`,
  )
  await prisma.table.create({ data: { name: TABLE, projectId } })
  // A unique column, so a batch can fail in the database after its rows pass validation.
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "${schema()}".tags (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE)`,
  )
  await prisma.table.create({ data: { name: 'tags', projectId } })

  // A server-side key, as a server-rendered app would hold.
  const minted = mintKey({ keyType: 'public', serviceRole: true })
  key = minted.key
  await prisma.apiKey.create({
    data: {
      name: 'sdk data routes fixture', keyPrefix: minted.prefix, keyHash: hashApiKey(key), keyType: 'public',
      serviceRole: true, permissions: ['read', 'write', 'admin'], capabilities: ['database'],
      projectId, userId: ownerId,
    },
  })

  server = http.createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  runtime = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 180_000)

afterAll(async () => {
  globalThis.fetch = realFetch
  await flushRecordedRequests().catch(() => {})
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  await closeAllWorkspacePools()
  if (projectId) {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema()}" CASCADE`).catch(() => {})
    await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
    await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
    await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 120_000)

describe('through the Next routes (Next as the ingress, as on AWS)', () => {
  let id = ''

  beforeEach(() => {
    globalThis.fetch = nextFetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('answers an insert with { data: { data: row } }', async () => {
    const res = await insert(NEXT, { title: 'pinned' })
    const body = await res.json()
    expect({ status: res.status, body }).toEqual({
      status: 200,
      body: { data: { data: { id: expect.stringMatching(UUID), title: 'pinned', done: false } } },
    })
  })

  it('create() returns the inserted row', async () => {
    const row = await sdk(NEXT).notes.create({ title: 'first' })
    expect(row).toEqual({ id: expect.stringMatching(UUID), title: 'first', done: false })
    id = row.id
  })

  it('get(), list() and count() read it back', async () => {
    const notes = sdk(NEXT).notes
    expect(await notes.get(id)).toEqual({ id, title: 'first', done: false })
    expect((await notes.list()).map((n) => n.title).sort()).toEqual(['first', 'pinned'])
    expect(await notes.count({ title: 'first' })).toBe(1)
  })

  it('update() returns the updated row', async () => {
    expect(await sdk(NEXT).notes.update(id, { done: true })).toEqual({ id, title: 'first', done: true })
  })

  it('the query builder resolves { data: rows, count } for a select and { data, updated } for an update', async () => {
    const backend = sdk(NEXT)
    expect(await backend.from<Note>(TABLE).select().eq('id', id)).toEqual({
      data: [{ id, title: 'first', done: true }],
      count: 1,
    })
    expect(await backend.from<Note>(TABLE).update({ title: 'renamed' }).eq('id', id).execute()).toEqual({
      data: { id, title: 'renamed', done: true },
      updated: 1,
    })
  })

  it('delete() resolves { success: true, deleted: 1 } and the row is gone', async () => {
    const notes = sdk(NEXT).notes
    expect(await notes.delete(id)).toEqual({ success: true, deleted: 1 })
    expect(await notes.get(id)).toBeNull()
  })
})

describe('through the runtime (server/routes/database.ts)', () => {
  it('answers an insert with { data: { data: row } } for one row and { data: { data: rows } } for several', async () => {
    const one = await insert(runtime, { title: 'runtime one' })
    expect({ status: one.status, body: await one.json() }).toEqual({
      status: 200,
      body: { data: { data: { id: expect.stringMatching(UUID), title: 'runtime one', done: false } } },
    })

    const several = await insert(runtime, [{ title: 'runtime two' }, { title: 'runtime three' }])
    expect({ status: several.status, body: await several.json() }).toEqual({
      status: 200,
      body: {
        data: {
          data: [
            { id: expect.stringMatching(UUID), title: 'runtime two', done: false },
            { id: expect.stringMatching(UUID), title: 'runtime three', done: false },
          ],
        },
      },
    })
  })

  it('create() returns the inserted row', async () => {
    const row = await sdk(runtime).notes.create({ title: 'runtime four' })
    expect(row).toEqual({ id: expect.stringMatching(UUID), title: 'runtime four', done: false })
  })

  it('the query builder resolves { data: rows } for an insert of several', async () => {
    const result = await sdk(runtime)
      .from<Note>(TABLE)
      .insert([{ title: 'runtime five' }, { title: 'runtime six' }] as Note[])
      .execute()
    expect(result).toEqual({
      data: [
        { id: expect.stringMatching(UUID), title: 'runtime five', done: false },
        { id: expect.stringMatching(UUID), title: 'runtime six', done: false },
      ],
    })
  })

  it('list() reads the rows back', async () => {
    const titles = (await sdk(runtime).notes.list({ limit: 100 })).map((n) => n.title)
    expect(titles).toEqual(expect.arrayContaining(['runtime one', 'runtime two', 'runtime four', 'runtime six']))
  })
})

/**
 * A body too large to validate is refused before zod sees it: zod 3 walks every
 * element and key before it reports a limit, so very many small rows or keys
 * cost memory out of all proportion to the body's size.
 */
describe('the runtime refuses a body too large to validate (server/routes/database.ts)', () => {
  const post = (path: string, body: unknown) =>
    realFetch(`${runtime}/api/v1/${projectId}/database/${path}`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const written = async (prefix: string) =>
    (await prisma.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM "${schema()}".${TABLE} WHERE title LIKE $1`, `${prefix}%`,
    ))[0].n
  const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]))

  it('refuses an insert of more rows than one request may carry, and writes none of them', async () => {
    const res = await insert(runtime, Array.from({ length: MAX_INSERT_ROWS + 1 }, (_, i) => ({ title: `too many ${i}` })))
    expect(res.status).toBe(413)
    expect((await res.json()).error).toEqual({
      code: 'PAYLOAD_TOO_LARGE',
      message: `An insert can carry at most ${MAX_INSERT_ROWS} rows; send larger loads in batches.`,
    })
    expect(await written('too many ')).toBe(0)
  })

  it('takes the most rows one request may carry', async () => {
    const res = await insert(runtime, Array.from({ length: MAX_INSERT_ROWS }, (_, i) => ({ title: `batch ${i}` })))
    expect(res.status).toBe(200)
    expect(await written('batch ')).toBe(MAX_INSERT_ROWS)
  }, 120_000)

  it('refuses a row, and a where, with more keys than a table can have columns', async () => {
    const row = await insert(runtime, { title: 'wide', ...keys(MAX_OBJECT_KEYS) })
    expect(row.status).toBe(413)
    expect((await row.json()).error.code).toBe('PAYLOAD_TOO_LARGE')
    const where = await post('query', { table: TABLE, where: keys(MAX_OBJECT_KEYS + 1) })
    expect(where.status).toBe(413)
    expect((await where.json()).error.code).toBe('PAYLOAD_TOO_LARGE')
  })
})

/**
 * An insert of several rows, through either server, writes all of them or none
 * (production audit 2026-12-05, D3). The Next route refused an array, which
 * the SDK's insert([...]) sends, and the runtime wrote each row in its own
 * transaction, so a batch that failed part-way left the rows before it.
 */
describe.each([
  ['Next', NEXT],
  ['the runtime', ''],
])('an insert of several rows through %s', (_door, nextBase) => {
  const base = () => nextBase || runtime
  beforeEach(() => {
    if (nextBase) globalThis.fetch = nextFetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('writes every row and answers them in order, each column a row leaves out taking its default', async () => {
    const tag = `several ${randomUUID().slice(0, 8)}`
    const res = await insert(base(), [{ title: `${tag} a`, done: true }, { title: `${tag} b` }])
    expect(res.status).toBe(200)
    expect((await res.json()).data.data).toEqual([
      { id: expect.stringMatching(UUID), title: `${tag} a`, done: true },
      { id: expect.stringMatching(UUID), title: `${tag} b`, done: false },
    ])
  })

  it('writes none of them when one fails in the database', async () => {
    const code = `atomic-${randomUUID().slice(0, 8)}`
    const res = await (nextBase ? nextFetch : realFetch)(`${base()}/api/v1/${projectId}/database/insert`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ table: 'tags', data: [{ code }, { code: `${code}-other` }, { code }] }),
    })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('CONFLICT')
    const written = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM "${schema()}".tags WHERE code LIKE $1`, `${code}%`,
    )
    expect(written[0].n).toBe(0)
  })

  it('answers an empty list with no rows', async () => {
    const res = await insert(base(), [])
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ data: [] })
  })

  it('the query builder inserts several rows', async () => {
    const tag = `builder ${randomUUID().slice(0, 8)}`
    const result = await sdk(base()).from<Note>(TABLE).insert([{ title: `${tag} 1` }, { title: `${tag} 2` }] as Note[]).execute()
    expect(result).toEqual({
      data: [
        { id: expect.stringMatching(UUID), title: `${tag} 1`, done: false },
        { id: expect.stringMatching(UUID), title: `${tag} 2`, done: false },
      ],
    })
  })
})

describe('the Next route checks a list of rows before writing any', () => {
  beforeEach(() => {
    globalThis.fetch = nextFetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('names the row that is not valid, and writes none', async () => {
    const tag = `checked ${randomUUID().slice(0, 8)}`
    const res = await insert(NEXT, [{ title: `${tag} ok` }, { done: true }])
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.error.message).toBe('Row 2 of 2: Validation failed')
    expect(body.error.details.row).toBe(1)
    const written = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM "${schema()}".${TABLE} WHERE title LIKE $1`, `${tag}%`,
    )
    expect(written[0].n).toBe(0)
  })

  it('refuses more rows than one insert may carry, as the runtime does', async () => {
    const res = await insert(NEXT, Array.from({ length: MAX_INSERT_ROWS + 1 }, (_, i) => ({ title: `too many next ${i}` })))
    expect(res.status).toBe(413)
    expect((await res.json()).error).toEqual({
      code: 'PAYLOAD_TOO_LARGE',
      message: `An insert can carry at most ${MAX_INSERT_ROWS} rows; send larger loads in batches.`,
    })
  })

  it('refuses data that is neither an object nor a list of objects', async () => {
    const res = await insert(NEXT, ['not a row'])
    expect(res.status).toBe(400)
    expect((await res.json()).error.message).toBe('data must be an object, or a list of objects.')
  })
})

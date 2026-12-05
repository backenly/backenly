/**
 * How /database/query pages, through every door: the Next route's GET and POST
 * (the ingress on AWS) and the runtime's POST (server/routes/database.ts).
 *
 * Production audit 2026-12-05, D2 and D7: Next read 20 rows by default and
 * refused a limit above 100 while the runtime read 100 and took 1,000, and the
 * SDK's list() said it returned every record. GET answered a nextCursor and
 * then read ?cursor= as a column (400), POST took `cursor` and returned the
 * first page again, and the runtime ignored `page` and `cursor`. Now: 100 by
 * default, at most 1,000; page counts from 1; a cursor is the page before's
 * nextCursor, its last row's value of a unique column (id unless named); and
 * the SDK has page() and listAll().
 */

import '@/tests/helpers/real-web-standard'

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'

import { BackenlyClient, BackenlyError, type TableClient } from '@backenly/sdk'
import { GET as queryGet, POST as queryPost } from '@/app/api/v1/[projectId]/database/query/route'
import app from '@/server/app'
import { mintKey } from '@/lib/auth/key-prefix'
import { prisma } from '@/lib/db'
import { closeAllWorkspacePools } from '@/lib/services/workspace-pool'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { hashApiKey } from '@/server/lib/end-user-identity'

const NEXT = 'https://next.backenly.test'
const ROWS = 28
const EVENTS = 1050
let ownerId = ''
let projectId = ''
let key = ''
let server: http.Server | undefined
let runtime = ''
const schema = () => `workspace_${projectId}`
const realFetch = globalThis.fetch

interface Item { id: string; n: number; label: string; createdAt: string }

type Answer = { status: number; body: any }

const nextPost = async (body: Record<string, unknown>): Promise<Answer> => {
  const res = await queryPost(
    new NextRequest(`${NEXT}/api/v1/${projectId}/database/query`, {
      method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

const runtimePost = async (body: Record<string, unknown>): Promise<Answer> => {
  const res = await realFetch(`${runtime}/api/v1/${projectId}/database/query`, {
    method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

const nextGet = async (query: Record<string, string | number>): Promise<Answer> => {
  const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]))
  const res = await queryGet(
    new NextRequest(`${NEXT}/api/v1/${projectId}/database/query?${qs}`, { headers: { 'x-api-key': key } }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

/** The same request through POST (Next or runtime) or GET, from one description. */
type Door = (r: { table: string; limit?: number; page?: number; cursor?: string; cursorColumn?: string; orderBy?: [string, 'asc' | 'desc'] }) => Promise<Answer>
const viaPost = (send: typeof nextPost): Door => (r) =>
  send({
    table: r.table, limit: r.limit, page: r.page, cursor: r.cursor, cursorColumn: r.cursorColumn,
    ...(r.orderBy ? { orderBy: { [r.orderBy[0]]: r.orderBy[1] } } : {}),
  })
const viaGet: Door = (r) =>
  nextGet({
    table: r.table,
    ...(r.limit !== undefined ? { limit: r.limit } : {}),
    ...(r.page !== undefined ? { page: r.page } : {}),
    ...(r.cursor !== undefined ? { cursor: r.cursor } : {}),
    ...(r.cursorColumn !== undefined ? { cursorColumn: r.cursorColumn } : {}),
    ...(r.orderBy ? { sort: r.orderBy[0], order: r.orderBy[1] } : {}),
  })

const DOORS: Array<[string, Door]> = [
  ['POST through Next', viaPost(nextPost)],
  ['POST through the runtime', viaPost(runtimePost)],
  ['GET through Next', viaGet],
]

const sdk = (apiUrl: string) =>
  new BackenlyClient({ projectId, apiKey: key, apiUrl }) as BackenlyClient & { items: TableClient<Item>; events: TableClient<{ id: string; k: number }> }

const throughNext = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input))
  if (url.origin !== NEXT) return realFetch(input, init)
  return queryPost(new NextRequest(url, init as any), { params: Promise.resolve({ projectId }) })
}) as typeof fetch

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  ownerId = (await prisma.user.create({
    data: { email: `paging-${randomUUID()}@example.test`, name: 'paging fixture' },
    select: { id: true },
  })).id
  projectId = (await prisma.project.create({
    data: { name: `paging-${randomUUID()}`, userId: ownerId },
    select: { id: true },
  })).id
  const T = (t: string) => `"${schema()}"."${t}"`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema()}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE ${T('items')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), n int NOT NULL, label text NOT NULL, ` +
    `"createdAt" timestamptz NOT NULL UNIQUE)`,
  )
  // Distinct to the microsecond, which a JavaScript Date would round away.
  await prisma.$executeRawUnsafe(
    `INSERT INTO ${T('items')} (n, label, "createdAt") SELECT n, CASE WHEN n % 2 = 0 THEN 'even' ELSE 'odd' END, ` +
    `timestamptz '2026-12-01 10:00:00+00' + n * interval '1 millisecond' + n * interval '1 microsecond' ` +
    `FROM generate_series(1, ${ROWS}) AS n`,
  )
  await prisma.$executeRawUnsafe(`CREATE TABLE ${T('events')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), k int NOT NULL)`)
  await prisma.$executeRawUnsafe(`INSERT INTO ${T('events')} (k) SELECT k FROM generate_series(1, ${EVENTS}) AS k`)
  for (const name of ['items', 'events']) await prisma.table.create({ data: { name, projectId } })

  const minted = mintKey({ keyType: 'public', serviceRole: true })
  key = minted.key
  await prisma.apiKey.create({
    data: {
      name: 'paging fixture', keyPrefix: minted.prefix, keyHash: hashApiKey(key), keyType: 'public',
      serviceRole: true, permissions: ['read', 'write', 'admin'], capabilities: [], projectId, userId: ownerId,
    },
  })
  server = http.createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  runtime = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)

afterAll(async () => {
  globalThis.fetch = realFetch
  await flushRecordedRequests().catch(() => {})
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  await closeAllWorkspacePools()
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema()}" CASCADE`).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('the limits, the same through every door', () => {
  it('reads 100 rows unless told, and takes up to 1,000', async () => {
    for (const [, door] of DOORS) {
      const plain = await door({ table: 'items' })
      expect(plain.status).toBe(200)
      expect(plain.body.meta.limit).toBe(100)
      expect(plain.body.data.data).toHaveLength(ROWS)
      const wide = await door({ table: 'events', limit: 1000 })
      expect(wide.status).toBe(200)
      expect(wide.body.data.data).toHaveLength(1000)
      expect(wide.body.meta).toMatchObject({ total: EVENTS, hasMore: true })
    }
  })

  it("the SDK's list() returns every row of a small table", async () => {
    globalThis.fetch = throughNext
    try {
      expect(await sdk(NEXT).items.list()).toHaveLength(ROWS)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe.each(DOORS)('%s', (_door, door) => {
  it('counts pages from 1', async () => {
    const second = await door({ table: 'items', orderBy: ['n', 'asc'], limit: 10, page: 2 })
    expect(second.status).toBe(200)
    expect(second.body.data.data.map((i: Item) => i.n)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
    expect(second.body.meta).toMatchObject({ limit: 10, page: 2, total: ROWS, hasMore: true })
    const zero = await door({ table: 'items', limit: 10, page: 0 })
    expect(zero.status).toBe(400)
  })

  it('follows nextCursor through every row once, in id order, and stops', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let request = 0; request < 10; request++) {
      const page = await door({ table: 'items', limit: 10, orderBy: ['id', 'asc'], ...(cursor ? { cursor } : {}) })
      expect(page.status).toBe(200)
      expect(page.body.meta.total).toBe(ROWS)
      seen.push(...page.body.data.data.map((i: Item) => i.id))
      cursor = page.body.meta.nextCursor ?? undefined
      if (!page.body.meta.hasMore) break
      expect(typeof cursor).toBe('string')
    }
    expect(seen).toHaveLength(ROWS)
    expect(new Set(seen).size).toBe(ROWS)
    expect([...seen].sort()).toEqual(seen)
  })

  it('follows a timestamp cursor exactly, microseconds included, newest first', async () => {
    const seen: number[] = []
    let cursor: string | undefined
    for (let request = 0; request < 10; request++) {
      const page = await door({ table: 'items', limit: 5, cursorColumn: 'createdAt', orderBy: ['createdAt', 'desc'], ...(cursor ? { cursor } : {}) })
      expect(page.status).toBe(200)
      seen.push(...page.body.data.data.map((i: Item) => i.n))
      cursor = page.body.meta.nextCursor ?? undefined
      if (!page.body.meta.hasMore) break
    }
    expect(seen).toEqual(Array.from({ length: ROWS }, (_, i) => ROWS - i))
  })

  it('refuses a cursor on a column whose values repeat', async () => {
    const answer = await door({ table: 'items', cursorColumn: 'label', cursor: 'odd' })
    expect(answer.status).toBe(400)
    expect(answer.body.error.message).toBe(
      'Cursor paging needs a column whose values are unique and never empty, such as id; "label" is not one.',
    )
  })

  it('refuses a cursor with an order on another column, and with a page', async () => {
    const id = (await door({ table: 'items', limit: 1, orderBy: ['id', 'asc'] })).body.data.data[0].id
    const ordered = await door({ table: 'items', cursor: id, orderBy: ['n', 'asc'] })
    expect(ordered.status).toBe(400)
    expect(ordered.body.error.message).toMatch(/^With a cursor, rows are ordered by "id"/)
    const paged = await door({ table: 'items', cursor: id, page: 2 })
    expect(paged.status).toBe(400)
    expect(paged.body.error.message).toBe('Send a cursor, or a page or offset, not both.')
  })
})

describe('the SDK', () => {
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('page() says the total, whether more rows follow, and where the next page starts', async () => {
    globalThis.fetch = throughNext
    const items = sdk(NEXT).items
    const first = await items.page({ limit: 10, orderBy: 'id' })
    expect(first).toMatchObject({ total: ROWS, hasMore: true, limit: 10, page: 1, nextCursor: expect.any(String) })
    expect(first.data).toHaveLength(10)
    const second = await items.page({ limit: 10, orderBy: 'id', cursor: first.nextCursor! })
    expect(second.data[0].id > first.data[9].id).toBe(true)
    expect(second.page).toBeUndefined()
  })

  it.each([
    ['Next', NEXT],
    ['the runtime', ''],
  ])('listAll() returns every row through %s', async (_door, nextBase) => {
    if (nextBase) globalThis.fetch = throughNext
    const events = await sdk(nextBase || runtime).events.listAll()
    expect(events).toHaveLength(EVENTS)
    expect(new Set(events.map((e) => e.id)).size).toBe(EVENTS)
  })

  it('listAll() refuses, rather than returns part of, more rows than its max', async () => {
    globalThis.fetch = throughNext
    let thrown: unknown
    try {
      await sdk(NEXT).events.listAll({ max: 1000 })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(BackenlyError)
    expect((thrown as BackenlyError).code).toBe('RESULT_TOO_LARGE')
  })
})

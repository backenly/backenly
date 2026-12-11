/**
 * /database/query attaches the related rows `include` names, on both servers.
 *
 * The SDK sends `include` for list({ include }) and get(id, { include }). The
 * Next route, which serves the path wherever Next is the ingress (AWS), dropped
 * it with the rest of what its schema did not name, so rows came back without
 * their relations and a misspelt relation was accepted. The runtime's copy
 * applied it, but bound the parent keys as text, so an include over a uuid
 * foreign key failed with "operator does not exist: uuid = text" and answered
 * 500 (production audit 2026-12-05, D4).
 */

import '@/tests/helpers/real-web-standard'

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'

import { BackenlyClient, type TableClient } from '@backenly/sdk'
import { POST as queryRoute } from '@/app/api/v1/[projectId]/database/query/route'
import app from '@/server/app'
import { mintKey } from '@/lib/auth/key-prefix'
import { prisma } from '@/lib/db'
import { clearTableSecurityCache } from '@/lib/api/v1/customer-managed-data'
import { closeAllWorkspacePools } from '@/lib/services/workspace-pool'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { hashApiKey } from '@/server/lib/end-user-identity'

const NEXT = 'https://next.backenly.test'
let ownerId = ''
let projectId = ''
let serviceKey = ''
let publishableKey = ''
let server: http.Server | undefined
let runtime = ''
const schema = () => `workspace_${projectId}`
const realFetch = globalThis.fetch

interface Product { id: string; name: string; category_id: string; categories?: { name: string } }

type Answer = { status: number; body: any }
type Door = (body: unknown, key?: string) => Promise<Answer>

const throughNext: Door = async (body, key = serviceKey) => {
  const res = await queryRoute(
    new NextRequest(`${NEXT}/api/v1/${projectId}/database/query`, {
      method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

const throughRuntime: Door = async (body, key = serviceKey) => {
  const res = await realFetch(`${runtime}/api/v1/${projectId}/database/query`, {
    method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

async function makeKey(serviceRole: boolean) {
  const minted = mintKey({ keyType: 'public', serviceRole })
  await prisma.apiKey.create({
    data: {
      name: 'include fixture', keyPrefix: minted.prefix, keyHash: hashApiKey(minted.key), keyType: 'public',
      serviceRole, permissions: serviceRole ? ['read', 'write', 'admin'] : ['read'], capabilities: [], projectId, userId: ownerId,
    },
  })
  return minted.key
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  ownerId = (await prisma.user.create({
    data: { email: `include-${randomUUID()}@example.test`, name: 'include fixture' },
    select: { id: true },
  })).id
  projectId = (await prisma.project.create({
    data: { name: `include-${randomUUID()}`, userId: ownerId },
    select: { id: true },
  })).id
  const T = (t: string) => `"${schema()}"."${t}"`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema()}"`)
  await prisma.$executeRawUnsafe(`CREATE TABLE ${T('categories')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL)`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE ${T('products')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, ` +
    `category_id uuid REFERENCES ${T('categories')}(id))`,
  )
  // A related table whose row-level security is on but not forced.
  await prisma.$executeRawUnsafe(`CREATE TABLE ${T('reviews')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid REFERENCES ${T('products')}(id), body text)`)
  await prisma.$executeRawUnsafe(`ALTER TABLE ${T('reviews')} ENABLE ROW LEVEL SECURITY`)
  for (const name of ['categories', 'products', 'reviews']) await prisma.table.create({ data: { name, projectId } })

  const mugs = randomUUID()
  await prisma.$executeRawUnsafe(`INSERT INTO ${T('categories')} (id, name) VALUES ('${mugs}', 'mugs'), (gen_random_uuid(), 'empty')`)
  await prisma.$executeRawUnsafe(`INSERT INTO ${T('products')} (name, category_id) VALUES ('blue mug', '${mugs}'), ('red mug', '${mugs}'), ('green mug', '${mugs}')`)

  serviceKey = await makeKey(true)
  publishableKey = await makeKey(false)
  clearTableSecurityCache()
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

describe.each([
  ['Next (the ingress on AWS)', throughNext],
  ['the runtime (server/routes/database.ts)', throughRuntime],
])('include through %s', (_door, query) => {
  it('attaches the row a foreign key points to, as one object', async () => {
    const { status, body } = await query({ table: 'products', orderBy: { name: 'asc' }, include: { categories: true } })
    expect(status).toBe(200)
    expect(body.data.data.map((p: Product) => [p.name, p.categories?.name])).toEqual([
      ['blue mug', 'mugs'], ['green mug', 'mugs'], ['red mug', 'mugs'],
    ])
  })

  it('attaches the rows that point back, as a list', async () => {
    const { status, body } = await query({ table: 'categories', orderBy: { name: 'asc' }, include: { products: true } })
    expect(status).toBe(200)
    expect(body.data.data.map((c: any) => [c.name, c.products.length])).toEqual([['empty', 0], ['mugs', 3]])
  })

  it('refuses a relation the table does not have, naming the ones it has', async () => {
    const { status, body } = await query({ table: 'products', include: { nope: true } })
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details).toEqual({ relation: 'nope', table: 'products', available: ['category', 'reviews'] })
  })
})

describe('the SDK, through the Next route', () => {
  beforeEach(() => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.origin !== NEXT) return realFetch(input, init)
      return queryRoute(new NextRequest(url, init as any), { params: Promise.resolve({ projectId }) })
    }) as typeof fetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('list({ include }) returns each row with its relation', async () => {
    const backend = new BackenlyClient({ projectId, apiKey: serviceKey, apiUrl: NEXT }) as BackenlyClient & { products: TableClient<Product> }
    const rows = await backend.products.list({ include: 'categories', orderBy: 'name' })
    expect(rows.map((p) => p.categories?.name)).toEqual(['mugs', 'mugs', 'mugs'])
  })
})

describe('an include naming a table whose row-level security is not forced, through Next', () => {
  it('is refused to the publishable key with none of its rows', async () => {
    const { status, body } = await throughNext({ table: 'products', include: { reviews: true } }, publishableKey)
    expect(status).toBe(403)
    expect(body.error.code).toBe('ROW_SECURITY_NOT_FORCED')
    expect(JSON.stringify(body)).not.toContain('"reviews":[')
  })
})

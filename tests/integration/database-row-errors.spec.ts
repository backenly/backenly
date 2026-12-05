/**
 * THE DATABASE PAGE SAYS WHY A ROW WAS NOT SAVED
 * ==============================================
 * Inserting a row with a required value missing answered 500 "Failed to
 * insert row" with Prisma's text ("Invalid `prisma.$queryRawUnsafe()`
 * invocation … Code: `23502`. Message: `N/A`"), and the page showed "Failed to
 * insert row". Save and delete did the same. A refusal of what was sent now
 * answers 400, or 409 for a duplicate or a reference, with the reason, in the
 * routes' shape (success, error, message), so the page shows it.
 *
 * The real routes (app/api/database/rows, rows/[rowId]) against a real
 * workspace schema; the project-access wrapper is delegated, as in
 * tests/integration/project-route-response-shape.spec.ts.
 */

import { randomUUID } from 'crypto'

let session = { userId: '', projectId: '' }
jest.mock('@/lib/auth/route-protection', () => {
  const actual = jest.requireActual('@/lib/auth/route-protection')
  return {
    ...actual,
    withProjectAccess: (handler: any) => async (request: any, ctx: any = {}) =>
      handler(request, { user: { userId: session.userId }, project: { id: session.projectId }, projectId: session.projectId, params: ctx.params }),
  }
})

import { prisma } from '@/lib/db/prisma'
import { POST } from '@/app/api/database/rows/route'
import { PUT, DELETE } from '@/app/api/database/rows/[rowId]/route'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

let schema = ''
let parentId = ''
let itemId = ''

function req(method: string, url: string, body?: unknown): any {
  return {
    method,
    url,
    nextUrl: new URL(url),
    headers: new Headers({ 'content-type': 'application/json' }),
    cookies: { get: () => undefined },
    json: async () => body ?? {},
  }
}

async function insert(table: string, data: Record<string, unknown>) {
  const res: any = await POST(req('POST', 'http://localhost:3000/api/database/rows', { type: 'postgresql', schema, table, data }))
  return { status: res.status, body: await res.json() }
}

async function save(table: string, id: string, data: Record<string, unknown>) {
  const url = `http://localhost:3000/api/database/rows/${id}?type=postgresql&table=${table}&schema=${schema}`
  const res: any = await PUT(req('PUT', url, { data }))
  return { status: res.status, body: await res.json() }
}

async function remove(table: string, id: string) {
  const url = `http://localhost:3000/api/database/rows/${id}?type=postgresql&table=${table}&schema=${schema}`
  const res: any = await DELETE(req('DELETE', url))
  return { status: res.status, body: await res.json() }
}

beforeAll(async () => {
  assertSafeTestDatabase()
  session.userId = (await prisma.user.create({ data: { email: `rows-${randomUUID()}@test.invalid` }, select: { id: true } })).id
  session.projectId = (await prisma.project.create({ data: { name: `rows-${randomUUID().slice(0, 8)}`, userId: session.userId }, select: { id: true } })).id
  schema = `workspace_${session.projectId}`
  const raw = (sql: string) => prisma.$executeRawUnsafe(sql)
  await raw(`CREATE SCHEMA "${schema}"`)
  await raw(`CREATE TABLE "${schema}"."categories" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text)`)
  await raw(`CREATE TABLE "${schema}"."items" (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    sku text UNIQUE,
    qty integer,
    category_id uuid REFERENCES "${schema}"."categories"(id),
    status text CHECK (status IN ('draft', 'live')),
    "createdAt" timestamptz DEFAULT now(),
    "updatedAt" timestamptz DEFAULT now()
  )`)
  parentId = (await prisma.$queryRawUnsafe<Array<{ id: string }>>(`INSERT INTO "${schema}"."categories" (name) VALUES ('Mugs') RETURNING id::text`))[0].id
  itemId = (
    await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `INSERT INTO "${schema}"."items" (name, sku, category_id) VALUES ('Mug', 'MUG-1', '${parentId}') RETURNING id::text`,
    )
  )[0].id
}, 60_000)

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: session.projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: session.userId } }).catch(() => {})
})

describe('a row the table cannot take', () => {
  it('names the required column left out of an insert', async () => {
    const { status, body } = await insert('items', { sku: 'MUG-2' })
    expect(status).toBe(400)
    expect(body).toMatchObject({ success: false, error: '"name" is required.', message: '"name" is required.', code: 'VALIDATION_ERROR', column: 'name' })
  })

  it('names the required column a save empties', async () => {
    const { status, body } = await save('items', itemId, { name: null })
    expect(status).toBe(400)
    expect(body).toMatchObject({ error: '"name" is required.', column: 'name' })
  })

  it('names the column a duplicate is in', async () => {
    const { status, body } = await insert('items', { name: 'Mug again', sku: 'MUG-1' })
    expect(status).toBe(409)
    expect(body).toMatchObject({ code: 'CONFLICT', column: 'sku', error: 'Another row already has this "sku". Each row\'s "sku" must be different.' })
  })

  it('says which column cannot read a value', async () => {
    const { status, body } = await insert('items', { name: 'Cup', qty: 'many' })
    expect(status).toBe(400)
    expect(body).toMatchObject({ column: 'qty', error: '"qty" takes integer values, and "many" is not one.' })
  })

  it('says a reference must match an existing row', async () => {
    const { status, body } = await insert('items', { name: 'Cup', category_id: randomUUID() })
    expect(status).toBe(409)
    expect(body).toMatchObject({ code: 'CONFLICT', column: 'category_id', error: '"category_id" must match an existing row in "categories".' })
  })

  it('says a value its check refuses', async () => {
    const { status, body } = await save('items', itemId, { status: 'archived' })
    expect(status).toBe(400)
    expect(body).toMatchObject({ column: 'status', error: '"status" does not allow this value.' })
  })

  it('says which rows still refer to a row it would delete', async () => {
    const { status, body } = await remove('categories', parentId)
    expect(status).toBe(409)
    expect(body).toMatchObject({ code: 'CONFLICT', error: 'Rows in "items" still refer to this row. Delete them or point them at another row first.' })
  })

  it('still saves, inserts and deletes what the table takes', async () => {
    expect((await save('items', itemId, { qty: 3 })).status).toBe(200)
    const created = await insert('items', { name: 'Plate', sku: 'PLT-1' })
    expect(created.status).toBe(201)
    expect((await remove('items', created.body.data.id)).status).toBe(200)
  })
})

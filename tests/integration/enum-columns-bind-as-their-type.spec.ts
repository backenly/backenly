/**
 * AN ENUM COLUMN TAKES A VALUE THROUGH EVERY WRITE PATH
 * =====================================================
 * Values are bound through one cast table (lib/mcp/runtime-db.ts castTarget,
 * coerceValue and columnTypes): each is sent as text with a cast to its
 * column's type, so PostgreSQL's own input parser reads it. The table is keyed
 * by information_schema's data_type, which says only USER-DEFINED for an enum
 * column, so an enum value went out as bare text and PostgreSQL refused it:
 * "column \"status\" is of type order_status but expression is of type text"
 * (42804) on a write, "operator does not exist: order_status = text" (42883) in
 * a filter. columnTypes now reports an enum column as its own type, quoted and
 * qualified, and the cast table casts to it.
 *
 * Real tables with a real enum type, through the MCP data tools and through
 * the Database page's row routes (whose project-access wrapper is delegated,
 * as in tests/integration/project-route-response-shape.spec.ts).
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
import { dbInsert, dbQuery, dbUpdate } from '@/lib/mcp/runtime-db'
import { POST as insertRow } from '@/app/api/database/rows/route'
import { PUT as saveRow } from '@/app/api/database/rows/[rowId]/route'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

let userId = ''
let projectId = ''
let schema = ''

beforeAll(async () => {
  assertSafeTestDatabase()
  userId = (await prisma.user.create({ data: { email: `enum-${randomUUID()}@test.invalid` }, select: { id: true } })).id
  projectId = (await prisma.project.create({ data: { name: `enum-${randomUUID().slice(0, 8)}`, userId }, select: { id: true } })).id
  schema = `workspace_${projectId}`
  const raw = (sql: string) => prisma.$executeRawUnsafe(sql)
  await raw(`CREATE SCHEMA "${schema}"`)
  await raw(`CREATE TYPE "${schema}"."order_status" AS ENUM ('pending', 'shipped', 'delivered')`)
  await raw(`CREATE TABLE "${schema}"."orders" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status "${schema}"."order_status" NOT NULL, note text)`)
  await prisma.table.create({ data: { projectId, name: 'orders', schema } })
  session = { userId, projectId }
}, 60_000)

afterAll(async () => {
  await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
})

describe('the MCP data tools', () => {
  it('insert, filter on and update an enum column', async () => {
    const inserted = await dbInsert(projectId, { table: 'orders', row: { status: 'pending', note: 'first' } })
    expect(inserted.row).toMatchObject({ status: 'pending', note: 'first' })

    const found = await dbQuery(projectId, { table: 'orders', filter: { status: 'pending' } })
    expect(found.rows.map((r: any) => r.note)).toEqual(['first'])

    const updated = await dbUpdate(projectId, { table: 'orders', patch: { status: 'shipped' }, filter: { status: 'pending' } })
    expect(updated.updated).toBe(1)
    expect(updated.rows[0]).toMatchObject({ status: 'shipped' })
  })

  it('refuses a value the enum does not list, naming the column', async () => {
    await expect(dbInsert(projectId, { table: 'orders', row: { status: 'lost' } })).rejects.toThrow(
      'Column "status" takes one of the values its enum lists; "lost" is not one of them.',
    )
  })
})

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

describe('the Database page', () => {
  it('inserts a row with an enum value and saves another', async () => {
    const created: any = await insertRow(
      req('POST', 'http://localhost:3000/api/database/rows', { type: 'postgresql', schema, table: 'orders', data: { status: 'pending', note: 'from the page' } }),
    )
    expect(created.status).toBe(201)
    const row = (await created.json()).data
    expect(row).toMatchObject({ status: 'pending' })

    const url = `http://localhost:3000/api/database/rows/${row.id}?type=postgresql&table=orders&schema=${schema}`
    const saved: any = await saveRow(req('PUT', url, { data: { status: 'delivered' } }))
    expect(saved.status).toBe(200)
    expect((await saved.json()).data).toMatchObject({ status: 'delivered' })
  })

  it('refuses a value the enum does not list with 400 and the column', async () => {
    const res: any = await insertRow(
      req('POST', 'http://localhost:3000/api/database/rows', { type: 'postgresql', schema, table: 'orders', data: { status: 'lost' } }),
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({
      success: false,
      column: 'status',
      error: '"status" takes one of the values its enum lists, and "lost" is not one.',
    })
  })
})

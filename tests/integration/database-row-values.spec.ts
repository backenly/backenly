/**
 * THE DATABASE PAGE SAVES A REFERENCE, A DATE AND A TIME
 * ======================================================
 * The row drawer sends a uuid (a reference to another row, a user's id), a
 * date and a time as strings (components/database/values.ts toColumnValue).
 * PostgresService.insertRow and updateRow bound every value as Prisma binds a
 * JS string, as text, and PostgreSQL does not take text into a uuid, date,
 * time or numeric column: "column \"category_id\" is of type uuid but
 * expression is of type text" (42804). So no such value could be inserted or
 * saved from the Database page. Each value is now bound by its column's type
 * through the one cast table the MCP and function paths use
 * (lib/mcp/runtime-db.ts castTarget/coerceValue).
 *
 * The real routes against a real workspace schema; the project-access wrapper
 * is delegated, as in tests/integration/project-route-response-shape.spec.ts.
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
import { PUT } from '@/app/api/database/rows/[rowId]/route'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

let schema = ''
let categoryId = ''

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

beforeAll(async () => {
  assertSafeTestDatabase()
  session.userId = (await prisma.user.create({ data: { email: `row-values-${randomUUID()}@test.invalid` }, select: { id: true } })).id
  session.projectId = (await prisma.project.create({ data: { name: `row-values-${randomUUID().slice(0, 8)}`, userId: session.userId }, select: { id: true } })).id
  schema = `workspace_${session.projectId}`
  const raw = (sql: string) => prisma.$executeRawUnsafe(sql)
  await raw(`CREATE SCHEMA "${schema}"`)
  await raw(`CREATE TABLE "${schema}"."categories" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text)`)
  await raw(`CREATE TABLE "${schema}"."items" (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    category_id uuid REFERENCES "${schema}"."categories"(id),
    price numeric,
    due date,
    opens_at time,
    shipped_at timestamptz,
    "createdAt" timestamptz DEFAULT now(),
    "updatedAt" timestamptz DEFAULT now()
  )`)
  categoryId = (await prisma.$queryRawUnsafe<Array<{ id: string }>>(`INSERT INTO "${schema}"."categories" (name) VALUES ('Mugs') RETURNING id::text`))[0].id
}, 60_000)

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: session.projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: session.userId } }).catch(() => {})
})

it('inserts a row with a reference, a date, a time and a number sent as text', async () => {
  const res: any = await POST(
    req('POST', 'http://localhost:3000/api/database/rows', {
      type: 'postgresql',
      schema,
      table: 'items',
      data: { name: 'Mug', category_id: categoryId, price: '12.50', due: '2026-12-24', opens_at: '09:30', shipped_at: '2026-12-05T10:00:00.000Z' },
    }),
  )
  expect(res.status).toBe(201)
  const row = (await res.json()).data
  expect(row).toMatchObject({ name: 'Mug', category_id: categoryId })
  const [stored] = await prisma.$queryRawUnsafe<Array<{ price: string; due: string; opens_at: string }>>(
    `SELECT price::text, due::text, opens_at::text FROM "${schema}"."items" WHERE id = '${row.id}'`,
  )
  expect(stored).toEqual({ price: '12.50', due: '2026-12-24', opens_at: '09:30:00' })
})

it('saves a reference and a date on a row', async () => {
  const [{ id }] = await prisma.$queryRawUnsafe<Array<{ id: string }>>(`INSERT INTO "${schema}"."items" (name) VALUES ('Cup') RETURNING id::text`)
  const url = `http://localhost:3000/api/database/rows/${id}?type=postgresql&table=items&schema=${schema}`
  const res: any = await PUT(req('PUT', url, { data: { category_id: categoryId, due: '2027-01-02' } }))
  expect(res.status).toBe(200)
  const [stored] = await prisma.$queryRawUnsafe<Array<{ category_id: string; due: string }>>(
    `SELECT category_id::text, due::text FROM "${schema}"."items" WHERE id = '${id}'`,
  )
  expect(stored).toEqual({ category_id: categoryId, due: '2027-01-02' })
})

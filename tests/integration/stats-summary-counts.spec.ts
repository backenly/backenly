/**
 * GET /api/v1/{projectId}/stats/summary counts as the caller, from the columns
 * the tables have.
 *
 * It read with no identity, so rules that give each user their own orders
 * counted none of them, even for a service-role key; it sorted recent orders
 * by created_at, which tables Backenly creates do not have ("createdAt"); and
 * it turned every failure into a zero (production audit 2026-12-05, D14: a
 * server key saw totalOrders 0 while orders had a row).
 *
 * The local test role is a superuser, which row-level security exempts, so
 * the workspace is handed to a NOSUPERUSER NOBYPASSRLS login with FORCE ROW
 * LEVEL SECURITY, as production's application role holds it, and the route's
 * database connection uses that login.
 */

import '@/tests/helpers/real-web-standard'

import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

import { GET as statsRoute } from '@/app/api/v1/[projectId]/stats/summary/route'
import { mintKey } from '@/lib/auth/key-prefix'
import { prisma } from '@/lib/db'
import { disconnectRegionalClients } from '@/lib/data-plane/regional'
import { jwtClaimFunctionSql, ownRowsPolicies } from '@/lib/postgrest/rls-translation'
import { closeAllWorkspacePools } from '@/lib/services/workspace-pool'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { hashApiKey } from '@/server/lib/end-user-identity'

const ADMIN_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || ''
const originalUrl = process.env.DATABASE_URL
const originalEdition = process.env.BACKENLY_EDITION
const run = crypto.randomBytes(4).toString('hex')
const PLATFORM = `bkn_stats_plat_${run}`
const PASSWORD = crypto.randomBytes(12).toString('hex')

let ownerId = ''
/** A shop with products, and orders each user may see only their own of. */
let shop = { id: '', schema: '', serviceKey: '', publishableKey: '' }
/** A project whose orders table has no status, total or time column. */
let bare = { id: '', schema: '', serviceKey: '', publishableKey: '' }

const ddl = (sql: string) => prisma.$executeRawUnsafe(sql)

async function project(label: string) {
  const id = (await prisma.project.create({ data: { name: `stats-${label}-${run}`, userId: ownerId }, select: { id: true } })).id
  const keys: Record<string, string> = {}
  for (const serviceRole of [true, false]) {
    const minted = mintKey({ keyType: 'public', serviceRole })
    await prisma.apiKey.create({
      data: {
        name: `stats ${label}`, keyPrefix: minted.prefix, keyHash: hashApiKey(minted.key), keyType: 'public',
        serviceRole, permissions: serviceRole ? ['read', 'write', 'admin'] : ['read'], capabilities: [], projectId: id, userId: ownerId,
      },
    })
    keys[serviceRole ? 'serviceKey' : 'publishableKey'] = minted.key
  }
  const schema = `workspace_${id}`
  await ddl(`CREATE SCHEMA "${schema}"`)
  await ddl(jwtClaimFunctionSql(schema))
  return { id, schema, serviceKey: keys.serviceKey, publishableKey: keys.publishableKey }
}

/** Registers the tables as Backenly does and hands them, and the schema, to the platform login. */
async function hand(target: { id: string; schema: string }, tables: string[]) {
  await ddl(`ALTER SCHEMA "${target.schema}" OWNER TO "${PLATFORM}"`)
  for (const t of tables) {
    await ddl(`ALTER TABLE "${target.schema}"."${t}" OWNER TO "${PLATFORM}"`)
    await prisma.table.create({ data: { name: t, projectId: target.id } })
  }
}

async function summary(target: { id: string }, key: string) {
  const res = await statsRoute(
    new NextRequest(`https://next.backenly.test/api/v1/${target.id}/stats/summary`, { headers: { 'x-api-key': key } }),
    { params: Promise.resolve({ projectId: target.id }) },
  )
  return { status: res.status, body: await res.json() }
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  process.env.BACKENLY_EDITION = 'cloud'
  ownerId = (await prisma.user.create({
    data: { email: `stats-${run}@example.test`, name: 'stats fixture' },
    select: { id: true },
  })).id

  const database = new URL(ADMIN_URL).pathname.slice(1)
  await ddl(`CREATE ROLE "${PLATFORM}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`)
  await ddl(`GRANT CREATE, CONNECT ON DATABASE "${database}" TO "${PLATFORM}"`)
  await ddl(`GRANT USAGE ON SCHEMA public TO "${PLATFORM}"`)
  await ddl(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${PLATFORM}"`)
  await ddl(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${PLATFORM}"`)

  shop = await project('shop')
  const S = (t: string) => `"${shop.schema}"."${t}"`
  await ddl(`CREATE TABLE ${S('products')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, stock int NOT NULL)`)
  await ddl(`ALTER TABLE ${S('products')} ENABLE ROW LEVEL SECURITY`)
  await ddl(`ALTER TABLE ${S('products')} FORCE ROW LEVEL SECURITY`)
  await ddl(`CREATE POLICY products_public_read ON ${S('products')} FOR SELECT USING (true)`)
  await ddl(`INSERT INTO ${S('products')} (name, stock) VALUES ('mug', 2), ('tee', 50), ('cap', 5)`)
  await ddl(
    `CREATE TABLE ${S('orders')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, status text NOT NULL, ` +
    `total numeric NOT NULL, "createdAt" timestamptz NOT NULL)`,
  )
  for (const statement of ownRowsPolicies(shop.schema, 'orders', 'user_id').statements) await ddl(statement)
  await ddl(
    `INSERT INTO ${S('orders')} (user_id, status, total, "createdAt") VALUES ` +
    `('${crypto.randomUUID()}', 'pending', 10.5, '2026-12-01T10:00:00Z'), ` +
    `('${crypto.randomUUID()}', 'paid', 20, '2026-12-01T11:00:00Z')`,
  )
  await hand(shop, ['products', 'orders'])

  bare = await project('bare')
  await ddl(`CREATE TABLE "${bare.schema}".orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), note text)`)
  await ddl(`INSERT INTO "${bare.schema}".orders (note) VALUES ('one'), ('two'), ('three')`)
  await hand(bare, ['orders'])

  // From here the routes' workspace connection is the platform login.
  const url = new URL(ADMIN_URL)
  url.username = PLATFORM
  url.password = PASSWORD
  process.env.DATABASE_URL = url.toString()
}, 120_000)

afterAll(async () => {
  await flushRecordedRequests().catch(() => {})
  await disconnectRegionalClients().catch(() => {})
  await closeAllWorkspacePools().catch(() => {})
  process.env.DATABASE_URL = originalUrl
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  await prisma.$executeRawUnsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${PLATFORM}'`).catch(() => {})
  for (const p of [shop, bare]) {
    if (!p.id) continue
    await ddl(`DROP SCHEMA IF EXISTS "${p.schema}" CASCADE`).catch(() => {})
    await prisma.apiKey.deleteMany({ where: { projectId: p.id } }).catch(() => {})
    await prisma.table.deleteMany({ where: { projectId: p.id } }).catch(() => {})
    await prisma.project.deleteMany({ where: { id: p.id } }).catch(() => {})
  }
  await ddl(`DROP OWNED BY "${PLATFORM}"`).catch(() => {})
  await ddl(`DROP ROLE IF EXISTS "${PLATFORM}"`).catch(() => {})
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('stats/summary', () => {
  it('counts every order for a service-role key, with recent orders newest first by "createdAt"', async () => {
    const { status, body } = await summary(shop, shop.serviceKey)
    expect(status).toBe(200)
    expect(body.data).toMatchObject({
      totalProducts: 3,
      lowStockProducts: 2,
      totalOrders: 2,
      pendingOrders: 1,
      totalRevenue: 30.5,
    })
    expect(body.data.recentOrders.map((o: any) => o.status)).toEqual(['paid', 'pending'])
  })

  it('counts only what the rules give anyone for the publishable key alone', async () => {
    const { status, body } = await summary(shop, shop.publishableKey)
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ totalProducts: 3, totalOrders: 0, pendingOrders: 0, totalRevenue: 0, recentOrders: [] })
  })

  it('answers null for a figure whose column the table does not have, and still counts the rows', async () => {
    const { status, body } = await summary(bare, bare.serviceKey)
    expect(status).toBe(200)
    expect(body.data).toEqual({
      totalProducts: null,
      lowStockProducts: null,
      totalOrders: 3,
      pendingOrders: null,
      totalRevenue: null,
      recentOrders: [],
    })
  })
})

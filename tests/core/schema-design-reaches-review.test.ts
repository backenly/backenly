/**
 * SCHEMA DESIGN DEFECTS REACH A PERSON, AND THEIR AGENT
 * =====================================================
 * The per-minute loop evaluates `the_schema_matches_its_own_data` (money in a
 * float, an email column unique in practice with nothing enforcing it, a
 * status column with no CHECK), but like every notify_only gap it never mints
 * a finding for it, and the observer, the path that records notify-only gaps,
 * did not run the probe. Hack Hour rehearsal on production, 2026-12-10: the
 * starter shop's three planted flaws were detected every minute, shown only by
 * a sensor tool no agent is offered, and recorded nowhere: not in
 * `autonomy findings`, not on the Autonomy page. The attendee's agent
 * concluded that Backenly flags none of them.
 *
 * The data opens these gaps with no event: the seed writes rows through the
 * data API, and autovacuum analyses the tables a minute later. So the loop
 * hands what it saw to the observer, which records it for a person.
 *
 * Real PostgreSQL, the real loop, observer, MCP tool and reaper, on the
 * starter's tables filled the way the Hack Hour seed fills them.
 */

import { PrismaClient } from '@prisma/client'
import { randomUUID } from 'crypto'
import { runReconcilerShadow } from '@/lib/autonomy/reconciler'
import { computeDesiredStateDiff, type DesiredStateReport } from '@/lib/autonomy/desired-state'
import { detectSchemaDesignDefects } from '@/lib/autonomy/schema-design'
import { observeGapsTheLoopSaw, runObserverForProject } from '@/lib/services/workspace-observer'
import { dispatchTool } from '@/lib/ai/brain/tools'
import { reapInvariantFindings } from '@/lib/core/finding-reaper'

const prisma = new PrismaClient()
const userId = randomUUID()
const projectId = randomUUID()
const schema = `workspace_${projectId}`
const raw = (sql: string) => prisma.$executeRawUnsafe(sql)
/** A statement as an agent sends it, unqualified, run in the project's schema. */
const inSchema = (sql: string) =>
  prisma.$transaction([raw(`SET LOCAL search_path TO "${schema}"`), raw(sql)])

const SHOP = [
  'missing_unique:customers.email',
  'money_as_float:order_items.unit_price',
  'money_as_float:orders.total',
  'unconstrained_enum:orders.status',
]

type Details = { reason: string; sql: string; evidence: Record<string, number> }
const designFindings = () =>
  prisma.healthFinding.findMany({
    where: { projectId, type: 'schema_design_defect', status: { in: ['open', 'pending_approval'] } },
  })
const located = async () =>
  new Map((await designFindings()).map((f) => [(f.details as any).location as string, f]))
const columnType = async (table: string, column: string) =>
  (await prisma.$queryRawUnsafe<Array<{ t: string }>>(
    `SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute WHERE attrelid = '"${schema}"."${table}"'::regclass AND attname = $1`,
    column,
  ))[0]?.t

/** The Hack Hour seed's shop (attendee kit seed.mjs), generated the same way, with the same seed. */
function hackHourShop() {
  let s = 20261210
  const rand = () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const pick = <T,>(a: T[]) => a[Math.floor(rand() * a.length)]
  const weighted = (pairs: Array<[string, number]>) => { let r = rand() * pairs.reduce((n, [, w]) => n + w, 0); for (const [v, w] of pairs) { if ((r -= w) < 0) return v } return pairs[0][0] }
  const FIRST = ['Ava', 'Noah', 'Mia', 'Liam', 'Zara', 'Kenji', 'Amara', 'Mateo', 'Leila', 'Arjun', 'Sofia', 'Ethan', 'Nia', 'Lucas', 'Yuki', 'Omar', 'Chloe', 'Diego', 'Ines', 'Kofi']
  const LAST = ['Patel', 'Garcia', 'Kim', 'Okafor', 'Rossi', 'Nguyen', 'Silva', 'Cohen', 'Haddad', 'Tanaka', 'Novak', 'Brown', 'Mensah', 'Larsen', 'Moreau']
  const CITIES = ['Lisbon', 'Toronto', 'Nairobi', 'Singapore', 'Berlin', 'Austin', 'Melbourne', 'Bogota']
  const PRODUCTS: Array<[string, number]> = [
    ['Espresso beans 1kg', 18.9], ['Paper filters (100)', 3.1], ['Ceramic mug', 12.7], ['Oat milk 1L', 2.3],
    ['Cold brew bottle', 4.6], ['Pour-over kettle', 49.9], ['Grinder burr set', 29.95], ['Tea sampler', 14.2],
    ['Travel tumbler', 22.4], ['Cocoa tin', 7.35], ['Cleaning tablets', 9.1], ['Gift card', 25],
  ]
  const STATUSES: Array<[string, number]> = [['pending', 15], ['paid', 25], ['shipped', 25], ['delivered', 30], ['cancelled', 5]]

  const phones = Array.from({ length: 40 }, (_, i) => `+1-555-01${String(i + 10).padStart(2, '0')}`)
  const seen = new Set<string>()
  const customers: Array<{ id: string; email: string; full_name: string; phone: string; city: string }> = []
  while (customers.length < 60) {
    const first = pick(FIRST), last = pick(LAST)
    let email = `${first}.${last}@example.com`.toLowerCase()
    for (let n = 2; seen.has(email); n++) email = `${first}.${last}${n}@example.com`.toLowerCase()
    seen.add(email)
    customers.push({ id: randomUUID(), email, full_name: `${first} ${last}`, phone: pick(phones), city: pick(CITIES) })
  }
  const now = Date.now()
  const orders: Array<{ id: string; customer_id: string; status: string; total: number; placed_at: string }> = []
  const items: Array<{ order_id: string; product_name: string; quantity: number; unit_price: number }> = []
  for (let i = 0; i < 240; i++) {
    const mine = Array.from({ length: 1 + Math.floor(rand() * 4) }, () => {
      const [product_name, unit_price] = pick(PRODUCTS)
      return { product_name, unit_price, quantity: 1 + Math.floor(rand() * 3) }
    })
    const order = {
      id: randomUUID(),
      customer_id: pick(customers).id,
      status: weighted(STATUSES),
      total: mine.reduce((sum, it) => sum + it.unit_price * it.quantity, 0),
      placed_at: new Date(now - Math.floor(rand() * 90 * 86400e3)).toISOString(),
    }
    orders.push(order)
    for (const it of mine) items.push({ ...it, order_id: order.id })
  }
  return { customers, orders, items }
}

const lit = (v: string | number) => (typeof v === 'number' ? String(v) : `'${v.replace(/'/g, "''")}'`)
const insert = (table: string, rows: Array<Record<string, string | number>>) =>
  raw(
    `INSERT INTO "${schema}".${table} (${Object.keys(rows[0]).join(', ')}) VALUES ` +
      rows.map((r) => `(${Object.values(r).map(lit).join(', ')})`).join(', '),
  )

beforeAll(async () => {
  await prisma.user.create({ data: { id: userId, email: `design-review+${userId.slice(0, 8)}@backenly.test`, name: 'design', password: 'x' } })
  await prisma.project.create({ data: { id: projectId, name: 'schema-design-review', userId, jwtSecret: 'a'.repeat(64) } })
  // Registered tables are what make a project watchable by the observer.
  for (const name of ['customers', 'orders', 'order_items']) await prisma.table.create({ data: { name, projectId } })

  await raw(`CREATE SCHEMA "${schema}"`)
  // The starter (attendee kit starter.sql), with the columns Backenly adds to every table.
  const kept = `id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz`
  await raw(`CREATE TABLE "${schema}".customers (${kept}, email text NOT NULL, full_name text NOT NULL, phone text, city text)`)
  await raw(`CREATE TABLE "${schema}".orders (${kept}, customer_id uuid NOT NULL REFERENCES "${schema}".customers(id), status text NOT NULL DEFAULT 'pending', total double precision NOT NULL, placed_at timestamptz NOT NULL DEFAULT now())`)
  await raw(`CREATE TABLE "${schema}".order_items (${kept}, order_id uuid NOT NULL REFERENCES "${schema}".orders(id) ON DELETE CASCADE, product_name text NOT NULL, quantity integer NOT NULL CHECK (quantity > 0), unit_price double precision NOT NULL)`)
  await raw(`CREATE INDEX ON "${schema}".orders (customer_id)`)
  await raw(`CREATE INDEX ON "${schema}".order_items (order_id)`)
  // Backenly's own sign-in table, as lib/services/end-user-auth-table.ts makes it:
  // its role column holds a few values on purpose.
  await raw(`CREATE TABLE "${schema}".users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text, name text, role text NOT NULL DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false, last_login timestamptz, "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now())`)

  const shop = hackHourShop()
  expect([shop.customers.length, shop.orders.length, shop.items.length]).toEqual([60, 240, 609])
  await insert('customers', shop.customers)
  await insert('orders', shop.orders)
  await insert('order_items', shop.items)
  await insert('users', shop.customers.map((c, i) => ({ email: c.email, role: ['user', 'admin', 'editor'][i % 3] })))
  // What autovacuum does a minute after the seed.
  await raw(`ANALYZE "${schema}".customers, "${schema}".orders, "${schema}".order_items, "${schema}".users`)
}, 120_000)

afterAll(async () => {
  await raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.healthFinding.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.auditLog.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  await prisma.user.delete({ where: { id: userId } }).catch(() => {})
  await prisma.$disconnect()
}, 60_000)

describe('the Hack Hour shop, seeded through the data API', () => {
  test('the loop sees its three planted flaws and the observer records them for a person', async () => {
    // Money as a float is two columns: the totals, and the prices they are summed from.
    expect(await runReconcilerShadow(projectId)).not.toBeNull()
    const rows = await designFindings()
    expect(rows.map((r) => (r.details as any).location).sort()).toEqual(SHOP)
    // Waiting on a person, never repaired on its own; no other table, Backenly's included.
    for (const r of rows) expect(r.status).toBe('pending_approval')
  }, 240_000)

  test('each says what the data shows, and hands over the statement that fixes it', async () => {
    const f = await located()
    const total = f.get('money_as_float:orders.total')!.details as unknown as Details
    expect(total.reason).toMatch(
      /^orders\.total holds money in double precision, which is binary floating point, and the drift is already in the data: \d+ of the \d+ values Postgres sampled from this column carry floating-point error, such as \d+\.\d{3,} where \d+\.\d\d was meant\. /,
    )
    expect(total.evidence.valuesWithFloatError).toBeGreaterThan(10)
    expect(total.sql).toBe('ALTER TABLE "orders" ALTER COLUMN "total" TYPE numeric(12,2);')

    // Every price in the catalogue is a whole number of cents; the type is still wrong.
    const price = f.get('money_as_float:order_items.unit_price')!.details as unknown as Details
    expect(price.reason).toContain('Values like 0.1 cannot be represented exactly')
    expect(price.evidence.valuesWithFloatError).toBe(0)
    expect(price.sql).toBe('ALTER TABLE "order_items" ALTER COLUMN "unit_price" TYPE numeric(12,2);')

    const status = f.get('unconstrained_enum:orders.status')!.details as unknown as Details
    expect(status.reason).toMatch(/^orders\.status only ever holds 5 different values across 240 rows/)
    expect(status.sql).toBe(
      '-- The values in use today. Add any other value your app writes before you run it.\n' +
        `ALTER TABLE "orders" ADD CONSTRAINT "ck_orders_status" CHECK ("status" IN ('cancelled', 'delivered', 'paid', 'pending', 'shipped'));`,
    )

    const email = f.get('missing_unique:customers.email')!.details as unknown as Details
    expect(email.reason).toMatch(/^customers\.email holds 60 values and every one is already distinct/)
    expect(email.sql).toBe('CREATE UNIQUE INDEX CONCURRENTLY "uq_customers_email" ON "customers" ("email");')
  }, 60_000)

  test('autonomy findings gives an agent the same, with the statement to run', async () => {
    const res = await dispatchTool('list_findings', {}, { projectId, userId, createdThisTurn: new Set<string>(), agentSurface: true } as any)
    expect(res.ok).toBe(true)
    const rows = ((res.data as any).findings as Array<Record<string, string>>).filter((r) => r.type === 'schema_design_defect')
    expect(rows.map((r) => r.target).sort()).toEqual(['customers.email', 'order_items.unit_price', 'orders.status', 'orders.total'])
    for (const r of rows) {
      expect(r.reason).toBeTruthy()
      expect(r.sql).toBeTruthy()
    }
    expect(res.summary).toContain('that statement is the fix, run with apply_migration once the owner agrees')
  }, 60_000)

  test('the loop\'s own pass quotes no value from the data', async () => {
    // What the loop records is counts; the observer quotes values only where the
    // project's data is kept with its findings.
    const loop = await detectSchemaDesignDefects(projectId)
    const total = loop.find((d) => d.details.location === 'money_as_float:orders.total')!
    expect(String(total.details.reason)).not.toContain('such as')
    const status = loop.find((d) => d.details.location === 'unconstrained_enum:orders.status')!
    expect(String(status.details.sql)).not.toContain('delivered')
  }, 60_000)

  test('another pass, and the loop again, keep one row each and apply nothing', async () => {
    await runObserverForProject(projectId)
    expect((await designFindings()).map((r) => (r.details as any).location).sort()).toEqual(SHOP)
    // Everything the loop sees is recorded, so it asks for no pass.
    const report = await computeDesiredStateDiff(projectId)
    expect(await observeGapsTheLoopSaw(projectId, report.violations)).toBe(false)
    expect(await columnType('orders', 'total')).toBe('double precision')
    expect(await columnType('order_items', 'unit_price')).toBe('double precision')
  }, 240_000)

  test('each finding clears when its column is fixed, and only that one', async () => {
    // The reaper as the loop runs it, given exactly what the probe sees now, so
    // no other guarantee's probe decides the outcome (this database has no
    // PostgREST and no contract sweep, and the reaper waits out any probe error).
    const reap = async () => {
      const violations = (await detectSchemaDesignDefects(projectId)).map((d) => ({ type: d.type, details: d.details }))
      await reapInvariantFindings(projectId, { errors: [], violations } as unknown as DesiredStateReport)
    }
    const f = await located()
    // The statements the findings hand over, as the owner's agent would send them.
    await inSchema((f.get('money_as_float:orders.total')!.details as unknown as Details).sql)
    await inSchema((f.get('unconstrained_enum:orders.status')!.details as unknown as Details).sql)
    // Unique however it is kept: a case-blind index on the address counts too.
    await raw(`CREATE UNIQUE INDEX customers_email_lower ON "${schema}".customers (lower(email))`)
    expect(await columnType('orders', 'total')).toBe('numeric(12,2)')

    await reap()
    expect((await designFindings()).map((r) => (r.details as any).location)).toEqual(['money_as_float:order_items.unit_price'])
    // A pass afterwards raises none of them again.
    await runObserverForProject(projectId)
    expect((await designFindings()).map((r) => (r.details as any).location)).toEqual(['money_as_float:order_items.unit_price'])

    await inSchema((f.get('money_as_float:order_items.unit_price')!.details as unknown as Details).sql)
    await reap()
    expect(await designFindings()).toEqual([])
  }, 240_000)
})

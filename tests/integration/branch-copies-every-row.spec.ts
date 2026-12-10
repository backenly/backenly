/**
 * A BRANCH WITH DATA HOLDS EVERY ROW, AS PRODUCTION OWNS A WORKSPACE
 * ==================================================================
 * Hack Hour rehearsal on production (2026-12-10): create_branch with
 * includeData answered "Branch clone failed: new row violates row-level
 * security policy for table "categories"".
 *
 * The clone copies each table with one INSERT … SELECT on the branch pool's
 * connection. Every workspace table has FORCE ROW LEVEL SECURITY, which binds
 * its owner too, and the role Backenly connects as owns the tables without
 * bypassing RLS. With no claims set, the copy ran as nobody:
 *   - a table everyone may read but only the service role may write
 *     (categories) was read in full and then refused on the branch;
 *   - a table only its owners or the service role may read (orders, the
 *     order_items under them, an admin-only table) read as empty, so the
 *     branch got none of its rows and said nothing.
 *
 * The local test role is a superuser, which RLS exempts, so this file hands
 * the workspace to a NOSUPERUSER NOBYPASSRLS login and points the data plane
 * at it, as production's application role is (the harness of
 * column-copies-see-every-row.spec.ts). Policies are installed by Backenly's
 * own installers. Only PostgREST's schema registry is stubbed, as in
 * branch-migrations.spec.ts.
 */

jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'BUILDER' }) }
})
jest.mock('@/lib/postgrest/registration', () => {
  const actual = jest.requireActual('@/lib/postgrest/registration')
  return {
    ...actual,
    registerSchemaByName: async (schema: string) => ({ registered: true, schema }),
    ensureSchemaRegistered: async (projectId: string) => ({ registered: true, schema: `workspace_${projectId}` }),
    unregisterSchema: async () => {},
  }
})

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { createBranch, discardBranch } from '@/lib/branches/engine'
import { disconnectRegionalClients, projectPool } from '@/lib/data-plane/regional'
import { jwtClaimFunctionSql } from '@/lib/postgrest/rls-translation'
import { applyPermissionPolicy } from '@/lib/services/workspace-rls'

const ADMIN_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || ''
const originalUrl = process.env.DATABASE_URL
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

const run = crypto.randomBytes(4).toString('hex')
const PLATFORM = `bkn_branch_rows_${run}`
const PASSWORD = crypto.randomBytes(12).toString('hex')

let ownerId: string
let projectId: string
let main: string
const branchIds: string[] = []

const ddl = (sql: string) => prisma.$executeRawUnsafe(sql)
const rows = <R = any>(sql: string) => prisma.$queryRawUnsafe<R[]>(sql)
const T = (table: string, schema = main) => `"${schema}"."${table}"`

/** Every row of a table as text, in a stable order, read as a superuser reads it (all of them). */
async function contents(schema: string, table: string): Promise<string[]> {
  const out = await rows<{ r: string }>(`SELECT t::text AS r FROM ${T(table, schema)} t ORDER BY 1`)
  return out.map((r) => r.r)
}

/** A table's row security flags and policies, with the schema's own name taken out of the policy text. */
async function security(schema: string, table: string) {
  const [flags] = await rows<{ on: boolean; forced: boolean }>(
    `SELECT c.relrowsecurity AS "on", c.relforcerowsecurity AS forced
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = '${schema}' AND c.relname = '${table}'`,
  )
  const policies = await rows<Record<string, unknown>>(
    `SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check
       FROM pg_policies WHERE schemaname = '${schema}' AND tablename = '${table}' ORDER BY policyname`,
  )
  return { ...flags, policies }
}

async function branchWithData(name: string) {
  const created = await createBranch(projectId, ownerId, name, { includeData: true })
  if (created.ok) branchIds.push((created as { branch: { id: string } }).branch.id)
  return created as typeof created & { error?: string; branch?: { id: string; schemaName: string }; rowsCopied?: Record<string, number> }
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  // jest.setup.js points the executor at an in-memory graph that skips DDL.
  process.env.ENGINE_MODE = 'runtime'
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await ddl(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`)
  }
  ownerId = (await prisma.user.create({
    data: { email: `branch-rows-${run}@example.test`, password: 'not-a-real-hash', name: 'owner' },
  })).id
  const project = await createProvisionedProject({ name: 'branch-copies-every-row', userId: ownerId })
  projectId = project.id
  main = project.postgresSchema

  // The platform role: owns the workspace, is not a superuser, does not bypass RLS.
  const database = new URL(ADMIN_URL).pathname.slice(1)
  await ddl(`CREATE ROLE "${PLATFORM}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`)
  await ddl(`GRANT CREATE, CONNECT ON DATABASE "${database}" TO "${PLATFORM}"`)
  await ddl(`GRANT USAGE ON SCHEMA public TO "${PLATFORM}"`)
  await ddl(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${PLATFORM}"`)
  await ddl(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${PLATFORM}"`)
  await ddl(jwtClaimFunctionSql(main))

  // A shop as Backenly secures one: orders are their owner's, the items under
  // an order are its owner's, a note only the service role may read, and
  // settings no rule covers.
  const alice = crypto.randomUUID()
  const bob = crypto.randomUUID()
  await ddl(`CREATE TABLE ${T('orders')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, total numeric(12,2) NOT NULL)`)
  await ddl(`CREATE TABLE ${T('order_items')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id uuid NOT NULL REFERENCES ${T('orders')}(id) ON DELETE CASCADE, product text NOT NULL, quantity integer NOT NULL)`)
  await ddl(`CREATE TABLE ${T('audit_notes')} (id serial PRIMARY KEY, body text NOT NULL)`)
  await ddl(`CREATE TABLE ${T('settings')} (key text PRIMARY KEY, value text)`)
  const o = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
  await ddl(`INSERT INTO ${T('orders')} (id, user_id, total) VALUES
    ('${o[0]}', '${alice}', 10.56), ('${o[1]}', '${alice}', 99.90), ('${o[2]}', '${bob}', 5.00), ('${o[3]}', '${bob}', 42.10)`)
  await ddl(`INSERT INTO ${T('order_items')} (order_id, product, quantity) VALUES
    ('${o[0]}', 'tea', 2), ('${o[0]}', 'cups', 4), ('${o[1]}', 'kettle', 1), ('${o[2]}', 'tea', 1), ('${o[3]}', 'tray', 3)`)
  await ddl(`INSERT INTO ${T('audit_notes')} (body) VALUES ('refund approved'), ('address changed')`)
  await ddl(`INSERT INTO ${T('settings')} (key, value) VALUES ('currency', 'USD'), ('tax', 'included')`)

  for (const [tableName, template] of [['orders', 'own_rows'], ['order_items', 'related_rows'], ['audit_notes', 'admin_only']] as const) {
    const installed = await applyPermissionPolicy(projectId, { tableName, template })
    if (!installed.success) throw new Error(`${template} on ${tableName}: ${installed.message}`)
  }

  await ddl(`ALTER SCHEMA "${main}" OWNER TO "${PLATFORM}"`)
  for (const table of ['orders', 'order_items', 'audit_notes', 'settings']) await ddl(`ALTER TABLE ${T(table)} OWNER TO "${PLATFORM}"`)

  // From here the data plane connects as the platform role.
  const url = new URL(ADMIN_URL)
  url.username = PLATFORM
  url.password = PASSWORD
  process.env.DATABASE_URL = url.toString()
  await disconnectRegionalClients()
}, 180_000)

afterAll(async () => {
  for (const id of branchIds) await discardBranch(projectId, ownerId, id).catch(() => {})
  await disconnectRegionalClients()
  process.env.DATABASE_URL = originalUrl
  const branches = await prisma.workspaceBranch.findMany({ where: { projectId }, select: { schemaName: true } }).catch(() => [])
  for (const b of branches) await ddl(`DROP SCHEMA IF EXISTS "${b.schemaName}" CASCADE`).catch(() => {})
  if (main) await ddl(`DROP SCHEMA IF EXISTS "${main}" CASCADE`).catch(() => {})
  await ddl(`DROP OWNED BY "${PLATFORM}"`).catch(() => {})
  await ddl(`DROP ROLE IF EXISTS "${PLATFORM}"`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 120_000)

it('is production-shaped: with no claims the platform role sees no order, item or note', async () => {
  const seen = await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL ROLE "${PLATFORM}"`)
    return tx.$queryRawUnsafe<Array<{ orders: number; items: number; notes: number; settings: number }>>(
      `SELECT (SELECT count(*)::int FROM ${T('orders')}) AS orders, (SELECT count(*)::int FROM ${T('order_items')}) AS items,
              (SELECT count(*)::int FROM ${T('audit_notes')}) AS notes, (SELECT count(*)::int FROM ${T('settings')}) AS settings`,
    )
  })
  expect(seen[0]).toEqual({ orders: 0, items: 0, notes: 0, settings: 2 })
})

describe('a branch of tables only their owners or the service role may read', () => {
  let branch: { id: string; schemaName: string }
  let rowsCopied: Record<string, number> | undefined

  it('is created', async () => {
    const created = await branchWithData('owned-rows')
    expect(created.error).toBeUndefined()
    expect(created.ok).toBe(true)
    branch = created.branch!
    rowsCopied = created.rowsCopied
  }, 120_000)

  it('holds every row of every table, as main does', async () => {
    for (const table of ['orders', 'order_items', 'audit_notes', 'settings']) {
      const onMain = await contents(main, table)
      expect(onMain.length).toBeGreaterThan(0)
      expect({ table, rows: await contents(branch.schemaName, table) }).toEqual({ table, rows: onMain })
    }
  })

  it('says how many rows each table got', () => {
    expect(rowsCopied).toEqual({ audit_notes: 2, order_items: 5, orders: 4, settings: 2 })
  })

  it('keeps main\'s row security exactly, forced included', async () => {
    for (const table of ['orders', 'order_items', 'audit_notes', 'settings']) {
      const onMain = await security(main, table)
      expect({ table, ...(await security(branch.schemaName, table)) }).toEqual({ table, ...onMain })
    }
    expect((await security(branch.schemaName, 'orders')).forced).toBe(true)
  })

  it('holds the branch\'s foreign key, checked against the copied rows', async () => {
    const keys = await rows<{ validated: boolean }>(
      `SELECT con.convalidated AS validated FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE con.contype = 'f' AND n.nspname = '${branch.schemaName}' AND c.relname = 'order_items'`,
    )
    expect(keys).toEqual([{ validated: true }])
  })

  it('leaves no claim behind on the connections it used', async () => {
    const pool = await projectPool(projectId, 'branches', { max: 4 })
    const clients = await Promise.all([0, 1, 2, 3].map(() => pool.connect()))
    try {
      for (const client of clients) {
        const { rows: seen } = await client.query<{ claims: string | null; service: string | null; orders: number }>(
          `SELECT current_setting('request.jwt.claims', true) AS claims,
                  current_setting('app.is_service_role', true) AS service,
                  (SELECT count(*)::int FROM ${T('orders')}) AS orders`,
        )
        expect(seen[0].orders).toBe(0)
        expect(seen[0].claims ?? '').not.toContain('service_role')
        expect(seen[0].service ?? '').not.toBe('true')
      }
    } finally {
      for (const client of clients) client.release()
    }
  })
})

describe('a branch of a table everyone may read but only the service role may write', () => {
  beforeAll(async () => {
    // Production's failing table: reference data, read by everyone, written by
    // the service role only (public_read on a table with no owner column).
    process.env.DATABASE_URL = originalUrl
    await disconnectRegionalClients()
    await ddl(`CREATE TABLE ${T('categories')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL)`)
    await ddl(`INSERT INTO ${T('categories')} (name) VALUES ('tea'), ('kitchen'), ('gifts')`)
    const installed = await applyPermissionPolicy(projectId, { tableName: 'categories', template: 'public_read' })
    if (!installed.success) throw new Error(`public_read on categories: ${installed.message}`)
    await ddl(`ALTER TABLE ${T('categories')} OWNER TO "${PLATFORM}"`)
    const url = new URL(ADMIN_URL)
    url.username = PLATFORM
    url.password = PASSWORD
    process.env.DATABASE_URL = url.toString()
    await disconnectRegionalClients()
  }, 120_000)

  it('is created, with every row of it', async () => {
    const created = await branchWithData('reference-rows')
    expect(created.error).toBeUndefined()
    expect(created.ok).toBe(true)
    const schema = created.branch!.schemaName
    expect(await contents(schema, 'categories')).toEqual(await contents(main, 'categories'))
    expect(await security(schema, 'categories')).toEqual(await security(main, 'categories'))
  }, 120_000)
})

describe('a table whose own policies hide rows from Backenly', () => {
  /** Set the database URL back to the superuser's for DDL, run `fn`, and hand the data plane back to the platform role. */
  async function asSuperuser(fn: () => Promise<void>) {
    process.env.DATABASE_URL = originalUrl
    await disconnectRegionalClients()
    try {
      await fn()
    } finally {
      const url = new URL(ADMIN_URL)
      url.username = PLATFORM
      url.password = PASSWORD
      process.env.DATABASE_URL = url.toString()
      await disconnectRegionalClients()
    }
  }

  async function refused(name: string): Promise<string> {
    const before = await rows<{ n: number }>(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname LIKE '${main}_br_%'`)
    const created = await branchWithData(name)
    expect(created.ok).toBe(false)
    const after = await rows<{ n: number }>(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname LIKE '${main}_br_%'`)
    expect(after[0].n).toBe(before[0].n)
    expect(await prisma.workspaceBranch.count({ where: { projectId, name } })).toBe(0)
    return created.error ?? ''
  }

  it('refuses the branch by the table\'s name when no read policy admits Backenly, and creates nothing', async () => {
    // Written by the project, not by Backenly: each person reads their own
    // diary entries, and nothing lets the service role read the rest.
    await asSuperuser(async () => {
      await ddl(`CREATE TABLE ${T('diary')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL, body text)`)
      await ddl(`INSERT INTO ${T('diary')} (owner_id, body) VALUES (gen_random_uuid(), 'private'), (gen_random_uuid(), 'also private')`)
      await ddl(`ALTER TABLE ${T('diary')} ENABLE ROW LEVEL SECURITY`)
      await ddl(`ALTER TABLE ${T('diary')} FORCE ROW LEVEL SECURITY`)
      await ddl(`CREATE POLICY own_entries ON ${T('diary')} FOR SELECT USING (owner_id::text = "${main}".backenly_jwt_claim('sub'))`)
      await ddl(`ALTER TABLE ${T('diary')} OWNER TO "${PLATFORM}"`)
    })
    const error = await refused('hidden-diary')
    expect(error).toContain('Backenly cannot read every row of "diary"')
    expect(error).toContain('own_entries')
    expect(error).toContain('Create the branch without data')
    await asSuperuser(async () => { await ddl(`DROP TABLE ${T('diary')}`) })
  }, 120_000)

  it('refuses it when a restrictive policy hides rows from Backenly, though another admits it', async () => {
    await asSuperuser(async () => {
      await ddl(`CREATE TABLE ${T('ledger')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), region text NOT NULL)`)
      await ddl(`INSERT INTO ${T('ledger')} (region) VALUES ('eu'), ('us')`)
      const installed = await applyPermissionPolicy(projectId, { tableName: 'ledger', template: 'admin_only' })
      if (!installed.success) throw new Error(`admin_only on ledger: ${installed.message}`)
      await ddl(`CREATE POLICY eu_only ON ${T('ledger')} AS RESTRICTIVE FOR SELECT USING (region = 'eu')`)
      await ddl(`ALTER TABLE ${T('ledger')} OWNER TO "${PLATFORM}"`)
    })
    const error = await refused('hidden-ledger')
    expect(error).toContain('Backenly cannot read every row of "ledger"')
    expect(error).toContain('eu_only')
    await asSuperuser(async () => { await ddl(`DROP TABLE ${T('ledger')}`) })
  }, 120_000)

  it('copies a table whose restrictive policy admits the service role', async () => {
    await asSuperuser(async () => {
      await ddl(`CREATE TABLE ${T('regions')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), region text NOT NULL)`)
      await ddl(`INSERT INTO ${T('regions')} (region) VALUES ('eu'), ('us'), ('in')`)
      const installed = await applyPermissionPolicy(projectId, { tableName: 'regions', template: 'admin_only' })
      if (!installed.success) throw new Error(`admin_only on regions: ${installed.message}`)
      await ddl(`CREATE POLICY eu_or_backenly ON ${T('regions')} AS RESTRICTIVE FOR SELECT
        USING ("${main}".backenly_jwt_claim('role') = 'service_role' OR region = 'eu')`)
      await ddl(`ALTER TABLE ${T('regions')} OWNER TO "${PLATFORM}"`)
    })
    const created = await branchWithData('restricted-regions')
    expect(created.error).toBeUndefined()
    expect(await contents(created.branch!.schemaName, 'regions')).toEqual(await contents(main, 'regions'))
    expect(created.rowsCopied?.regions).toBe(3)
  }, 120_000)
})

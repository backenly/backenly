/**
 * ON A CUSTOMER-MANAGED PROJECT, NO APPLICATION PATH WRITES ITS ACCESS RULES
 * ==========================================================================
 *
 * The database side is tests/integration/customer-managed-security-sql.spec.ts.
 * This is the application's: every path that writes row-level security,
 * grants, column defaults or columns on its own, or on an agent's word, and
 * that a project whose own migrations write them must not reach
 * (lib/security/security-mode.ts):
 *
 *   applyPermissionPolicy     set_rls, add_rls, the autonomy loop's policy
 *                             repairs, the readiness fixer, the teams rules
 *   removePermissionPolicy    remove_permission
 *   the auto-RLS paths        every create_table, REGISTER_TABLE, adoption,
 *                             and the reconciler after each governed change
 *   adoption                  tables made over a direct connection: recorded,
 *                             nothing installed beside the project's policies
 *   the autonomy loop         reports, and runs only what touches none of them
 *   apply_migration           would add Backenly's own columns, so does not run
 *
 * Then the setting itself: written to the project row and to the project's
 * own database, where the event triggers read it, and switched back to
 * Backenly only when asked twice.
 *
 * Real PostgreSQL throughout. The executor's schema registration and the
 * route's session are replaced, as in the other executor suites: the shared
 * test database carries no PostgREST registry, and must not, since its event
 * triggers would then act on every other suite's schemas.
 */

jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'BUILDER', logRetentionDays: 30 }) }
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

// The security-mode route's session: an admin of whichever project the case names.
const session = { projectId: '', userId: '' }
jest.mock('@/lib/middleware/projectValidation', () => ({
  ...jest.requireActual('@/lib/middleware/projectValidation'),
  withProjectValidation: (_req: unknown, handler: (v: { projectId: string; userId: string }) => unknown) => handler(session),
}))

import '../helpers/next-request-polyfill'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Client } from 'pg'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { executeAction } from '@/lib/ai/minimal-executor'
import { applyCandidate } from '@/lib/ai/agentic-fix-loop'
import { applyMigrationToMain } from '@/lib/mcp/apply-migration'
import { applyPermissionPolicy, autoApplyRlsIfNeeded, reconcileAutoRls } from '@/lib/services/workspace-rls'
import { disconnectRegionalClients, forgetProjectDatabase } from '@/lib/data-plane/regional'
import {
  autonomousRepairRefusal,
  getSecurityMode,
  isCustomerManaged,
  securityModeMirrorAgrees,
  SecurityModeUnavailableError,
  setSecurityMode,
} from '@/lib/security/security-mode'
import { GET as GET_MODE, PUT as PUT_MODE } from '@/app/api/projects/[id]/security-mode/route'
import { installChangeLedgerGuard } from '../helpers/change-ledger-guard'

const REFUSED = /managed by its own migrations/

let ownerId = ''
let customer = ''
let customerSchema = ''
let managed = ''
const originalEngineMode = process.env.ENGINE_MODE

const ddl = (sql: string) => prisma.$executeRawUnsafe(sql)
const T = (schema: string, table: string) => `"${schema}"."${table}"`

async function policiesOn(schema: string, table: string): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ p: string }>>(
    `SELECT policyname::text AS p FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY 1`,
    schema,
    table,
  )
  return rows.map((r) => r.p)
}

async function defaultOf(schema: string, table: string, column: string): Promise<string | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{ d: string | null }>>(
    `SELECT column_default AS d FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
    schema,
    table,
    column,
  )
  return rows[0]?.d ?? null
}

async function project(name: string, securityMode: 'managed' | 'customer'): Promise<{ id: string; schema: string }> {
  const id = randomUUID()
  const schema = `workspace_${id}`
  await prisma.project.create({ data: { id, name, userId: ownerId, securityMode } as any })
  await prisma.workspace.create({ data: { name, projectId: id, postgresSchema: schema } as any })
  await ddl(`CREATE SCHEMA "${schema}"`)
  return { id, schema }
}

const run = (projectId: string, action: string, params: Record<string, unknown>) =>
  executeAction({ action, params } as any, projectId, undefined, 0, undefined, false)

beforeAll(async () => {
  process.env.ENGINE_MODE = 'runtime'
  await installChangeLedgerGuard()
  ownerId = (await prisma.user.create({
    data: { email: `custsec-${randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'Security Owner' },
  })).id
  ;({ id: customer, schema: customerSchema } = await project('customer-managed', 'customer'))
  ;({ id: managed } = await project('backenly-managed', 'managed'))

  // What the project's migrations wrote over its read-write connection: a
  // table whose owner column Backenly would default and protect, with a
  // policy of its own that Backenly's template install would drop.
  await ddl(`CREATE TABLE ${T(customerSchema, 'posts')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid, title text)`)
  await ddl(`ALTER TABLE ${T(customerSchema, 'posts')} ENABLE ROW LEVEL SECURITY`)
  await ddl(`CREATE POLICY service_all ON ${T(customerSchema, 'posts')} TO service_role USING (true) WITH CHECK (true)`)
  await ddl(`CREATE POLICY read_published ON ${T(customerSchema, 'posts')} FOR SELECT TO authenticated USING (true)`)
}, 180_000)

afterAll(async () => {
  process.env.ENGINE_MODE = originalEngineMode
  for (const id of [customer, managed]) {
    if (!id) continue
    await ddl(`DROP SCHEMA IF EXISTS "workspace_${id}" CASCADE`).catch(() => {})
    await prisma.schemaDriftEvent.deleteMany({ where: { projectId: id } }).catch(() => {})
    await prisma.permissionPolicy.deleteMany({ where: { projectId: id } }).catch(() => {})
    await prisma.auditLog.deleteMany({ where: { projectId: id } }).catch(() => {})
    await prisma.table.deleteMany({ where: { projectId: id } }).catch(() => {})
    await prisma.workspace.deleteMany({ where: { projectId: id } }).catch(() => {})
    await prisma.project.deleteMany({ where: { id } }).catch(() => {})
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 120_000)

describe('row-level security on a customer-managed project', () => {
  it('is refused through applyPermissionPolicy, and nothing changes', async () => {
    const result = await applyPermissionPolicy(customer, { tableName: 'posts', template: 'own_rows', userIdColumn: 'owner_id' })
    expect(result.success).toBe(false)
    expect(result.message).toMatch(REFUSED)
    expect(await policiesOn(customerSchema, 'posts')).toEqual(['read_published', 'service_all'])
    expect(await prisma.permissionPolicy.count({ where: { projectId: customer } })).toBe(0)
  })

  it('is refused through set_rls, and the policies its migrations wrote stay, USING (true) ones included', async () => {
    const r = await run(customer, 'SET_PERMISSION', {
      tableName: 'posts',
      template: 'custom',
      commands: { select: 'true', insert: 'true', update: 'true', delete: 'true' },
    })
    expect(r.success).toBe(false)
    expect(r.message).toMatch(REFUSED)
    expect((r as any).code).toBe('CUSTOMER_MANAGED_SECURITY')
    expect(await policiesOn(customerSchema, 'posts')).toEqual(['read_published', 'service_all'])
  })

  it('is refused through remove_permission, which says so instead of failing', async () => {
    // Confirmed, as a person's approval sends it: the refusal is about the
    // project, not a missing confirmation.
    const r = await run(customer, 'REMOVE_PERMISSION', { tableName: 'posts', confirmed: true })
    expect(r.success).toBe(false)
    expect((r as any).code).toBe('CUSTOMER_MANAGED_SECURITY')
    expect(r.message).toMatch(REFUSED)
    expect(await policiesOn(customerSchema, 'posts')).toEqual(['read_published', 'service_all'])
  })

  it('is never added by the auto-RLS paths, which say why', async () => {
    const outcome = await autoApplyRlsIfNeeded(customer, 'posts', [], {}, { closeWhenUndecidable: true })
    expect(outcome.applied).toBe(false)
    expect(outcome.notice).toMatch(REFUSED)
    expect(await reconcileAutoRls(customer)).toEqual([])
    expect(await policiesOn(customerSchema, 'posts')).toEqual(['read_published', 'service_all'])
    expect(await defaultOf(customerSchema, 'posts', 'owner_id')).toBeNull()
  })

  it("is still Backenly's to keep on its own tables", async () => {
    // Not refused for being customer-managed: it gets as far as the table,
    // which this project has not created.
    const result = await applyPermissionPolicy(customer, { tableName: '_bookkeeping', template: 'admin_only' })
    expect(result.message).not.toMatch(REFUSED)
  })
})

describe('adopting a table made over a direct connection', () => {
  it('records it and installs nothing: no default, no Backenly policy, theirs kept', async () => {
    await ddl(`CREATE TABLE ${T(customerSchema, 'profiles')} (id uuid PRIMARY KEY, owner_id uuid, user_id uuid, bio text)`)
    await ddl(`ALTER TABLE ${T(customerSchema, 'profiles')} ENABLE ROW LEVEL SECURITY`)
    await ddl(`CREATE POLICY anyone_reads ON ${T(customerSchema, 'profiles')} FOR SELECT TO anon, authenticated USING (true)`)
    await prisma.schemaDriftEvent.create({
      data: {
        projectId: customer,
        roleName: 'bkn_rw_000000000000',
        commandTag: 'CREATE TABLE',
        objectType: 'table',
        objectIdentity: `${customerSchema}.profiles`,
        schemaName: customerSchema,
        status: 'pending',
      } as any,
    })

    const r = await run(customer, 'ADOPT_EXTERNAL_SCHEMA', {})

    expect(r.success).toBe(true)
    expect(await prisma.table.count({ where: { projectId: customer, name: 'profiles' } })).toBe(1)
    expect(await policiesOn(customerSchema, 'profiles')).toEqual(['anyone_reads'])
    expect(await defaultOf(customerSchema, 'profiles', 'owner_id')).toBeNull()
    expect(await defaultOf(customerSchema, 'profiles', 'user_id')).toBeNull()
    expect(await prisma.permissionPolicy.count({ where: { projectId: customer } })).toBe(0)
    // And the reconciler that follows every governed change finds nothing to do.
    expect(await reconcileAutoRls(customer)).toEqual([])
    expect(await policiesOn(customerSchema, 'posts')).toEqual(['read_published', 'service_all'])
  })
})

describe('the autonomy loop on a customer-managed project', () => {
  it('reports a policy repair instead of running it', async () => {
    const refusal = await autonomousRepairRefusal(customer, 'SET_PERMISSION')
    expect(refusal).toMatch(/Reported, not repaired/)
    const applied = await applyCandidate(
      { id: 'fix-1', action: 'SET_PERMISSION', params: { tableName: 'posts', template: 'own_rows', userIdColumn: 'owner_id' } } as any,
      customer,
    )
    expect(applied.success).toBe(false)
    expect(applied.message).toMatch(/Reported, not repaired/)
    expect(await policiesOn(customerSchema, 'posts')).toEqual(['read_published', 'service_all'])
  })

  it('still runs what touches no grant, policy, default or column', async () => {
    for (const action of ['CREATE_INDEX', 'VACUUM_TABLE', 'REINDEX_INDEX', 'HEAL_DATA_PLANE', 'REGISTER_TABLE', 'ADOPT_EXTERNAL_SCHEMA']) {
      expect(await autonomousRepairRefusal(customer, action)).toBeNull()
    }
    // A repair nobody has decided about is reported, not run.
    expect(await autonomousRepairRefusal(customer, 'SOME_FUTURE_REPAIR')).toMatch(/Reported, not repaired/)
  })

  it('is untouched on a managed project', async () => {
    expect(await autonomousRepairRefusal(managed, 'SET_PERMISSION')).toBeNull()
    expect(await isCustomerManaged(managed)).toBe(false)
  })
})

describe('apply_migration on a customer-managed project', () => {
  it('runs nothing, and points at the read-write connection', async () => {
    const outcome = await applyMigrationToMain(customer, ownerId, 'CREATE TABLE things (name text)', { workspaceSchema: customerSchema })
    expect(outcome.ok).toBe(false)
    expect((outcome as any).code).toBe('CUSTOMER_MANAGED_SECURITY')
    expect((outcome as any).hint).toMatch(/read-write database connection/)
    const [exists] = await prisma.$queryRawUnsafe<Array<{ t: string | null }>>(`SELECT to_regclass($1)::text AS t`, `"${customerSchema}".things`)
    expect(exists.t).toBeNull()
  })
})

describe('a mode the application does not know', () => {
  it('is treated as customer-managed by every writer', async () => {
    const odd = await project('unknown-mode', 'managed')
    try {
      await prisma.$executeRawUnsafe(`UPDATE projects SET "securityMode" = 'something-else' WHERE id = $1`, odd.id)
      expect(await getSecurityMode(odd.id)).toBe('customer')
      expect(await isCustomerManaged(odd.id)).toBe(true)
    } finally {
      await ddl(`DROP SCHEMA IF EXISTS "${odd.schema}" CASCADE`).catch(() => {})
      await prisma.workspace.deleteMany({ where: { projectId: odd.id } }).catch(() => {})
      await prisma.project.deleteMany({ where: { id: odd.id } }).catch(() => {})
    }
  })
})

describe('a mode that cannot be read', () => {
  // Read as customer-managed, the auto-RLS path used to leave a new table
  // alone, while a managed project's database had granted the API roles on it:
  // a table the publishable key could read. It is closed instead.
  it('closes a new table with row-level security and no policy, opening nothing and writing no rule', async () => {
    const blip = await project('unreadable-mode', 'managed')
    try {
      await ddl(`CREATE TABLE "${blip.schema}".notes (id serial PRIMARY KEY, body text)`)
      // The one read that fails is the mode's (a platform-database blip); the table and its schema are real.
      jest.spyOn(prisma.project, 'findUnique').mockRejectedValueOnce(new Error('connection terminated unexpectedly'))
      const outcome = await autoApplyRlsIfNeeded(blip.id, 'notes', [], {}, { closeWhenUndecidable: true })
      expect(outcome).toMatchObject({ applied: true, closedByDefault: true, template: null })
      expect(outcome.notice).toMatch(/could not be read/)
      const [rls] = await prisma.$queryRawUnsafe<Array<{ enabled: boolean }>>(
        `SELECT relrowsecurity AS enabled FROM pg_class WHERE oid = to_regclass($1)`,
        `"${blip.schema}".notes`,
      )
      expect(rls.enabled).toBe(true)
      expect(await policiesOn(blip.schema, 'notes')).toEqual([])
    } finally {
      jest.restoreAllMocks()
      await ddl(`DROP SCHEMA IF EXISTS "${blip.schema}" CASCADE`).catch(() => {})
      await prisma.workspace.deleteMany({ where: { projectId: blip.id } }).catch(() => {})
      await prisma.project.deleteMany({ where: { id: blip.id } }).catch(() => {})
    }
  })
})

// ── The setting itself, on a project with a database of its own ─────────────

describe('choosing who manages a project\'s security', () => {
  const ADMIN_URL = process.env.TEST_DATABASE_URL!
  const withDb = (name: string) => {
    const u = new URL(ADMIN_URL)
    u.pathname = `/${name}`
    return u.toString()
  }
  const authenticator = `bkn_auth_test_${randomBytes(4).toString('hex')}`
  const withHelpers = `p_${randomBytes(16).toString('hex')}`
  const withoutHelpers = `p_${randomBytes(16).toString('hex')}`
  let own = ''
  let bare = ''

  async function on<T = any>(db: string, query: string, params: unknown[] = []): Promise<T[]> {
    const c = new Client({ connectionString: withDb(db) })
    await c.connect()
    try {
      return (await c.query(query, params)).rows as T[]
    } finally {
      await c.end()
    }
  }

  async function dedicated(name: string, database: string): Promise<string> {
    const id = randomUUID()
    await prisma.project.create({ data: { id, name, userId: ownerId, databaseTenancy: 'dedicated', databaseName: database } as any })
    await prisma.workspace.create({ data: { name, projectId: id, postgresSchema: `workspace_${id}` } as any })
    forgetProjectDatabase(id)
    await on(database, `CREATE SCHEMA "workspace_${id}"`)
    return id
  }

  const request = (projectId: string, method: 'GET' | 'PUT', body?: unknown) =>
    new NextRequest(`https://backenly.test/api/projects/${projectId}/security-mode`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })

  // A project's own database is opened on the region's data instance, which
  // here is the test server (as tests/integration/project-database-resolution.spec.ts sets it).
  const originalDataUrl = process.env.DATA_DATABASE_URL

  beforeAll(async () => {
    process.env.DATA_DATABASE_URL = withDb('postgres')
    for (const db of [withHelpers, withoutHelpers]) await on('postgres', `CREATE DATABASE ${db}`)
    await on('postgres', `ALTER DATABASE ${withHelpers} SET backenly.app_role = '${decodeURIComponent(new URL(ADMIN_URL).username)}'`)
    for (const file of ['postgrest-schema-registry.sql', 'postgrest-ddl-sync.sql']) {
      const text = fs.readFileSync(path.join(process.cwd(), 'scripts', 'sql', file), 'utf8').replace(/backenly_authenticator/g, authenticator)
      await on(withHelpers, text)
    }
    own = await dedicated('own-database', withHelpers)
    bare = await dedicated('database-without-helpers', withoutHelpers)
  }, 180_000)

  afterAll(async () => {
    await disconnectRegionalClients().catch(() => {})
    for (const id of [own, bare]) {
      if (!id) continue
      await prisma.auditLog.deleteMany({ where: { projectId: id } }).catch(() => {})
      await prisma.workspace.deleteMany({ where: { projectId: id } }).catch(() => {})
      await prisma.project.deleteMany({ where: { id } }).catch(() => {})
    }
    await on(withHelpers, `DROP OWNED BY ${authenticator} CASCADE`).catch(() => {})
    for (const db of [withHelpers, withoutHelpers]) await on('postgres', `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {})
    await on('postgres', `DROP ROLE IF EXISTS ${authenticator}`).catch(() => {})
    if (originalDataUrl === undefined) delete process.env.DATA_DATABASE_URL
    else process.env.DATA_DATABASE_URL = originalDataUrl
  }, 120_000)

  it('writes the project row and its database, and records who changed it', async () => {
    expect((await prisma.project.findUnique({ where: { id: own }, select: { rpcEnabled: true } }))?.rpcEnabled).toBe(false)
    const result = await setSecurityMode(own, 'customer', { userId: ownerId })
    expect(result).toEqual({ mode: 'customer', changed: true })
    expect(await getSecurityMode(own)).toBe('customer')
    // Its functions may be called over HTTP from now on, until its owner turns that off.
    expect((await prisma.project.findUnique({ where: { id: own }, select: { rpcEnabled: true } }))?.rpcEnabled).toBe(true)
    expect(await securityModeMirrorAgrees(own)).toBe(true)
    const [row] = await on<{ c: boolean }>(withHelpers, `SELECT public.backenly_pgrst_is_customer_managed($1) AS c`, [`workspace_${own}`])
    expect(row.c).toBe(true)
    const audit = await prisma.auditLog.findFirst({ where: { projectId: own, action: 'SECURITY_MODE_CHANGED' } })
    expect(JSON.parse(audit!.details!)).toEqual({ from: 'managed', to: 'customer' })
    expect(audit!.userId).toBe(ownerId)
  })

  it('asks twice before handing security back to Backenly', async () => {
    Object.assign(session, { projectId: own, userId: ownerId })
    const read = await GET_MODE(request(own, 'GET'))
    expect(await read.json()).toEqual({ mode: 'customer', databaseAgrees: true, available: true })

    const unconfirmed = await PUT_MODE(request(own, 'PUT', { mode: 'managed' }))
    expect(unconfirmed.status).toBe(409)
    expect((await unconfirmed.json()).code).toBe('CONFIRM_REQUIRED')
    expect(await getSecurityMode(own)).toBe('customer')

    const confirmed = await PUT_MODE(request(own, 'PUT', { mode: 'managed', confirm: true }))
    expect(confirmed.status).toBe(200)
    expect(await confirmed.json()).toEqual({ mode: 'managed', changed: true })
    const [row] = await on<{ c: boolean }>(withHelpers, `SELECT public.backenly_pgrst_is_customer_managed($1) AS c`, [`workspace_${own}`])
    expect(row.c).toBe(false)
  })

  it('asks too before writing managed to a database that still says customer', async () => {
    // A switch that failed half way, or a restore: the row says managed, the database customer.
    expect(await getSecurityMode(own)).toBe('managed')
    await on(withHelpers, `SELECT public.backenly_pgrst_set_security_mode($1, 'customer')`, [`workspace_${own}`])
    expect(await securityModeMirrorAgrees(own)).toBe(false)
    Object.assign(session, { projectId: own, userId: ownerId })

    const unconfirmed = await PUT_MODE(request(own, 'PUT', { mode: 'managed' }))
    expect(unconfirmed.status).toBe(409)
    expect((await unconfirmed.json()).code).toBe('CONFIRM_REQUIRED')
    const [still] = await on<{ c: boolean }>(withHelpers, `SELECT public.backenly_pgrst_is_customer_managed($1) AS c`, [`workspace_${own}`])
    expect(still.c).toBe(true)

    const confirmed = await PUT_MODE(request(own, 'PUT', { mode: 'managed', confirm: true }))
    expect(confirmed.status).toBe(200)
    expect(await securityModeMirrorAgrees(own)).toBe(true)
  })

  it('refuses an unknown mode', async () => {
    Object.assign(session, { projectId: own, userId: ownerId })
    const res = await PUT_MODE(request(own, 'PUT', { mode: 'open' }))
    expect(res.status).toBe(400)
  })

  it('changes nothing on a database that has not taken the release that knows the setting', async () => {
    await expect(setSecurityMode(bare, 'customer', { userId: ownerId })).rejects.toBeInstanceOf(SecurityModeUnavailableError)
    expect(await getSecurityMode(bare)).toBe('managed')
    Object.assign(session, { projectId: bare, userId: ownerId })
    const res = await PUT_MODE(request(bare, 'PUT', { mode: 'customer' }))
    expect(res.status).toBe(503)
    expect(await getSecurityMode(bare)).toBe('managed')
  })

  it('says so before anyone tries: the setting reads as not available on such a database', async () => {
    Object.assign(session, { projectId: bare, userId: ownerId })
    const read = await GET_MODE(request(bare, 'GET'))
    expect(await read.json()).toEqual({ mode: 'managed', databaseAgrees: null, available: false })
  })
})

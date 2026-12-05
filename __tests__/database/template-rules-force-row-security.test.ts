/**
 * EVERY TEMPLATE'S RULE HOLDS FOR THE TABLE'S OWNER TOO
 * =====================================================
 * Backenly's own code reads a project's tables as the app role, which owns
 * them, with the end user's identity in the session: realtime's per-change
 * check, the v1 table routes, functions' ctx.db. PostgreSQL exempts a table's
 * owner, and every member of the owning role, from row-level security that is
 * not forced. admin_only was fixed first (admin-only-is-forced.test.ts);
 * admin_read_all, role_based, moderator_access and org_members still only
 * enabled it, so on a table whose row-level security they turned on (one
 * adopted with it off, or an older one) every end user read every row through
 * those paths.
 *
 * Pinned with the real installer (applyPermissionPolicy) and the real backfill
 * (forceTemplateTables, forceTemplateTablesEverywhere), reading as a
 * NOSUPERUSER NOBYPASSRLS role that is a member of the owning role: the
 * production premise.
 *
 *  1. Each of the four templates, installed on a table without row-level
 *     security, forces it.
 *  2. A table given one of the five rules before its template forced it is
 *     found and forced, as one governed change; an end user who read every row
 *     as the owner before reads only their own after. Backenly's own tables
 *     and tables with rules of their own are left alone.
 *  3. A table whose rule reads its own table (org_members on
 *     organization_members before its recursion guard) is left as it is and
 *     reported: forced, its rule would recurse (42P17) for the owner too. A
 *     table another session holds is left for the next pass, never waited on.
 *  4. A project whose migrations manage its security is left as it is.
 *  5. The scheduler's pass does the same for every project it can reach.
 */

import { randomUUID } from 'crypto'

const mockPremise = { role: '' }
jest.mock('@/lib/services/workspace-rls', () => {
  const actual = jest.requireActual('@/lib/services/workspace-rls')
  return {
    ...actual,
    executeWithUserContext: async (projectId: string, userId: string, isServiceRole: boolean, sql: string, values: unknown[] = [], userRole = 'user') => {
      if (!mockPremise.role) return actual.executeWithUserContext(projectId, userId, isServiceRole, sql, values, userRole)
      const { prisma: db } = jest.requireActual('@/lib/db/prisma')
      const { rlsSessionSql, rlsSessionParams } = jest.requireActual('@/lib/services/rls-session')
      return db.$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${mockPremise.role}`)
        await tx.$executeRawUnsafe(rlsSessionSql(), ...rlsSessionParams({ userId, isServiceRole, userRole }))
        return tx.$queryRawUnsafe(sql, ...values)
      })
    },
  }
})

import '@/tests/helpers/real-web-standard'
import { prisma } from '@/lib/db/prisma'
import {
  applyPermissionPolicy,
  executeWithUserContext,
  forceTemplateTables,
  forceTemplateTablesEverywhere,
  unforcedTemplateTables,
} from '@/lib/services/workspace-rls'
import { claimExpr, jwtClaimFunctionSql, serviceRoleClause } from '@/lib/postgrest/rls-translation'
import { ledgerEnabled } from '@/lib/changes/ledger'

let ownerId = ''
let managed = ''
let customer = ''
let other = ''
const alice = randomUUID()
const bob = randomUUID()
const schemaOf = (projectId: string) => `workspace_${projectId}`

async function forced(projectId: string, table: string): Promise<boolean> {
  const [row] = await prisma.$queryRawUnsafe<Array<{ forced: boolean }>>(
    `SELECT relforcerowsecurity AS forced FROM pg_class WHERE oid = to_regclass($1)`,
    `"${schemaOf(projectId)}"."${table}"`,
  )
  return row?.forced === true
}

/** A table given admin_read_all's rules as they were installed before the template forced row-level security. */
async function oldAdminReadAll(projectId: string, table: string): Promise<void> {
  const s = `"${schemaOf(projectId)}"`
  await prisma.$executeRawUnsafe(`CREATE TABLE ${s}."${table}" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text NOT NULL, body text)`)
  await prisma.$executeRawUnsafe(`ALTER TABLE ${s}."${table}" ENABLE ROW LEVEL SECURITY`)
  await prisma.$executeRawUnsafe(
    `CREATE POLICY backenly_admin_read_all_select ON ${s}."${table}" FOR SELECT USING (
       ${claimExpr(schemaOf(projectId), 'user_role')} = 'admin' OR ${serviceRoleClause(schemaOf(projectId))}
       OR user_id::text = ${claimExpr(schemaOf(projectId), 'sub')})`,
  )
  await prisma.$executeRawUnsafe(`INSERT INTO ${s}."${table}" (user_id, body) VALUES ($1, 'a secret of alice'), ($2, 'a note of bob')`, alice, bob)
}

async function makeProject(securityMode: 'managed' | 'customer'): Promise<string> {
  const id = (
    await prisma.project.create({ data: { name: `force-${randomUUID().slice(0, 8)}`, userId: ownerId, securityMode }, select: { id: true } })
  ).id
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schemaOf(id)}"`)
  await prisma.$executeRawUnsafe(jwtClaimFunctionSql(schemaOf(id)))
  return id
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  ownerId = (await prisma.user.create({ data: { email: `force-${randomUUID()}@test.invalid`, name: 'Force' }, select: { id: true } })).id
  managed = await makeProject('managed')
  customer = await makeProject('customer')
  other = await makeProject('managed')
  const s = `"${schemaOf(managed)}"`

  // 1. Tables for the installers, row-level security off, as an adopted table has it.
  for (const t of ['reports', 'tickets', 'posts']) {
    await prisma.$executeRawUnsafe(`CREATE TABLE ${s}."${t}" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text NOT NULL, role text, body text)`)
  }
  await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.organization_members (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text NOT NULL, organization_id text NOT NULL, role text NOT NULL DEFAULT 'member')`)
  await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.invoices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id text NOT NULL, amount int)`)

  // 2. Old installs: two the backfill must force, and three it must leave alone.
  await oldAdminReadAll(managed, 'notes')
  await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text, body text)`)
  await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.audit ENABLE ROW LEVEL SECURITY`)
  await prisma.$executeRawUnsafe(`CREATE POLICY backenly_role_based_select ON ${s}.audit FOR SELECT USING (${serviceRoleClause(schemaOf(managed))})`)
  // Backenly's own end-users table keeps the rules Backenly gives it.
  await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.users (id uuid PRIMARY KEY, email text)`)
  await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.users ENABLE ROW LEVEL SECURITY`)
  await prisma.$executeRawUnsafe(`CREATE POLICY backenly_admin_read_all_select ON ${s}.users FOR SELECT USING (true)`)
  // A developer's own rule, which no template wrote.
  await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.journal (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text, body text)`)
  await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.journal ENABLE ROW LEVEL SECURITY`)
  await prisma.$executeRawUnsafe(`CREATE POLICY own_journal ON ${s}.journal FOR SELECT USING (user_id = ${claimExpr(schemaOf(managed), 'sub')})`)
  // A customer-managed project's table installed the old way.
  await oldAdminReadAll(customer, 'notes')

  const [who] = await prisma.$queryRawUnsafe<Array<{ rolsuper: boolean; user: string }>>(
    `SELECT rolsuper, current_user AS "user" FROM pg_roles WHERE rolname = current_user`,
  )
  if (who.rolsuper) {
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backenly_rls_premise') THEN
          CREATE ROLE backenly_rls_premise NOSUPERUSER NOBYPASSRLS;
        END IF;
      END $$`)
    await prisma.$executeRawUnsafe(`GRANT "${who.user}" TO backenly_rls_premise`)
    mockPremise.role = 'backenly_rls_premise'
  }
}, 120_000)

afterAll(async () => {
  for (const id of [managed, customer, other].filter(Boolean)) {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaOf(id)}" CASCADE`).catch(() => {})
    await prisma.permissionPolicy.deleteMany({ where: { projectId: id } }).catch(() => {})
    await prisma.table.deleteMany({ where: { projectId: id } }).catch(() => {})
  }
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('the templates that only enabled row-level security', () => {
  it.each([
    ['admin_read_all', 'reports'],
    ['role_based', 'tickets'],
    ['moderator_access', 'posts'],
    ['org_members', 'invoices'],
  ] as const)('%s forces it on a table that had none', async (template, table) => {
    expect(await forced(managed, table)).toBe(false)
    const result = await applyPermissionPolicy(managed, { tableName: table, template })
    expect(result.success ? 'installed' : JSON.stringify(result)).toBe('installed')
    expect(await forced(managed, table)).toBe(true)
  })

  it('org_members forces it on the membership table itself', async () => {
    const result = await applyPermissionPolicy(managed, { tableName: 'organization_members', template: 'org_members' })
    expect(result.success ? 'installed' : JSON.stringify(result)).toBe('installed')
    expect(await forced(managed, 'organization_members')).toBe(true)
  })
})

describe('tables given one of these rules before it forced row-level security', () => {
  const read = (projectId: string, userId: string) =>
    executeWithUserContext<{ body: string }>(projectId, userId, false, `SELECT body FROM "${schemaOf(projectId)}".notes ORDER BY body`, [], 'user')

  it('are found, and only they: not Backenly’s own tables, not a rule of the developer’s own', async () => {
    expect(await unforcedTemplateTables(managed, schemaOf(managed))).toEqual(['audit', 'notes'])
  })

  it('are forced as one governed change, after which an end user reads only their own rows as the owner', async () => {
    if (mockPremise.role) {
      // Unforced, the owner is not held to the rule: Bob reads Alice's row.
      expect((await read(managed, bob)).map((r) => r.body)).toEqual(['a note of bob', 'a secret of alice'])
    }
    expect(await forceTemplateTables(managed, { apply: true })).toEqual([
      { schema: schemaOf(managed), tables: ['audit', 'notes'], forced: true },
    ])
    expect(await forced(managed, 'notes')).toBe(true)
    expect(await forced(managed, 'audit')).toBe(true)
    expect(await forced(managed, 'users')).toBe(false)
    expect(await forced(managed, 'journal')).toBe(false)
    if (mockPremise.role) {
      expect((await read(managed, bob)).map((r) => r.body)).toEqual(['a note of bob'])
    }
    if (ledgerEnabled(managed)) {
      const change = await prisma.backendChange.findFirst({
        where: { projectId: managed, title: { contains: 'row-level security rules' } },
        select: { title: true },
      })
      expect(change?.title).toBe('Held audit, notes to their row-level security rules')
    }
    expect(await unforcedTemplateTables(managed, schemaOf(managed))).toEqual([])
  })

  it('are left as they are in a project whose migrations manage its security', async () => {
    expect(await forceTemplateTables(customer, { apply: true })).toEqual([])
    expect(await forced(customer, 'notes')).toBe(false)
  })
})

describe('a table forcing would break, or that is busy', () => {
  it('leaves a rule that reads its own table unforced and reports it, and forces the tables that read it', async () => {
    const o = `"${schemaOf(other)}"`
    // org_members on the membership table as installed before its recursion guard: the rule subqueries its own table.
    await prisma.$executeRawUnsafe(`CREATE TABLE ${o}.organization_members (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text NOT NULL, organization_id text NOT NULL, role text NOT NULL DEFAULT 'member')`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${o}.organization_members ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(
      `CREATE POLICY backenly_org_members_select ON ${o}.organization_members FOR SELECT USING (
         organization_id IN (SELECT m.organization_id FROM ${o}.organization_members m WHERE m.user_id = ${claimExpr(schemaOf(other), 'sub')})
         OR ${serviceRoleClause(schemaOf(other))})`,
    )
    // A member table whose org_members rule reads the membership table.
    await prisma.$executeRawUnsafe(`CREATE TABLE ${o}.invoices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id text NOT NULL, amount int)`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${o}.invoices ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(
      `CREATE POLICY backenly_org_members_select ON ${o}.invoices FOR SELECT USING (
         organization_id IN (SELECT organization_id FROM ${o}.organization_members WHERE user_id = ${claimExpr(schemaOf(other), 'sub')})
         OR ${serviceRoleClause(schemaOf(other))})`,
    )
    // Neither a table named for a claim its rule reads nor one with an upper-case name reads itself.
    await prisma.$executeRawUnsafe(`CREATE TABLE ${o}.role (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text)`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${o}.role ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`CREATE POLICY backenly_role_based_select ON ${o}.role FOR SELECT USING (${claimExpr(schemaOf(other), 'role')} = 'admin' OR user_id = ${claimExpr(schemaOf(other), 'sub')})`)
    await prisma.$executeRawUnsafe(`CREATE TABLE ${o}."Orders" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text)`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${o}."Orders" ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`CREATE POLICY backenly_admin_read_all_select ON ${o}."Orders" FOR SELECT USING (user_id = ${claimExpr(schemaOf(other), 'sub')})`)
    expect(await unforcedTemplateTables(other, schemaOf(other))).toEqual(['Orders', 'invoices', 'role'])
    expect(await forceTemplateTables(other, { apply: true })).toEqual([
      { schema: schemaOf(other), tables: ['Orders', 'invoices', 'role'], forced: true, readsItself: ['organization_members'] },
    ])
    expect(await forced(other, 'role')).toBe(true)
    expect(await forced(other, 'Orders')).toBe(true)
    expect(await forced(other, 'organization_members')).toBe(false)
    expect(await forced(other, 'invoices')).toBe(true)
    // The forced member table still answers its owner: its rule reads a membership table that is not forced.
    if (mockPremise.role) {
      await expect(
        executeWithUserContext(other, bob, false, `SELECT count(*)::int AS n FROM ${o}.invoices`, [], 'user'),
      ).resolves.toEqual([{ n: 0 }])
    }
  })

  it('leaves a table another session holds for the next pass, without waiting for it', async () => {
    const o = `"${schemaOf(other)}"`
    await prisma.$executeRawUnsafe(`CREATE TABLE ${o}.held (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text, body text)`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${o}.held ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`CREATE POLICY backenly_role_based_select ON ${o}.held FOR SELECT USING (${serviceRoleClause(schemaOf(other))})`)
    const started = Date.now()
    const whileHeld = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`LOCK TABLE ${o}.held IN ACCESS SHARE MODE`)
      return forceTemplateTables(other, { apply: true })
    }, { timeout: 30_000 })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(whileHeld).toEqual([{ schema: schemaOf(other), tables: [], forced: false, readsItself: ['organization_members'], busy: ['held'] }])
    expect(await forced(other, 'held')).toBe(false)
    // Released, the next pass forces it.
    expect(await forceTemplateTables(other, { apply: true })).toEqual([
      { schema: schemaOf(other), tables: ['held'], forced: true, readsItself: ['organization_members'] },
    ])
    expect(await forced(other, 'held')).toBe(true)
  })
})

describe("the scheduler's pass", () => {
  it('forces them in every project it can reach, and leaves a customer-managed project alone', async () => {
    const s = `"${schemaOf(managed)}"`
    await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.later (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text, body text)`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.later ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(`CREATE POLICY backenly_moderator_access_select ON ${s}.later FOR SELECT USING (${serviceRoleClause(schemaOf(managed))})`)
    const log = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const out = await forceTemplateTablesEverywhere()
      expect(out.tables).toBeGreaterThanOrEqual(1)
      // The other project's self-reading membership table is reported, never forced.
      expect(out.readsItself).toBeGreaterThanOrEqual(1)
    } finally {
      log.mockRestore()
      warn.mockRestore()
    }
    expect(await forced(managed, 'later')).toBe(true)
    expect(await forced(customer, 'notes')).toBe(false)
  }, 180_000)
})

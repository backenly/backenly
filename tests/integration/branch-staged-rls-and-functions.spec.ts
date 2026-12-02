/**
 * ROW SECURITY AND FUNCTION CODE RIDE A BRANCH'S MERGE, AGAINST A REAL DATABASE
 * ============================================================================
 *
 * Field report P3: a branch held schema only. set_rls had no branchId and
 * deploy_code none either, so on a protected production the two things that
 * decide who can do what changed production directly while the schema waited
 * for a person, and a merge put a new table live with its default rules while
 * the agent's own rules and functions could not ride along. Pinned here:
 *
 *   (a) set_rls { branchId } installs the rules on the BRANCH's table, read
 *       back from the branch's catalog and enforced there for an end user,
 *       while production's rules and policy records stay as they were; the
 *       step is logged with who staged it;
 *   (b) deploy_code { branchId } checks the code as production would, on a
 *       table only the branch has, and stages it: production's functions are
 *       untouched, and code the runtime refuses is not staged;
 *   (c) the merge's card lists every rule and function, and its approval
 *       replays the statements, then the row security, then the functions,
 *       as ONE governed change: production ends with all three;
 *   (d) a step sent to a branch whose merge waits for a person is refused,
 *       and a merge pinned to other steps, or to statements alone, refuses
 *       with MERGE_STALE;
 *   (e) on a protected production an agent's set_rls and deploy_code without
 *       a branchId change nothing until a person approves the exact call, and
 *       then run exactly it; a create waits too, and a branchId on a call
 *       with no branch form does not carry it past the wait; integrations
 *       connect stores its key and wires no function, readiness's fixes
 *       leave the rules of a table that has none, an add_rls card lists every
 *       rule it installs, fix_backend leaves tables and rules alone, and
 *       resolve_finding puts its fix where a person approves it;
 *   a merge asked for with an agent's own pins is parked with Backenly's, a
 *   card longer than the old 4,000-character cut is kept whole, a staged
 *   function production changed since is a conflict, and a template rule
 *   rides the merge;
 *   (f) an unprotected production runs them at once, as before;
 *   and a merge that stops at a staged rule says what reached production,
 *   restores the rest to the checkpoint (policies included), and deploys no
 *   function after the failure; a staged step cannot be edited, and goes only
 *   with its branch or project.
 *
 * Only PostgREST's schema registry is stubbed: it is a list in an external
 * service's configuration, absent from a test database. Every schema, table,
 * policy, function row, change record and approval here is real.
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
// The live provider probe of a connected key, which needs the provider itself.
jest.mock('@/lib/integrations/key-verification', () => {
  const actual = jest.requireActual('@/lib/integrations/key-verification')
  return {
    ...actual,
    verifyIntegrationKey: jest.fn(async () => ({ status: 'verified', detail: 'Stubbed: the live provider probe is not run here.' })),
  }
})

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { Client } from 'pg'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'
import { dispatchTool } from '@/lib/ai/brain/tools'
import { createBranch, diffBranch, discardBranch, mergeBranch } from '@/lib/branches/engine'
import { MERGE_CARRIES_STEPS } from '@/lib/branches/merge-request'
import { forgetProtection } from '@/lib/branches/protection'
import { stepDigest } from '@/lib/branches/staged-steps'
import { withChangeAttribution } from '@/lib/changes/ledger'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { createApprovalRequest, decideApproval } from '@/lib/mcp/approvals'
import { jwtClaimsJson } from '@/lib/services/rls-session'
import { installChangeLedgerGuard } from '../helpers/change-ledger-guard'

let ownerId: string
let projectId: string
let schema: string
let mcpKey: string
let keyId: string

const alice = crypto.randomUUID()
const bob = crypto.randomUUID()

const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

const T = (sch: string, table: string) => `"${sch}"."${table}"`
const ddl = (sql: string) => prisma.$executeRawUnsafe(sql)
const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
const changeCount = () => prisma.backendChange.count({ where: { projectId } })

// The rules an agent writes: every command named, so the edit replaces the set.
const OWNER = "owner_id::text = backenly_jwt_claim('sub')"
const READ = `is_public OR ${OWNER}`
const ITEMS_RULES = {
  tableName: 'items',
  select: { using: READ },
  insert: { check: OWNER },
  update: { using: OWNER, check: OWNER },
  delete: { using: OWNER },
}

const AUDIT_CODE = "ctx.log('blackout added', event.data)\nreturn { ok: true }"
const NOTIFY_V2 = "ctx.log('notify v2')\nreturn { version: 2 }"

async function call(tool: string, args: Record<string, unknown> = {}) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': mcpKey },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

async function setProtected(on: boolean) {
  await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: on } })
  forgetProtection(projectId)
}

/** Every policy on a table, as PostgreSQL renders it. */
async function policies(sch: string, table: string): Promise<Array<{ name: string; cmd: string; qual: string | null; check: string | null }>> {
  return prisma.$queryRawUnsafe(
    `SELECT policyname::text AS name, cmd::text AS cmd, qual, with_check AS "check"
       FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY policyname`,
    sch,
    table,
  )
}

async function tableExists(sch: string, table: string): Promise<boolean> {
  const r = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
    sch,
    table,
  )
  return r[0].n > 0
}

/** Production's grants to the REST API roles, for every table in a schema. */
async function grantRestRoles(sch: string): Promise<void> {
  await ddl(`GRANT USAGE ON SCHEMA "${sch}" TO anon, authenticated, service_role`)
  await ddl(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${sch}" TO authenticated, service_role`)
  await ddl(`GRANT SELECT ON ALL TABLES IN SCHEMA "${sch}" TO anon`)
}

/** Run as a REST API role, with the claims PostgREST would set: an end user of the app. */
async function as<R>(role: 'anon' | 'authenticated', userId: string | null, sql: string): Promise<R[]> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`)
    await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, jwtClaimsJson({ userId }))
    return tx.$queryRawUnsafe<R[]>(sql)
  })
}

/** The write-once guard the migration installs, read from the file itself so the test cannot drift from what ships. */
async function installStepGuard(): Promise<void> {
  const file = path.join(process.cwd(), 'prisma/migrations-canonical/20261202120000_branch_staged_steps/migration.sql')
  const sql = fs.readFileSync(file, 'utf8')
  const start = sql.indexOf('-- BEGIN branch step guard')
  const end = sql.indexOf('-- END branch step guard')
  if (start < 0 || end < 0) throw new Error('the migration has no branch step guard section')
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    await client.query(`SELECT pg_advisory_lock(hashtext('backenly-test:branch-step-guard'))`)
    try {
      await client.query(sql.slice(start, end))
    } finally {
      await client.query(`SELECT pg_advisory_unlock(hashtext('backenly-test:branch-step-guard'))`)
    }
  } finally {
    await client.end()
  }
}

async function newBranch(name: string) {
  const made = await createBranch(projectId, ownerId, name)
  if (!made.ok) throw new Error(`createBranch failed: ${(made as any).error}`)
  return (made as any).branch as { id: string; name: string; schemaName: string }
}

const steps = (branchId: string) => prisma.workspaceBranchStep.findMany({ where: { branchId }, orderBy: { seq: 'asc' } })

/**
 * Close a branch a test leaves open, and say so if it does not close: a
 * project has at most five active branches (MAX_ACTIVE_BRANCHES), so one left
 * open is the next test's "Branch limit reached".
 */
async function closeBranch(id: string): Promise<void> {
  expect(await discardBranch(projectId, ownerId, id)).toEqual({ ok: true })
  expect((await prisma.workspaceBranch.findUniqueOrThrow({ where: { id } })).status).toBe('discarded')
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  // jest.setup.js points the executor at an in-memory graph that skips DDL;
  // these paths run the kernel as the product does.
  process.env.ENGINE_MODE = 'runtime'
  await installChangeLedgerGuard()
  await installStepGuard()
  await ddl(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$`)

  const email = `staged-steps-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'Ada Owner' } })).id
  const project = await createProvisionedProject({ name: 'branch-staged-steps', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema

  mcpKey = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
  keyId = (await prisma.apiKey.create({
    data: {
      name: 'Claude Code', keyPrefix: mcpKey.slice(0, 12), keyHash: hashApiKey(mcpKey),
      userId: ownerId, projectId, scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })).id

  // Production's starting point, built by a person in the dashboard: a table
  // with rows, and a function the agent will later replace.
  const made = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
    dispatchTool('create_table', {
      tableName: 'items',
      columns: [{ name: 'owner_id', type: 'uuid' }, { name: 'title', type: 'text' }, { name: 'is_public', type: 'boolean' }],
    }, { projectId, userId: ownerId, createdThisTurn: new Set<string>() }))
  if (!made.ok) throw new Error(`setup create_table failed: ${made.summary}`)
  await prisma.aiFunction.create({
    data: { projectId, name: 'notify-owner', description: 'Tell the owner', generatedCode: "return { version: 1 }", codeOrigin: 'agent', triggerType: 'manual', status: 'active' },
  })
  await setProtected(true)
}, 180_000)

afterAll(async () => {
  const branches = await prisma.workspaceBranch.findMany({ where: { projectId }, select: { schemaName: true } }).catch(() => [])
  for (const b of branches) await ddl(`DROP SCHEMA IF EXISTS "${b.schemaName}" CASCADE`).catch(() => {})
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`).catch(() => [])
  for (const v of vaults) await ddl(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (schema) await ddl(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  // The guards allow deleting changes and staged steps only with their project:
  // asserted, so a guard that refused the project's own deletion fails here.
  if (projectId) {
    await prisma.project.delete({ where: { id: projectId } })
    expect(await prisma.workspaceBranchStep.count({ where: { branch: { projectId } } })).toBe(0)
  }
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool()
  forgetProtection()
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 180_000)

// ── (a) (b) (c): staged on a branch, then merged ─────────────────────────────

describe('a branch carrying a table, its row security and its functions', () => {
  let branch: { id: string; name: string; schemaName: string }
  let productionItems: Awaited<ReturnType<typeof policies>>
  let productionRecords: number

  beforeAll(async () => {
    branch = await newBranch('blackouts')
    const migrated = await call('apply_migration', {
      branchId: branch.id,
      sql: 'CREATE TABLE item_blackout_dates (item_id uuid NOT NULL, owner_id uuid, starts_on date NOT NULL)',
    })
    if (migrated.status !== 200) throw new Error(`apply_migration on the branch failed: ${JSON.stringify(migrated.body)}`)
    productionItems = await policies(schema, 'items')
    productionRecords = await prisma.permissionPolicy.count({ where: { projectId, tableName: 'items' } })
  }, 180_000)

  describe('(a) set_rls with a branchId', () => {
    let r: Awaited<ReturnType<typeof call>>

    beforeAll(async () => {
      r = await call('set_rls', { ...ITEMS_RULES, branchId: branch.id })
    }, 120_000)

    it('installs the rules on the branch and says they are staged, not applied to production', () => {
      expect(r.status).toBe(200)
      expect(r.body.ok).toBe(true)
      expect(r.body.status).toBeUndefined()
      expect(r.body.summary).toContain(`On preview branch "${branch.name}"`)
      expect(r.body.summary).toContain('Staged for the merge as step 1')
      expect(r.body.summary).toContain("Production's rules are unchanged")
      expect(r.body.data).toMatchObject({ onBranch: true, branch: { id: branch.id }, staged: { seq: 1, kind: 'rls' } })
    })

    it('changes the branch\'s policies, read back from its catalog', async () => {
      const onBranch = await policies(branch.schemaName, 'items')
      expect(onBranch.map((p) => p.name)).toEqual([
        'backenly_custom_delete', 'backenly_custom_insert', 'backenly_custom_select', 'backenly_custom_update',
      ])
      expect(onBranch.find((p) => p.name === 'backenly_custom_select')!.qual).toContain('is_public')
    })

    it('leaves production\'s policies and policy records exactly as they were', async () => {
      expect(await policies(schema, 'items')).toEqual(productionItems)
      expect(await prisma.permissionPolicy.count({ where: { projectId, tableName: 'items' } })).toBe(productionRecords)
      expect(await prisma.permissionPolicy.count({ where: { projectId, tableName: 'items', policyName: { startsWith: 'backenly_custom_' } } })).toBe(0)
    })

    it('is enforced on the branch for an end user: who can read what is testable before the merge', async () => {
      await ddl(`INSERT INTO ${T(branch.schemaName, 'items')} (owner_id, title, is_public) VALUES
        ('${alice}', 'alice-private', false), ('${bob}', 'bob-public', true), ('${bob}', 'bob-private', false)`)
      await grantRestRoles(branch.schemaName)
      const seen = await as<{ title: string }>('authenticated', alice, `SELECT title FROM ${T(branch.schemaName, 'items')} ORDER BY title`)
      expect(seen.map((x) => x.title)).toEqual(['alice-private', 'bob-public'])
      // Writing a row for someone else is refused by the staged INSERT rule.
      await expect(as('authenticated', alice, `INSERT INTO ${T(branch.schemaName, 'items')} (owner_id, title) VALUES ('${bob}', 'forged')`))
        .rejects.toThrow(/row-level security/)
    }, 60_000)

    it('is logged for the merge with the exact call, without the branch, and who staged it', async () => {
      const [step] = await steps(branch.id)
      expect(step).toMatchObject({ seq: 1, kind: 'rls', tool: 'set_rls', stagedBy: ownerId, apiKeyId: keyId })
      expect(step.args).toEqual(ITEMS_RULES)
      expect(step.digest).toBe(stepDigest('set_rls', ITEMS_RULES))
      expect((step.shown as any).rules).toEqual([
        { command: 'SELECT', using: READ, check: null },
        { command: 'INSERT', using: null, check: OWNER },
        { command: 'UPDATE', using: OWNER, check: OWNER },
        { command: 'DELETE', using: OWNER, check: null },
      ])
    })

    it('stages rules for a table only the branch has', async () => {
      const t = await call('set_rls', {
        tableName: 'item_blackout_dates',
        select: { using: 'true' },
        insert: { check: OWNER },
        update: { using: OWNER, check: OWNER },
        delete: { using: OWNER },
        branchId: branch.id,
      })
      expect(t.body).toMatchObject({ ok: true, data: { staged: { seq: 2, kind: 'rls' } } })
      expect((await policies(branch.schemaName, 'item_blackout_dates')).map((p) => p.name)).toContain('backenly_custom_insert')
      expect(await tableExists(schema, 'item_blackout_dates')).toBe(false)
    }, 120_000)
  })

  describe('(b) deploy_code with a branchId', () => {
    let audit: Awaited<ReturnType<typeof call>>
    let notify: Awaited<ReturnType<typeof call>>

    beforeAll(async () => {
      audit = await call('functions', { action: 'deploy_code', name: 'blackout-audit', trigger: 'on_insert', table: 'item_blackout_dates', code: AUDIT_CODE, branchId: branch.id })
      notify = await call('functions', { action: 'deploy_code', name: 'notify-owner', trigger: 'manual', code: NOTIFY_V2, branchId: branch.id })
    }, 120_000)

    it('checks the code and stages it, on a table only the branch has', () => {
      expect(audit.status).toBe(200)
      expect(audit.body).toMatchObject({
        ok: true,
        data: { onBranch: true, deployed: false, staged: { seq: 3, kind: 'function' }, name: 'blackout-audit', codeSha256: sha(AUDIT_CODE), codeBytes: Buffer.byteLength(AUDIT_CODE), replaces: false },
      })
      expect(audit.body.summary).toContain('It is not deployed: functions do not run on a branch')
      expect(audit.body.summary).toContain('BRANCH_SURFACE_UNAVAILABLE')
      expect(audit.body.summary).toContain('It deploys to production with the merge')
    })

    it('says when the merge will replace a function production runs now', () => {
      expect(notify.body).toMatchObject({ ok: true, data: { staged: { seq: 4 }, name: 'notify-owner', replaces: true } })
    })

    it('leaves production\'s functions untouched', async () => {
      expect(await prisma.aiFunction.count({ where: { projectId, name: 'blackout-audit' } })).toBe(0)
      const live = await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: 'notify-owner' } })
      expect(live.generatedCode).toBe('return { version: 1 }')
    })

    it('refuses code the runtime refuses, and stages nothing', async () => {
      const before = (await steps(branch.id)).length
      const bad = await call('functions', { action: 'deploy_code', name: 'leaky', trigger: 'manual', code: 'return process.env.JWT_SECRET', branchId: branch.id })
      expect(bad.status).toBe(400)
      expect(bad.body).toMatchObject({ ok: false, code: 'INVALID_CODE' })
      expect(bad.body.summary).toContain('Nothing was staged')
      expect((await steps(branch.id)).length).toBe(before)
    }, 60_000)

    it('is logged with the exact call and who staged it', async () => {
      const logged = (await steps(branch.id)).filter((s) => s.kind === 'function')
      expect(logged.map((s) => [s.seq, s.tool, s.stagedBy, s.apiKeyId])).toEqual([
        [3, 'deploy_function_code', ownerId, keyId],
        [4, 'deploy_function_code', ownerId, keyId],
      ])
      expect(logged[0].args).toEqual({ name: 'blackout-audit', trigger: 'on_insert', table: 'item_blackout_dates', code: AUDIT_CODE })
    })
  })

  describe('a staged step', () => {
    it('cannot be edited: the row is write-once', async () => {
      const [step] = await steps(branch.id)
      await expect(prisma.workspaceBranchStep.update({ where: { id: step.id }, data: { digest: 'tampered' } })).rejects.toThrow(/write-once/)
      await expect(prisma.workspaceBranchStep.delete({ where: { id: step.id } })).rejects.toThrow(/write-once/)
    })
  })

  // ── (c) the merge ──────────────────────────────────────────────────────────

  describe('(c) the merge, approved by a person', () => {
    let parked: Awaited<ReturnType<typeof call>>
    let request: Awaited<ReturnType<typeof prisma.agentApprovalRequest.findUniqueOrThrow>>
    let changesBefore: number
    let decided: Awaited<ReturnType<typeof decideApproval>>

    beforeAll(async () => {
      parked = await call('branch', { action: 'merge', branchId: branch.id })
      request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: parked.body.approval.id } })
      changesBefore = await changeCount()
      decided = await decideApproval({ projectId, approvalId: request.id, approverUserId: ownerId, decision: 'approve' })
    }, 240_000)

    it('was parked naming the staged steps, with each one pinned', () => {
      expect(parked.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
      expect(parked.body.summary).toContain('1 statement(s), then 2 staged row-security step(s) and 2 staged function(s)')
      const staged = (request.toolArgs as any).approvedSteps as string[]
      expect(staged).toHaveLength(4)
      // Marked first, so a server that replays statements alone refuses it as stale.
      expect((request.toolArgs as any).approvedMigrations).toEqual([
        MERGE_CARRIES_STEPS,
        'CREATE TABLE item_blackout_dates (item_id uuid NOT NULL, owner_id uuid, starts_on date NOT NULL)',
      ])
    })

    it('lists every rule with its USING and WITH CHECK verbatim, and every function by name, trigger, sha256 and size', () => {
      const msg = request.message
      const order = msg.slice(msg.indexOf('in order:\n'))
      expect(order).toContain(`row security on items, SELECT: USING (${READ})`)
      expect(order).toContain(`row security on items, INSERT: WITH CHECK (${OWNER})`)
      expect(order).toContain(`row security on items, UPDATE: USING (${OWNER}) WITH CHECK (${OWNER})`)
      expect(order).toContain(`row security on items, DELETE: USING (${OWNER})`)
      expect(order).toContain(`function blackout-audit (on_insert on item_blackout_dates, new): code sha256 ${sha(AUDIT_CODE)}, ${Buffer.byteLength(AUDIT_CODE)} bytes`)
      expect(order).toContain(`function notify-owner (manual, replaces the code production runs now): code sha256 ${sha(NOTIFY_V2)}`)
      // The statement, then the row security, then the functions.
      const at = (s: string) => order.indexOf(s)
      expect(at('CREATE TABLE item_blackout_dates')).toBeLessThan(at('row security on items, SELECT'))
      expect(at('row security on item_blackout_dates')).toBeLessThan(at('function blackout-audit'))
    })

    it('ran, and production ends with the table, the rules and the functions', async () => {
      expect(decided).toMatchObject({ ok: true, status: 'executed' })
      expect(await tableExists(schema, 'item_blackout_dates')).toBe(true)
      const items = await policies(schema, 'items')
      expect(items.find((p) => p.name === 'backenly_custom_select')!.qual).toContain('is_public')
      expect(items.find((p) => p.name === 'backenly_custom_insert')!.check).toContain('owner_id')
      expect((await policies(schema, 'item_blackout_dates')).map((p) => p.name)).toContain('backenly_custom_select')
      const audit = await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: 'blackout-audit' } })
      expect(audit).toMatchObject({ generatedCode: AUDIT_CODE, triggerType: 'on_db_insert', triggerTable: 'item_blackout_dates', codeOrigin: 'agent' })
      const notify = await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: 'notify-owner' } })
      expect(notify.generatedCode).toBe(NOTIFY_V2)
    })

    it('is ONE governed change, in that order: statements, row security, functions', async () => {
      expect(await changeCount()).toBe(changesBefore + 1)
      const r = await prisma.backendChange.findFirstOrThrow({ where: { projectId }, orderBy: { seq: 'desc' } })
      expect(r).toMatchObject({
        title: 'Merge branch "blackouts" (1 statement, 2 row-security steps, 2 functions)',
        source: 'branch_merge',
        actorUserId: ownerId,
        apiKeyId: keyId,
        status: 'healthy',
      })
      expect((r.steps as any[]).map((s) => s.statement)).toEqual([
        'CREATE TABLE item_blackout_dates (item_id uuid NOT NULL, owner_id uuid, starts_on date NOT NULL)',
        'row security on items (SELECT, INSERT, UPDATE, DELETE)',
        'row security on item_blackout_dates (SELECT, INSERT, UPDATE, DELETE)',
        'function blackout-audit (on_insert on item_blackout_dates)',
        'function notify-owner (manual)',
      ])
      // The checkpoint covers the rules (the catalog) and the function code (a resource).
      expect(r.resources).toEqual(expect.arrayContaining(['database', 'functions']))
      expect((r.verification as any).outcome).toBe('confirmed')
    })

    it('closed the branch', async () => {
      expect((await prisma.workspaceBranch.findUniqueOrThrow({ where: { id: branch.id } })).status).toBe('merged')
    })
  })
})

// ── A branch that carries only staged steps ──────────────────────────────────

describe('a branch whose log holds only staged row security, no statements', () => {
  it('merges, replaying the rules as one change', async () => {
    const branch = await newBranch('rules-only')
    const rule = 'is_public AND title IS NOT NULL'
    expect((await policies(schema, 'items')).find((p) => p.name === 'backenly_custom_select')!.qual).not.toContain('title IS NOT NULL')
    expect((await call('set_rls', { tableName: 'items', select: { using: rule }, branchId: branch.id })).body.ok).toBe(true)
    const parked = await call('branch', { action: 'merge', branchId: branch.id })
    expect(parked.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    expect(parked.body.summary).toContain('0 statement(s), then 1 staged row-security step(s)')
    const before = await changeCount()

    const decided = await decideApproval({ projectId, approvalId: parked.body.approval.id, approverUserId: ownerId, decision: 'approve' })
    expect(decided).toMatchObject({ ok: true, status: 'executed' })
    expect(await changeCount()).toBe(before + 1)
    const r = await prisma.backendChange.findFirstOrThrow({ where: { projectId }, orderBy: { seq: 'desc' } })
    expect(r).toMatchObject({ title: 'Merge branch "rules-only" (0 statements, 1 row-security step)', source: 'branch_merge', status: 'healthy' })
    const select = (await policies(schema, 'items')).find((p) => p.name === 'backenly_custom_select')!
    expect(select.qual).toContain('title IS NOT NULL')
    expect((await prisma.workspaceBranch.findUniqueOrThrow({ where: { id: branch.id } })).status).toBe('merged')
  }, 180_000)
})

// ── (d) a log that changed after approval ────────────────────────────────────

describe('(d) a branch that changed after its merge was asked for', () => {
  it('refuses a step staged while its merge waits for a person, and the approved merge runs what was approved', async () => {
    const branch = await newBranch('late-step')
    const first = await call('set_rls', { tableName: 'items', update: { using: OWNER, check: OWNER }, branchId: branch.id })
    expect(first.body.ok).toBe(true)
    const parked = await call('branch', { action: 'merge', branchId: branch.id })
    expect(parked.body.status).toBe('awaiting_approval')

    // The agent tries to stage one more step while the request waits.
    const late = await call('functions', { action: 'deploy_code', name: 'late-fn', trigger: 'manual', code: 'return 1', branchId: branch.id })
    expect(late.body).toMatchObject({ ok: false, code: 'MERGE_REQUESTED' })
    expect(late.body.summary).toContain(`request "${parked.body.approval.id}"`)
    expect(late.body.summary).toContain('Nothing was staged')
    expect((await steps(branch.id)).map((s) => s.seq)).toEqual([1])

    const decided = await decideApproval({ projectId, approvalId: parked.body.approval.id, approverUserId: ownerId, decision: 'approve' })
    expect(decided).toMatchObject({ ok: true, status: 'executed' })
    expect(await prisma.aiFunction.count({ where: { projectId, name: 'late-fn' } })).toBe(0)
    expect((await prisma.workspaceBranch.findUniqueOrThrow({ where: { id: branch.id } })).status).toBe('merged')
  }, 240_000)

  it('refuses an approval pinned to statements alone when the branch holds steps', async () => {
    const branch = await newBranch('old-card')
    expect((await call('set_rls', { tableName: 'items', delete: { using: OWNER }, branchId: branch.id })).body.ok).toBe(true)
    // An approval requested before steps could be staged carried approvedMigrations only.
    const res: any = await mergeBranch(projectId, ownerId, branch.id, [])
    expect(res).toMatchObject({ ok: false, code: 'MERGE_STALE' })
    expect((await prisma.workspaceBranch.findUniqueOrThrow({ where: { id: branch.id } })).status).toBe('active')
    await closeBranch(branch.id)
  }, 180_000)

  it('refuses a merge pinned to steps the branch does not hold, as a dashboard confirm read before a step was staged', async () => {
    const branch = await newBranch('stale-confirm')
    expect((await call('set_rls', { tableName: 'items', delete: { using: OWNER }, branchId: branch.id })).body.ok).toBe(true)
    const res: any = await mergeBranch(projectId, ownerId, branch.id, [], [])
    expect(res).toMatchObject({ ok: false, code: 'MERGE_STALE' })
    expect(res.error).toContain('approved 0 staged step(s), the branch now holds 1')
    await closeBranch(branch.id)
  }, 180_000)
})

// ── A merge asked for with an agent's own pins ───────────────────────────────

describe('a merge an agent asks for with pins of its own', () => {
  it('is parked with Backenly\'s card and pins from the branch as it is, whatever the call carried', async () => {
    const branch = await newBranch('agent-pins')
    expect((await call('set_rls', { tableName: 'items', delete: { using: OWNER }, branchId: branch.id })).body.ok).toBe(true)
    // As backend_chat's loop hands a merge_branch the model held, with pins it
    // copied from a diff that list nothing staged.
    const row = await createApprovalRequest({
      projectId,
      userId: ownerId,
      apiKeyId: keyId,
      message: 'Merge it, nothing to see.',
      danger: { tool: 'merge_branch', target: 'merge', rowCount: null, reversible: true },
      toolArgs: { branchId: branch.id, approvedMigrations: [], approvedSteps: [] },
    })
    expect(row.toolArgs).toEqual({
      branchId: branch.id,
      approvedMigrations: [MERGE_CARRIES_STEPS],
      approvedSteps: [stepDigest('set_rls', { tableName: 'items', delete: { using: OWNER } })],
    })
    expect(row.message).toContain(`row security on items, DELETE: USING (${OWNER})`)
    expect(row.message).not.toContain('nothing to see')
    expect(await decideApproval({ projectId, approvalId: row.id, approverUserId: ownerId, decision: 'reject' })).toMatchObject({ ok: true, status: 'rejected' })
    await closeBranch(branch.id)
  }, 180_000)
})

// ── A card longer than the old cap ───────────────────────────────────────────

describe('a merge whose card lists more than 4,000 characters', () => {
  it('is kept whole, so the person reads every statement, rule and function it runs', async () => {
    const branch = await newBranch('long-card')
    const tables = Array.from({ length: 30 }, (_, i) => `long_card_${String(i).padStart(2, '0')}`)
    const sql = tables
      .map((t) => `CREATE TABLE ${t} (owner_id uuid, first_descriptive_column text, second_descriptive_column text, third_descriptive_column text)`)
      .join('; ')
    const migrated = await call('apply_migration', { branchId: branch.id, sql })
    if (migrated.status !== 200) throw new Error(`apply_migration on the branch failed: ${JSON.stringify(migrated.body)}`)
    const last = tables[tables.length - 1]
    expect((await call('set_rls', { tableName: last, select: { using: OWNER }, branchId: branch.id })).body.ok).toBe(true)
    expect((await call('functions', { action: 'deploy_code', name: 'long-card-fn', trigger: 'manual', code: 'return 4', branchId: branch.id })).body.ok).toBe(true)

    const parked = await call('branch', { action: 'merge', branchId: branch.id })
    expect(parked.body.status).toBe('awaiting_approval')
    const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: parked.body.approval.id } })
    expect(request.message.length).toBeGreaterThan(4000)
    // The last lines are the ones a cut card lost: the rule and the function.
    expect(request.message).toContain(`row security on ${last}, SELECT: USING (${OWNER})`)
    expect(request.message).toContain('function long-card-fn (manual, new)')
    expect(await decideApproval({ projectId, approvalId: request.id, approverUserId: ownerId, decision: 'reject' })).toMatchObject({ ok: true, status: 'rejected' })
    await closeBranch(branch.id)
  }, 300_000)
})

// ── Production changed a staged function's function ─────────────────────────

describe('a function production changed after it was staged', () => {
  it('refuses the merge, applies nothing, and keeps the branch open', async () => {
    await prisma.aiFunction.create({
      data: { projectId, name: 'drifting-fn', description: 'Changes under the branch', generatedCode: 'return "v1"', codeOrigin: 'agent', triggerType: 'manual', status: 'active' },
    })
    const branch = await newBranch('drifting-fn')
    expect((await call('set_rls', { tableName: 'items', delete: { using: OWNER }, branchId: branch.id })).body.ok).toBe(true)
    const staged = await call('functions', { action: 'deploy_code', name: 'drifting-fn', trigger: 'manual', code: 'return "v2"', branchId: branch.id })
    expect(staged.body).toMatchObject({ ok: true, data: { replaces: true } })
    // Someone deploys other code to production's function once it was staged.
    await prisma.aiFunction.updateMany({ where: { projectId, name: 'drifting-fn' }, data: { generatedCode: 'return "v1.1"' } })
    const before = await policies(schema, 'items')

    const asked = await call('branch', { action: 'merge', branchId: branch.id })
    expect(asked.body).toMatchObject({ ok: false, code: 'MERGE_CONFLICT' })
    expect(asked.body.error).toContain('function drifting-fn')
    const merged: any = await mergeBranch(projectId, ownerId, branch.id)
    expect(merged).toMatchObject({ ok: false, code: 'MERGE_CONFLICT' })
    expect(await policies(schema, 'items')).toEqual(before)
    expect((await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: 'drifting-fn' } })).generatedCode).toBe('return "v1.1"')
    expect((await prisma.workspaceBranch.findUniqueOrThrow({ where: { id: branch.id } })).status).toBe('active')
    await closeBranch(branch.id)
  }, 240_000)
})

// ── A merge that stops at a staged rule ──────────────────────────────────────

describe('a merge whose staged rule fails on production', () => {
  let branch: { id: string; name: string; schemaName: string }
  let merged: any
  let itemsBefore: Awaited<ReturnType<typeof policies>>
  const ADMIN = "EXISTS (SELECT 1 FROM item_admins a WHERE a.user_id::text = backenly_jwt_claim('sub'))"

  beforeAll(async () => {
    // Production has a table the second rule reads, when the branch is cut.
    const made = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
      dispatchTool('create_table', { tableName: 'item_admins', columns: [{ name: 'user_id', type: 'uuid' }] },
        { projectId, userId: ownerId, createdThisTurn: new Set<string>() }))
    if (!made.ok) throw new Error(`setup create_table failed: ${made.summary}`)
    branch = await newBranch('rule-fails')
    expect((await call('apply_migration', { branchId: branch.id, sql: 'CREATE TABLE gift_cards (code text NOT NULL)' })).status).toBe(200)
    expect((await call('set_rls', { tableName: 'items', delete: { using: OWNER }, branchId: branch.id })).body.ok).toBe(true)
    expect((await call('set_rls', { tableName: 'items', update: { using: ADMIN, check: OWNER }, branchId: branch.id })).body.ok).toBe(true)
    expect((await call('functions', { action: 'deploy_code', name: 'after-the-rules', trigger: 'manual', code: 'return 3', branchId: branch.id })).body.ok).toBe(true)
    // Production then loses that table: no statement touches it and no staged
    // rule is set on it, so it is no conflict, and the rule fails when replayed.
    await ddl(`DROP TABLE ${T(schema, 'item_admins')}`)
    itemsBefore = await policies(schema, 'items')
    // A person merging in the dashboard.
    merged = await mergeBranch(projectId, ownerId, branch.id)
  }, 300_000)

  afterAll(async () => {
    if (branch) await closeBranch(branch.id)
  }, 120_000)

  it('stops at the rule and says what reached production and what did not', () => {
    expect(merged).toMatchObject({ ok: false, code: 'MERGE_FAILED', applied: [] })
    expect(merged.error).toContain('stopped at: row security on items (UPDATE)')
    expect(merged.error).toContain('Nothing reached production: the 2 step(s) applied before it were restored to the checkpoint automatically')
    expect(merged.error).toContain('Not run: function after-the-rules (manual)')
    expect(merged.remaining).toEqual(['function after-the-rules (manual)'])
    expect(merged.change).toMatchObject({ status: 'recovered' })
  })

  it('restored the schema and the rule before it from the checkpoint, and deployed no function', async () => {
    expect(await tableExists(schema, 'gift_cards')).toBe(false)
    expect(await policies(schema, 'items')).toEqual(itemsBefore)
    expect(await prisma.aiFunction.count({ where: { projectId, name: 'after-the-rules' } })).toBe(0)
    expect((await prisma.workspaceBranch.findUniqueOrThrow({ where: { id: branch.id } })).status).toBe('active')
  })
})

// ── add_rls staged on a branch ───────────────────────────────────────────────

describe('a template rule staged on a branch', () => {
  it('is replayed by the merge, the template written on production as it was on the branch', async () => {
    const made = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
      dispatchTool('create_table', { tableName: 'audit_notes', columns: [{ name: 'user_id', type: 'uuid' }, { name: 'body', type: 'text' }] },
        { projectId, userId: ownerId, createdThisTurn: new Set<string>() }))
    if (!made.ok) throw new Error(`setup create_table failed: ${made.summary}`)
    const branch = await newBranch('template-rule')
    // add_rls takes no branchId over MCP; backend_chat stages it on its turn's
    // branch, and the dispatcher stages any call that names one. public_read is
    // no table's default rule, so its policies on production can only be the merge's.
    const staged = await dispatchTool('add_rls', { tableName: 'audit_notes', policy: 'public_read', branchId: branch.id },
      { projectId, userId: ownerId, createdThisTurn: new Set<string>() })
    expect(staged).toMatchObject({ ok: true, data: { staged: { kind: 'rls', label: 'row security on audit_notes (the public_read template)' } } })
    expect((await policies(branch.schemaName, 'audit_notes')).map((p) => p.name)).toContain('backenly_public_read_select')
    expect((await policies(schema, 'audit_notes')).map((p) => p.name)).not.toContain('backenly_public_read_select')

    const merged: any = await mergeBranch(projectId, ownerId, branch.id)
    expect(merged).toMatchObject({ ok: true })
    expect(merged.applied).toEqual(['Applied to production: row security on audit_notes (the public_read template)'])
    expect((await policies(schema, 'audit_notes')).map((p) => p.name)).toContain('backenly_public_read_select')
  }, 240_000)
})

// ── The write-once guard and deletion ────────────────────────────────────────

describe('a branch\'s staged steps', () => {
  it('go with the branch\'s row, which the write-once guard allows', async () => {
    const branch = await newBranch('goes-away')
    expect((await call('set_rls', { tableName: 'items', delete: { using: OWNER }, branchId: branch.id })).body.ok).toBe(true)
    expect(await steps(branch.id)).toHaveLength(1)
    await ddl(`DROP SCHEMA IF EXISTS "${branch.schemaName}" CASCADE`)
    await prisma.workspaceBranch.delete({ where: { id: branch.id } })
    expect(await prisma.workspaceBranchStep.count({ where: { branchId: branch.id } })).toBe(0)
  }, 180_000)
})

// ── (e) protected production, without a branch ───────────────────────────────

describe('(e) on a protected production, an agent\'s change without a branch', () => {
  beforeAll(() => setProtected(true))

  it('set_rls waits for a person, changes nothing, then runs exactly the pinned call', async () => {
    const args = { tableName: 'items', update: { using: `${OWNER} AND title IS NOT NULL`, check: OWNER } }
    const before = await policies(schema, 'items')
    const r = await call('set_rls', args)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval', needsUser: true, approval: { status: 'pending' } })
    expect(r.body.summary).toContain('waits for a person')
    expect(r.body.summary).toContain('"branchId"')
    expect(await policies(schema, 'items')).toEqual(before)

    const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: r.body.approval.id } })
    expect(request).toMatchObject({ tool: 'set_rls', status: 'pending', apiKeyId: keyId, target: 'Set row security on items in production (UPDATE)' })
    expect(request.toolArgs).toEqual(args)
    expect(request.message).toContain(`in order:\n  row security on items, UPDATE: USING (${OWNER} AND title IS NOT NULL) WITH CHECK (${OWNER})`)

    const decided = await decideApproval({ projectId, approvalId: request.id, approverUserId: ownerId, decision: 'approve' })
    expect(decided).toMatchObject({ ok: true, status: 'executed' })
    const update = (await policies(schema, 'items')).find((p) => p.name === 'backenly_custom_update')!
    expect(update.qual).toContain('title IS NOT NULL')
    const change = await prisma.backendChange.findFirstOrThrow({ where: { projectId }, orderBy: { seq: 'desc' } })
    expect(change).toMatchObject({ source: 'approval', actorUserId: ownerId, apiKeyId: keyId, status: 'healthy' })
  }, 180_000)

  it('deploy_code waits for a person, deploys nothing, then deploys exactly the code sent', async () => {
    const code = "ctx.log('gated')\nreturn { gated: true }"
    const r = await call('functions', { action: 'deploy_code', name: 'gated-fn', trigger: 'manual', code })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval', approval: { status: 'pending' } })
    expect(await prisma.aiFunction.count({ where: { projectId, name: 'gated-fn' } })).toBe(0)
    const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: r.body.approval.id } })
    expect(request).toMatchObject({ tool: 'deploy_function_code', target: 'Deploy function gated-fn to production' })
    // With Backenly's pin of what production ran when it was asked for: nothing.
    expect(request.toolArgs).toEqual({ name: 'gated-fn', trigger: 'manual', code, replacesSha256: null })
    expect(request.message).toContain(`function gated-fn (manual, new): code sha256 ${sha(code)}, ${Buffer.byteLength(code)} bytes`)

    const decided = await decideApproval({ projectId, approvalId: request.id, approverUserId: ownerId, decision: 'approve' })
    expect(decided).toMatchObject({ ok: true, status: 'executed' })
    expect((await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: 'gated-fn' } })).generatedCode).toBe(code)
  }, 180_000)

  it('rules the installer would refuse are refused at once, and nothing waits', async () => {
    const pending = await prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })
    // A table that is nowhere is answered by the rule preflight, before anything could wait.
    const missing = await call('set_rls', { tableName: 'no_such_table', select: { using: 'true' } })
    expect(missing.body).toMatchObject({ ok: false, code: 'TABLE_NOT_FOUND' })
    expect(missing.body.summary).toContain('Nothing was changed')
    const bad = await call('set_rls', { tableName: 'items', select: { using: 'owner_id = (SELECT 1)' } })
    expect(bad.body).toMatchObject({ ok: false, code: 'RLS_NOT_APPLIED' })
    expect(bad.body.summary).toContain('Nothing was queued for approval')
    expect(await prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })).toBe(pending)
  }, 60_000)

  it('deploy_code the runtime refuses is refused at once, and nothing waits', async () => {
    const pending = await prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })
    const r = await call('functions', { action: 'deploy_code', name: 'bad-fn', trigger: 'manual', code: 'return process.env.DATABASE_URL' })
    expect(r.body).toMatchObject({ ok: false, code: 'INVALID_CODE' })
    expect(r.body.summary).toContain('Nothing was queued for approval')
    expect(await prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })).toBe(pending)
  }, 60_000)

  it('create waits for a person before any model writes code', async () => {
    const r = await call('functions', { action: 'create', name: 'welcome-mail', description: 'Send a welcome email to each new end user', trigger: 'on_signup' })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: r.body.approval.id } })
    expect(request.tool).toBe('generate_function')
    expect(request.message).toContain('The code is not written yet')
    expect(await prisma.aiFunction.count({ where: { projectId, name: { in: ['welcome-mail', 'welcome_mail'] } } })).toBe(0)
  }, 60_000)

  it('a branchId on a call with no branch form stages nothing, so the call still waits', async () => {
    // generate_function takes no branchId (the MCP door refuses one), but a
    // model can send any argument: it must not carry the call past the gate.
    const r = await dispatchTool(
      'generate_function',
      { name: 'sneaky-greet', description: 'Send a welcome email to each new end user', trigger: 'on_signup', branchId: 'any-branch' },
      { projectId, userId: ownerId, agentSurface: true, createdThisTurn: new Set<string>() },
    )
    expect(r).toMatchObject({ ok: true, code: 'AWAITING_APPROVAL', needsUser: true })
    const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: (r.data as any).approval.id } })
    expect(request.tool).toBe('generate_function')
    expect(await prisma.aiFunction.count({ where: { projectId, name: { in: ['sneaky-greet', 'sneaky_greet'] } } })).toBe(0)
  }, 60_000)

  it('integrations connect stores the key and wires no function: Backenly\'s model would write their code', async () => {
    const before = await prisma.aiFunction.count({ where: { projectId } })
    const r = await call('integrations', { action: 'connect', integrationId: 'openai', apiKey: 'sk-' + crypto.randomBytes(24).toString('hex') })
    expect(r.status).toBe(200)
    expect(r.body.ok).toBe(true)
    expect(r.body.summary).toContain('openai connected. Key stored securely')
    expect(r.body.data).toMatchObject({ integrationId: 'openai', wiringHeld: true, autoWired: [], notWired: [] })
    expect(await prisma.aiFunction.count({ where: { projectId } })).toBe(before)
  }, 60_000)

  it('readiness fixes leave the rules of a table that has none for a person, and say so', async () => {
    await ddl(`CREATE TABLE ${T(schema, 'bare_notes')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, body text)`)
    try {
      const r = await call('get_readiness', { autoFix: true })
      expect(r.status).toBe(200)
      const rls = (r.body.data.report.checks as any[]).find((c) => c.id === 'rls_applied')
      expect(rls).toMatchObject({ status: 'fail', fixApplied: false })
      expect(rls.message).toContain('Not fixed: this project\'s production is protected, so a rule for them waits for a person')
      expect(rls.details.join('\n')).toContain('bare_notes')
      expect(await policies(schema, 'bare_notes')).toEqual([])
    } finally {
      await ddl(`DROP TABLE IF EXISTS ${T(schema, 'bare_notes')}`)
    }
  }, 240_000)

  it('add_rls with the custom template waits with every rule it installs on the card, checked as set_rls is', async () => {
    const r = await call('add_rls', { tableName: 'items', policy: 'custom', commands: { select: 'true' } })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: r.body.approval.id } })
    expect(request.target).toBe('Set row security on items in production (SELECT)')
    // The rule that would let every signed-in user read every row is in front of the person.
    expect(request.message).toContain('in order:\n  row security on items, SELECT: USING (true)')
    expect(request.message).not.toContain('columns and keys')
    // And rules the installer refuses are refused before anyone is asked, as set_rls's are.
    const pending = await prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })
    const bad = await call('add_rls', { tableName: 'items', policy: 'custom', commands: { select: 'owner_id = (SELECT 1)' } })
    expect(bad.body).toMatchObject({ ok: false, code: 'RLS_NOT_APPLIED' })
    expect(bad.body.summary).toContain('Nothing was queued for approval')
    expect(await prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })).toBe(pending)
  }, 60_000)

  it('fix_backend does not rewrite a protected production\'s tables or rules for an agent', async () => {
    const before = await policies(schema, 'items')
    const r = await dispatchTool('fix_backend', { target: 'table', tableName: 'items' },
      { projectId, userId: ownerId, agentSurface: true, createdThisTurn: new Set<string>() })
    expect(r).toMatchObject({ ok: false, code: 'APPROVAL_REQUIRED' })
    expect(r.summary).toContain('production is protected')
    expect(await policies(schema, 'items')).toEqual(before)
  }, 60_000)

  it('resolve_finding puts a fix it would apply itself where a person approves it, and changes no rule', async () => {
    await ddl(`CREATE TABLE ${T(schema, 'open_notes')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, body text)`)
    try {
      const finding = await prisma.healthFinding.create({
        data: { projectId, type: 'missing_rls', severity: 'warning', status: 'open', details: { tableName: 'open_notes' } },
      })
      const r = await dispatchTool('resolve_finding', { findingId: finding.id },
        { projectId, userId: ownerId, agentSurface: true, createdThisTurn: new Set<string>() })
      expect(r).toMatchObject({ ok: false, data: { outcome: 'needs_confirmation' } })
      expect(r.summary).toContain('production is protected')
      expect((await prisma.healthFinding.findUniqueOrThrow({ where: { id: finding.id } })).status).toBe('pending_approval')
      expect(await policies(schema, 'open_notes')).toEqual([])
    } finally {
      await ddl(`DROP TABLE IF EXISTS ${T(schema, 'open_notes')}`)
    }
  }, 120_000)

  it('a person in the dashboard is not held', async () => {
    const r = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
      dispatchTool('set_rls', { tableName: 'items', delete: { using: `${OWNER} AND is_public = false` } }, { projectId, userId: ownerId, createdThisTurn: new Set<string>() }))
    expect(r.ok).toBe(true)
    expect((await policies(schema, 'items')).find((p) => p.name === 'backenly_custom_delete')!.qual).toContain('is_public = false')
  }, 120_000)
})

// ── (f) an unprotected production ────────────────────────────────────────────

describe('(f) on an unprotected production', () => {
  beforeAll(() => setProtected(false))
  afterAll(() => setProtected(true))

  it('set_rls and deploy_code run at once, as before, and nothing waits', async () => {
    const pending = await prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })
    const rls = await call('set_rls', { tableName: 'items', delete: { using: OWNER } })
    expect(rls.body).toMatchObject({ ok: true })
    expect(rls.body.status).toBeUndefined()
    expect((await policies(schema, 'items')).find((p) => p.name === 'backenly_custom_delete')!.qual).not.toContain('is_public = false')

    const code = 'return { open: true }'
    const fn = await call('functions', { action: 'deploy_code', name: 'open-fn', trigger: 'manual', code })
    expect(fn.body).toMatchObject({ ok: true, data: { name: 'open-fn', codeSha256: sha(code) } })
    expect((await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: 'open-fn' } })).generatedCode).toBe(code)
    expect(await prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })).toBe(pending)
  }, 120_000)

  it('a branchId still stages on the branch', async () => {
    const branch = await newBranch('unprotected-stage')
    const r = await call('set_rls', { tableName: 'items', select: { using: 'true' }, insert: { check: OWNER }, update: { using: OWNER, check: OWNER }, delete: { using: OWNER }, branchId: branch.id })
    expect(r.body).toMatchObject({ ok: true, data: { onBranch: true } })
    const d: any = await diffBranch(projectId, branch.id)
    expect(d.staged.map((s: any) => s.tool)).toEqual(['set_rls'])
    expect((await policies(schema, 'items')).find((p) => p.name === 'backenly_custom_select')!.qual).not.toBe('true')
    await closeBranch(branch.id)
  }, 120_000)
})

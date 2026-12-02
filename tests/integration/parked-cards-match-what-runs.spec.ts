/**
 * WHAT A PERSON APPROVES ON A PROTECTED PRODUCTION IS WHAT RUNS (third review
 * of field report P3, against a real database)
 * ============================================================================
 *
 * The rule: on a protected project nothing an agent does alone changes
 * production's row security or function code, a person approves exactly what
 * they see, and what runs is exactly what they read. Each case below failed
 * before its fix:
 *
 *   A  a card read an argument only when it was a string, while the call that
 *      ran turned any value into one: `functions create` with a trigger sent as
 *      a list showed "(http)" and, approved, created an on_signup function;
 *      and a card showed a function's name as sent, not the name it is created
 *      with. An argument of another kind is now refused on every door;
 *   B  the merge card of a branch cut before Backenly recorded its changes said
 *      "No schema changes" while the merge created tables, with the row
 *      security Backenly infers and the endpoints it generates; it now says so,
 *      and a protected production refuses such a merge;
 *   C  a merge that creates a table registered the endpoints Backenly
 *      generates for it, as functions, without any on its card; they are
 *      listed with their code and pinned now;
 *   D  an approved publish installed the rules readiness infers on tables
 *      without any, and readiness's fixes switched off placeholder functions,
 *      behind cards that listed neither;
 *   F  generate_api rewrote a function with a generated endpoint's name and
 *      route under a card that said it replaced Backenly's own code, which
 *      cannot be told from code Backenly's model wrote for `functions create`;
 *      the code it replaces is on the card now, and pinned;
 *   G  a schedule Backenly cannot read, a function's table, method or name the
 *      call would refuse, and a sync's columns and compute reached a card
 *      unchecked; each is refused before anyone is asked.
 *
 * Only PostgREST's schema registry is stubbed. Every schema, table, policy,
 * function row, change, branch and approval here is real.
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

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import { Prisma } from '@prisma/client'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'
import { dispatchTool } from '@/lib/ai/brain/tools'
import { createBranch, discardBranch, mergeBranch } from '@/lib/branches/engine'
import { mergeRequest } from '@/lib/branches/merge-request'
import { forgetProtection } from '@/lib/branches/protection'
import { withChangeAttribution } from '@/lib/changes/ledger'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { createApprovalRequest, decideApproval, listApprovals } from '@/lib/mcp/approvals'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'
import { planDomainEndpoints } from '@/lib/services/domain-endpoints'
import { installChangeLedgerGuard } from '../helpers/change-ledger-guard'

let ownerId: string
let projectId: string
let schema: string
let mcpKey: string
let keyId: string

const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

const T = (sch: string, table: string) => `"${sch}"."${table}"`
const ddl = (sql: string) => prisma.$executeRawUnsafe(sql)
const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
const DESCRIPTION = 'Send a welcome email to each new end user, naming them'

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

async function policies(sch: string, table: string): Promise<Array<{ name: string }>> {
  return prisma.$queryRawUnsafe(`SELECT policyname::text AS name FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY policyname`, sch, table)
}

async function tableExists(sch: string, table: string): Promise<boolean> {
  const r = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
    sch,
    table,
  )
  return r[0].n > 0
}

/** A table production gets from a person in the dashboard. */
async function personCreatesTable(tableName: string, columns: Array<{ name: string; type: string }>) {
  const made = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
    dispatchTool('create_table', { tableName, columns }, { projectId, userId: ownerId, createdThisTurn: new Set<string>() }))
  if (!made.ok) throw new Error(`setup create_table ${tableName} failed: ${made.summary}`)
}

async function newBranch(name: string) {
  const made = await createBranch(projectId, ownerId, name)
  if (!made.ok) throw new Error(`createBranch failed: ${(made as any).error}`)
  return (made as any).branch as { id: string; name: string; schemaName: string }
}

async function closeBranch(id: string): Promise<void> {
  const branch = await prisma.workspaceBranch.findUniqueOrThrow({ where: { id } })
  if (branch.status !== 'active') return
  expect(await discardBranch(projectId, ownerId, id)).toEqual({ ok: true })
}

const pending = () => prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })
const listed = async (id: string) => (await listApprovals(projectId)).find((a) => a.id === id)!
const reject = (approvalId: string) => decideApproval({ projectId, approvalId, approverUserId: ownerId, decision: 'reject' })
const approve = (approvalId: string) => decideApproval({ projectId, approvalId, approverUserId: ownerId, decision: 'approve' })

/** As backend_chat's turn hands a held call to the approval queue. */
const parkAsBackendChat = (tool: string, toolArgs: Record<string, unknown>) =>
  createApprovalRequest({
    projectId,
    userId: ownerId,
    apiKeyId: keyId,
    message: 'the agent asked for it',
    danger: { tool, target: 'whatever the model said', rowCount: null, reversible: true },
    toolArgs,
  })

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  // jest.setup.js points the executor at an in-memory graph that skips DDL;
  // these paths run the kernel as the product does.
  process.env.ENGINE_MODE = 'runtime'
  await installChangeLedgerGuard()
  await ddl(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$`)

  const email = `cards-match-runs-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'Ada Owner' } })).id
  const project = await createProvisionedProject({ name: 'cards-match-runs', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema

  mcpKey = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
  keyId = (await prisma.apiKey.create({
    data: {
      name: 'Claude Code', keyPrefix: mcpKey.slice(0, 12), keyHash: hashApiKey(mcpKey),
      userId: ownerId, projectId, scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })).id

  await personCreatesTable('items', [{ name: 'owner_id', type: 'uuid' }, { name: 'title', type: 'text' }])
  await ensureAuthUsersTable(projectId, { email })
  await ddl(`CREATE TABLE ${T(schema, 'sync_parents')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), child_count integer NOT NULL DEFAULT 0, last_at timestamptz)`)
  await ddl(`CREATE TABLE ${T(schema, 'sync_children')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), parent_id uuid, created_at timestamptz DEFAULT now())`)
  await prisma.aiFunction.create({
    data: { projectId, name: 'quiet-fn', description: 'Switched off by a person', generatedCode: 'return 1', codeOrigin: 'agent', triggerType: 'manual', status: 'inactive' },
  })
  await setProtected(true)
}, 180_000)

afterAll(async () => {
  const branches = await prisma.workspaceBranch.findMany({ where: { projectId }, select: { schemaName: true } }).catch(() => [])
  for (const b of branches) await ddl(`DROP SCHEMA IF EXISTS "${b.schemaName}" CASCADE`).catch(() => {})
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`).catch(() => [])
  for (const v of vaults) await ddl(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (schema) await ddl(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool()
  forgetProtection()
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 180_000)

// ── A. An argument of another kind than the card and the run read it as ──────

describe('A. a parked call carrying an argument of another kind', () => {
  it('is refused on the typed door, before anyone is asked: a trigger sent as a list', async () => {
    const before = await pending()
    const r = await call('functions', { action: 'create', name: 'greet', trigger: ['on_signup'], description: DESCRIPTION })
    expect(r.body).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    expect(r.body.summary).toContain('trigger must be a string, not a list')
    expect(r.body.summary).toContain('Nothing was queued for approval')
    expect(await pending()).toBe(before)
    expect(await prisma.aiFunction.count({ where: { projectId, name: { in: ['greet', 'greet_'] } } })).toBe(0)
  }, 60_000)

  it('is refused on backend_chat\'s queue too, for every tool a protected production parks', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['generate_function', { name: 'greet', trigger: ['on_signup'], description: DESCRIPTION }, 'trigger must be a string'],
      ['sync_column', { sourceTable: 'sync_children', targetTable: 'sync_parents', targetColumn: ['child_count'], via: 'parent_id', compute: 'count' }, 'targetColumn must be a string'],
      ['sync_column', { sourceTable: 'sync_children', targetTable: 'sync_parents', targetColumn: 'last_at', via: 'parent_id', compute: ['latest'], sourceColumn: 'created_at' }, 'compute must be a string'],
      ['set_rls', { tableName: 'items', select: ['true'] }, 'select must be a predicate string or { using, check }'],
      ['set_rls', { tableName: 'items', update: { using: 'true', check: ['true'] } }, 'update.check must be a string'],
      ['add_rls', { tableName: 'items', policy: ['public_read'] }, 'policy must be a string'],
      ['add_rls', { tableName: 'items', policy: 'custom', commands: { select: 7 } }, 'commands.select must be a predicate string'],
      ['deploy_function_code', { name: 'listed-code', trigger: 'manual', code: ['return 1'] }, 'code must be a string'],
      ['create_cron_job', { description: DESCRIPTION, schedule: ['every day at 4am'] }, 'schedule must be a string'],
      ['toggle_ai_function', { name: ['quiet-fn'], active: true }, 'name must be a string'],
      ['toggle_ai_function', { name: 'quiet-fn', active: 1 }, 'active must be true or false'],
      ['generate_api', { tableName: ['items'] }, 'tableName must be a string'],
    ]
    const before = await pending()
    for (const [tool, toolArgs, says] of cases) {
      await expect(parkAsBackendChat(tool, toolArgs)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(says) })
    }
    expect(await pending()).toBe(before)
  }, 120_000)

  it('shows a function by the name and trigger it is created with, and a table only where the trigger reads one', async () => {
    const r = await call('functions', { action: 'create', name: 'Greet New Users', trigger: 'ON_SIGNUP', table: 'items', description: DESCRIPTION })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    const shown = await listed(r.body.approval.id)
    expect(shown.target).toBe("Create function greet_new_users in production (on_signup), its code written by Backenly's model")
    expect(shown.card!.lines).toEqual(["function greet_new_users (on_signup, new): code written by Backenly's model from the description below"])
    expect(await reject(r.body.approval.id)).toMatchObject({ ok: true, status: 'rejected' })
  }, 60_000)
})

// ── G. Values the call that runs would refuse ─────────────────────────────────

describe('G. a value the approved call would refuse or replace', () => {
  it('a schedule Backenly cannot read is refused, and one it can is shown with the cron expression it runs on', async () => {
    const before = await pending()
    const unread = await call('functions', { action: 'schedule', description: DESCRIPTION, schedule: 'whenever it feels right' })
    expect(unread.body).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    expect(unread.body.summary).toContain('not one Backenly understands')
    expect(await pending()).toBe(before)

    const read = await call('functions', { action: 'schedule', description: DESCRIPTION, schedule: 'every 15 minutes' })
    expect(read.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    const shown = await listed(read.body.approval.id)
    expect(shown.target).toContain('every 15 minutes, cron "*/15 * * * *" UTC')
    expect(await reject(read.body.approval.id)).toMatchObject({ ok: true, status: 'rejected' })
  }, 60_000)

  it('a function whose method, table or name would fail on approval is refused before anyone is asked', async () => {
    const before = await pending()
    const refusals: Array<[Record<string, unknown>, string, string]> = [
      [{ name: 'fetcher', trigger: 'http', method: 'FETCH', description: DESCRIPTION }, 'INVALID_ARGUMENT', 'method "FETCH" is not one of'],
      [{ name: 'on-row', trigger: 'on_insert', table: 'no_such_table', description: DESCRIPTION }, 'TABLE_NOT_FOUND', 'no table "no_such_table" in production'],
      [{ name: 'on-row', trigger: 'on_insert', table: 'items; drop', description: DESCRIPTION }, 'INVALID_ARGUMENT', 'needs table'],
      [{ name: 'quiet-fn', trigger: 'http', description: DESCRIPTION }, 'ALREADY_EXISTS', 'quiet-fn already exists'],
      [{ name: 'describe_ai_function_with_trigger', trigger: 'http', description: DESCRIPTION }, 'INVALID_ARGUMENT', 'reads as an instruction'],
      [{ name: 'greet', trigger: ' on_signup', description: DESCRIPTION }, 'INVALID_ARGUMENT', 'is not one of'],
    ]
    for (const [args, code, says] of refusals) {
      const r = await call('functions', { action: 'create', ...args })
      expect({ args, body: r.body }).toMatchObject({ args, body: { ok: false, code, summary: expect.stringContaining(says) } })
    }
    expect(await pending()).toBe(before)
  }, 120_000)

  it('a sync the executor would refuse is refused, and one it takes shows the compute it runs', async () => {
    const before = await pending()
    const sync = { sourceTable: 'sync_children', targetTable: 'sync_parents', targetColumn: 'child_count' }
    const noColumn = await dispatchTool('sync_column', { ...sync, via: 'no_such_column', compute: 'count' },
      { projectId, userId: ownerId, agentSurface: true, createdThisTurn: new Set<string>() })
    expect(noColumn).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    expect(noColumn.summary).toContain('has no column "no_such_column"')
    await expect(parkAsBackendChat('sync_column', { ...sync, via: 'parent_id', compute: 'average' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('Unknown compute "average"') })
    expect(await pending()).toBe(before)

    const taken = await dispatchTool('sync_column', { ...sync, via: 'parent_id', compute: 'COUNT' },
      { projectId, userId: ownerId, agentSurface: true, createdThisTurn: new Set<string>() })
    expect(taken).toMatchObject({ ok: true, code: 'AWAITING_APPROVAL' })
    const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: (taken.data as any).approval.id } })
    expect(request.message).toContain('sets each sync_parents row\'s child_count to the number of sync_children rows')
    expect(await reject(request.id)).toMatchObject({ ok: true, status: 'rejected' })
  }, 120_000)
})

// ── B. A branch cut before Backenly recorded its changes ──────────────────────

describe('B. the merge of a branch cut before Backenly recorded what a branch changes', () => {
  it('says it creates each table with Backenly\'s create_table, and a protected production refuses it', async () => {
    const branch = await newBranch('legacy-card')
    try {
      await prisma.workspaceBranch.update({ where: { id: branch.id }, data: { baseSnapshot: Prisma.DbNull } })
      await ddl(`CREATE TABLE ${T(branch.schemaName, 'legacy_gadgets')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text)`)

      // Protected: not put to a person, and not run, whoever asks.
      const asked = await mergeRequest(projectId, branch.id, 'Requested by an agent over MCP')
      expect(asked).toMatchObject({ kind: 'refused', code: 'BRANCH_TOO_OLD' })
      expect((asked as any).error).toContain('legacy_gadgets')
      expect((asked as any).error).toContain('Nothing was requested')
      const merged: any = await mergeBranch(projectId, ownerId, branch.id)
      expect(merged).toMatchObject({ ok: false, code: 'BRANCH_TOO_OLD' })
      expect(await tableExists(schema, 'legacy_gadgets')).toBe(false)

      // Unprotected: the card says what the merge does, not that it changes nothing.
      await setProtected(false)
      const m: any = await mergeRequest(projectId, branch.id, 'Requested by an agent over MCP')
      expect(m.kind).toBe('ok')
      expect(m.card.prose).not.toContain('No schema changes')
      expect(m.card.prose).toContain("It creates each table the branch added with Backenly's create_table")
      expect(m.card.prose).toContain('the row security Backenly infers from its columns')
      expect(m.card.lines).toEqual(["create table legacy_gadgets (label TEXT) with Backenly's create_table"])
      expect(m.message).not.toContain('only closes the branch')
    } finally {
      await setProtected(true)
      await closeBranch(branch.id)
    }
  }, 180_000)
})

// ── C. A merge that creates a table registers the endpoints generated for it ──

describe('C. a merge that creates a table Backenly generates endpoints for', () => {
  it('lists each with its code, pins it, and registers exactly that code', async () => {
    const branch = await newBranch('generated-endpoints')
    try {
      expect((await call('apply_migration', { branchId: branch.id, sql: 'CREATE TABLE export_jobs (status text, payload text)' })).status).toBe(200)
      const asked = await call('branch', { action: 'merge', branchId: branch.id })
      expect(asked.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
      const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: asked.body.approval.id } })
      const pins = (request.toolArgs as any).approvedEndpoints as string[]
      expect(pins.length).toBeGreaterThanOrEqual(3)

      const shown = await listed(request.id)
      const lines = shown.card!.lines
      const created = lines.findIndex((l) => /CREATE TABLE/i.test(l) && l.includes('export_jobs'))
      expect(created).toBeGreaterThanOrEqual(0)
      const pinned = pins.map((p) => {
        const [table, rest] = p.split('/')
        const [name, code] = rest.split(':')
        return { table, name, code }
      })
      for (const p of pinned) {
        expect(p.table).toBe('export_jobs')
        const at = lines.findIndex((l) => l.startsWith(`function ${p.name} (http `))
        expect(at).toBeGreaterThan(created)
        expect(lines[at]).toContain(`generated for export_jobs, new): code sha256 ${p.code}`)
      }
      expect(shown.card!.prose).toContain('registers the endpoints Backenly generates for it')
      // The code itself, readable before approving.
      expect(shown.functionCode?.map((f) => f.name).sort()).toEqual(pinned.map((p) => p.name).sort())
      for (const f of shown.functionCode ?? []) expect(sha(f.code)).toBe(f.sha256)

      expect(await approve(request.id)).toMatchObject({ ok: true, status: 'executed' })
      for (const p of pinned) {
        const fn = await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: p.name } })
        expect(sha(fn.generatedCode)).toBe(p.code)
      }
    } finally {
      await closeBranch(branch.id)
    }
  }, 300_000)

  it('refuses as stale, applying nothing, when what it would register changed after the card', async () => {
    const branch = await newBranch('generated-stale')
    try {
      expect((await call('apply_migration', { branchId: branch.id, sql: 'CREATE TABLE import_jobs (status text, payload text)' })).status).toBe(200)
      const asked = await call('branch', { action: 'merge', branchId: branch.id })
      expect(asked.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
      const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: asked.body.approval.id } })
      const [first] = (request.toolArgs as any).approvedEndpoints as string[]
      const name = first.split('/')[1].split(':')[0]
      // An agent deploys code of its own under one of the names meanwhile: the
      // merge would now leave it, not register what the card listed.
      await prisma.aiFunction.create({
        data: { projectId, name, description: 'Mine', generatedCode: 'return "mine"', codeOrigin: 'agent', triggerType: 'manual', status: 'active' },
      })
      const decided = await approve(request.id)
      expect(decided).toMatchObject({ ok: false, status: 'failed' })
      expect(decided.resultSummary).toContain('are not the ones approved')
      expect(await tableExists(schema, 'import_jobs')).toBe(false)
      expect((await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name } })).generatedCode).toBe('return "mine"')
      expect((await prisma.workspaceBranch.findUniqueOrThrow({ where: { id: branch.id } })).status).toBe('active')
    } finally {
      await closeBranch(branch.id)
    }
  }, 300_000)

  it('registers nothing other than the endpoints a create_table is pinned to', async () => {
    try {
      // What each table's CREATE TABLE in a pinned merge is handed (lib/branches/engine.ts).
      const r = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
        dispatchTool('create_table', { tableName: 'pinned_jobs', columns: [{ name: 'status', type: 'text' }], approvedEndpoints: ['pinned_jobs-cancel:0000'] },
          { projectId, userId: ownerId, createdThisTurn: new Set<string>() }))
      // It fails, and its change is restored: nothing it registered is left.
      expect(r.ok).toBe(false)
      const names = (await planDomainEndpoints(projectId, 'pinned_jobs', ['pinned_jobs'])).map((p) => p.name)
      expect(names.length).toBeGreaterThan(0)
      expect(await prisma.aiFunction.count({ where: { projectId, name: { in: names } } })).toBe(0)
    } finally {
      await ddl(`DROP TABLE IF EXISTS ${T(schema, 'pinned_jobs')}`)
      await prisma.table.deleteMany({ where: { projectId, name: 'pinned_jobs' } })
    }
  }, 120_000)
})

// ── D. An agent's publish, and readiness's fixes ──────────────────────────────

describe('D. on a protected production, an agent\'s publish and readiness fixes', () => {
  beforeAll(async () => {
    await ddl(`CREATE TABLE ${T(schema, 'bare_ledger')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES ${T(schema, 'users')}(id), note text)`)
    // A placeholder with a live trigger: readiness's fixes switch it off.
    await prisma.aiFunction.create({
      data: { projectId, name: 'my_function', description: 'Describe what the function should do', generatedCode: 'return 1', codeOrigin: 'agent', triggerType: 'on_signup', status: 'active' },
    })
  }, 60_000)

  const placeholder = async () => (await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: 'my_function' } })).status

  it('readiness with autoFix switches off no function and adds no rule', async () => {
    const r = await call('get_readiness', { autoFix: true })
    expect(r.status).toBe(200)
    expect(await placeholder()).toBe('active')
    expect(await policies(schema, 'bare_ledger')).toEqual([])
  }, 240_000)

  it('approved, publishes without a rule or a function change its card did not list', async () => {
    const r = await call('deploy', { action: 'deploy' })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    // Published or blocked by the rules it left, either way nothing else changed.
    await approve(r.body.approval.id)
    expect(await policies(schema, 'bare_ledger')).toEqual([])
    expect(await placeholder()).toBe('active')
  }, 300_000)
})

// ── F. generate_api over a function with a generated endpoint's name and route ─

describe('F. generate_api rewriting a function with a generated endpoint\'s name and route', () => {
  it('shows the code it replaces, and replaces nothing once that code changed', async () => {
    await personCreatesTable('mail_jobs', [{ name: 'status', type: 'text' }, { name: 'payload', type: 'text' }])
    const [ep] = await planDomainEndpoints(projectId, 'mail_jobs')
    // Stored as Backenly's model stores the code it writes for functions create:
    // the generated endpoint's name, trigger and route, codeOrigin 'generated'.
    const written = 'export async function POST() { return Response.json({ written: "by the model" }) }'
    await prisma.aiFunction.updateMany({ where: { projectId, name: ep.name }, data: { generatedCode: written } })

    const r = await call('generate_api', { tableName: 'mail_jobs' })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    const shown = await listed(r.body.approval.id)
    const line = shown.card!.lines.find((l) => l.startsWith(`function ${ep.name} (`))!
    expect(line).toContain(`replaces the code production's ${ep.name} runs now, sha256 ${sha(written)}`)
    expect(shown.card!.prose).toContain('the code it runs now is shown beside the new code')
    expect(shown.functionCode).toEqual(expect.arrayContaining([{ name: `${ep.name}, the code it replaces`, sha256: sha(written), code: written }]))

    // The function changes again before the approval: nothing is replaced.
    const again = 'export async function POST() { return Response.json({ written: "again" }) }'
    await prisma.aiFunction.updateMany({ where: { projectId, name: ep.name }, data: { generatedCode: again } })
    const decided = await approve(r.body.approval.id)
    expect(decided).toMatchObject({ ok: false, status: 'failed' })
    expect((await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: ep.name } })).generatedCode).toBe(again)
  }, 240_000)
})

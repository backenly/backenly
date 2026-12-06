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
 * And the final review's findings:
 *   H  a function delete's card named the function its `name` gave while the
 *      executor deleted the one its `functionId` gave (a scheduled job's
 *      `jobId` likewise); the card names the one deleted, found by id first,
 *      and a call whose id and name disagree, or that names nothing, is refused;
 *   I  a merge's endpoint plan put the new tables after the existing ones
 *      while the run read the table registry in no order, and a parent table's
 *      nested endpoint lists the other tables in that order; every read that
 *      feeds generation reads the registry in one order now;
 *   J  an unprotected production pinned a person's merge to the endpoints its
 *      confirm listed, so a table added between the confirm and the click
 *      refused it; only a protected production pins them;
 *   K  a person's own merge of a branch from before Backenly recorded its
 *      changes was refused on a protected production; it runs, pinned to the
 *      endpoints its confirm listed, and only an agent's request is refused;
 *   L  generate_api for a table production has but the registry did not ran
 *      create_table on it after approval (a trigger, and rules inferred for it
 *      and for every table without any) under a card listing only endpoints.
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
import { createBranch, diffBranch, discardBranch, mergeBranch } from '@/lib/branches/engine'
import { legacyLines, mergePlan, mergeRequest } from '@/lib/branches/merge-request'
import { forgetProtection } from '@/lib/branches/protection'
import { withChangeAttribution } from '@/lib/changes/ledger'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { createApprovalRequest, decideApproval, listApprovals } from '@/lib/mcp/approvals'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'
import { mergeEndpointPins, planDomainEndpoints } from '@/lib/services/domain-endpoints'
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

async function triggers(sch: string, table: string): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT t.tgname::text AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal ORDER BY t.tgname`,
    sch,
    table,
  )
  return rows.map((r) => r.name)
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
      // A table Backenly generates endpoints for (a *_tasks table is a job table).
      await ddl(`CREATE TABLE ${T(branch.schemaName, 'legacy_tasks')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text)`)

      // Protected: an agent's request is not put to a person, nor run once
      // approved (an approval from before protection was turned on).
      const asked = await mergeRequest(projectId, branch.id, 'Requested by an agent over MCP')
      expect(asked).toMatchObject({ kind: 'refused', code: 'BRANCH_TOO_OLD' })
      expect((asked as any).error).toContain('legacy_tasks')
      expect((asked as any).error).toContain('Nothing was requested')
      const merged: any = await mergeBranch(projectId, ownerId, branch.id, [], [], undefined, { requestedBy: 'agent' })
      expect(merged).toMatchObject({ ok: false, code: 'BRANCH_TOO_OLD' })
      expect(await tableExists(schema, 'legacy_tasks')).toBe(false)

      // Unprotected: the card says what the merge does, not that it changes
      // nothing, the endpoints creating the table registers included.
      await setProtected(false)
      const m: any = await mergeRequest(projectId, branch.id, 'Requested by an agent over MCP')
      expect(m.kind).toBe('ok')
      expect(m.card.prose).not.toContain('No schema changes')
      expect(m.card.prose).toContain("It creates each table the branch added with Backenly's create_table")
      expect(m.card.prose).toContain('the row security Backenly infers from its columns')
      expect(m.card.lines[0]).toBe("create table legacy_tasks (label TEXT) with Backenly's create_table")
      const endpointLines = m.card.lines.slice(1) as string[]
      expect(endpointLines.length).toBeGreaterThan(0)
      for (const l of endpointLines) {
        expect(l).toMatch(/^function legacy_tasks-[a-z-]+ \(http [A-Z]+, generated for legacy_tasks, new\): code sha256 [0-9a-f]{64}, \d+ bytes$/)
      }
      expect(m.endpoints.filter((e: any) => e.effect === 'create').map((e: any) => e.name).sort())
        .toEqual(endpointLines.map((l) => l.split(' ')[1]).sort())
      // Not pinned there (J): the card says they are generated as the project is then.
      expect(m.toolArgs.approvedEndpoints).toBeUndefined()
      expect(m.card.prose).toContain('They are generated as the project is when the merge runs')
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
      // It fails, and its change is restored: the table is gone, and nothing it registered is left.
      expect(r.ok).toBe(false)
      expect(await tableExists(schema, 'pinned_jobs')).toBe(false)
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
    // And says what it left and the call that asks for each, never what it "will apply".
    // The call is one an agent has: set_rls, never add_rls, which no agent is
    // offered (production QA, 2026-12-02).
    const checks = r.body.data.report.checks as any[]
    const rls = checks.find((c) => c.id === 'rls_applied')
    expect(rls.message).toContain('set_rls asks for rules written out')
    expect(rls.message).not.toContain('add_rls')
    const ledger = (rls.details as string[]).find((d) => d.startsWith('✗ bare_ledger'))!
    expect(ledger).toMatch(/^✗ bare_ledger — no rule yet; [a-z_]+ fits: /)
    expect(ledger).toContain('set_rls with those rules written out asks for them')
    expect(ledger).not.toContain('add_rls')
    expect((rls.details as string[]).join('\n')).not.toContain('will apply')
    const fns = checks.find((c) => c.id === 'function_triggers')
    expect((fns.details as string[]).join('\n')).toContain('functions { "action": "set_active", "name": "my_function", "active": false }')
  }, 240_000)

  it('approved, publishes without a rule or a function change its card did not list', async () => {
    const r = await call('deploy', { action: 'deploy' })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    // Blocked by the rule it left for a person (bare_ledger has none), and
    // nothing else changed.
    const decided = await approve(r.body.approval.id)
    expect(decided).toMatchObject({ ok: false, status: 'failed' })
    expect(decided.resultSummary).toContain('Deployment blocked')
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

// ── H. A delete names the function it deletes ─────────────────────────────────

describe('H. deleting a function or a scheduled job on a protected production', () => {
  const ids: Record<string, string> = {}
  const made = (name: string, triggerType: string) =>
    prisma.aiFunction.create({
      data: { projectId, name, description: 'A function a person made', generatedCode: 'return 1', codeOrigin: 'agent', triggerType, status: 'active' },
    })
  const exists = async (id: string) => (await prisma.aiFunction.count({ where: { id } })) === 1

  beforeAll(async () => {
    for (const [name, trigger] of [['keep-me', 'manual'], ['drop-me', 'manual'], ['nightly-a', 'cron'], ['nightly-b', 'cron']]) {
      ids[name] = (await made(name, trigger)).id
    }
  }, 60_000)

  it('refuses a call whose id and name name different functions, or that names none, on every door, and deletes nothing', async () => {
    const before = await pending()
    // The card used to name drop-me while approving deleted keep-me.
    const typed = await call('functions', { action: 'delete', functionId: ids['keep-me'], name: 'drop-me' })
    expect(typed.status).toBe(400)
    expect(typed.body).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', retryable: false })
    expect(typed.body.error).toContain('is the function keep-me, but name "drop-me" is the function drop-me')
    const job = await call('functions', { action: 'delete_schedule', jobId: ids['nightly-a'], name: 'nightly-b' })
    expect(job.body).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    expect(job.body.error).toContain('is the scheduled job nightly-a, but name "nightly-b" is the scheduled job nightly-b')

    const refusals: Array<[string, Record<string, unknown>, string]> = [
      ['delete_ai_function', { functionId: ids['keep-me'], name: 'drop-me' }, 'is the function keep-me'],
      ['delete_ai_function', { functionId: ids['keep-me'], name: 'no-such-fn' }, 'names no function'],
      ['delete_ai_function', {}, 'Name the function to delete'],
      ['delete_ai_function', { functionId: [ids['drop-me']] }, 'functionId must be a string, not a list'],
      ['delete_ai_function', { name: 7 }, 'name must be a string, not a number'],
      ['delete_cron_job', { jobId: ids['nightly-a'], name: 'nightly-b' }, 'is the scheduled job nightly-a'],
      ['delete_cron_job', { jobId: 7 }, 'jobId must be a string, not a number'],
      ['delete_cron_job', { name: 'keep-me' }, 'There is no scheduled job named "keep-me"'],
    ]
    for (const [tool, toolArgs, says] of refusals) {
      await expect(parkAsBackendChat(tool, toolArgs)).rejects.toMatchObject({ message: expect.stringContaining(says) })
    }
    expect(await pending()).toBe(before)
    // One parked before these checks (by an older server) is refused when a person's approval runs it.
    const ran = await dispatchTool('delete_ai_function', { functionId: ids['keep-me'], name: 'drop-me' },
      { projectId, userId: ownerId, destructiveConfirmed: true, createdThisTurn: new Set<string>() })
    expect(ran.ok).toBe(false)
    expect(ran.summary).toContain('but name "drop-me" does not name it. Nothing was deleted')
    for (const id of Object.values(ids)) expect(await exists(id)).toBe(true)
  }, 120_000)

  it('names a function a call names by id alone, and approving deletes exactly that one', async () => {
    const r = await call('functions', { action: 'delete', functionId: ids['drop-me'] })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    const shown = await listed(r.body.approval.id)
    expect(shown.target).toBe('the function `drop-me`')
    expect(await approve(r.body.approval.id)).toMatchObject({ ok: true, status: 'executed' })
    expect(await exists(ids['drop-me'])).toBe(false)
    expect(await exists(ids['keep-me'])).toBe(true)
  }, 120_000)

  it('pins a call naming a function by name to that function\'s id', async () => {
    const r = await call('functions', { action: 'delete', name: 'keep-me' })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: r.body.approval.id } })
    expect(request.target).toBe('the function `keep-me`')
    expect(request.toolArgs).toMatchObject({ name: 'keep-me', functionId: ids['keep-me'] })
    expect(await reject(request.id)).toMatchObject({ ok: true, status: 'rejected' })
  }, 60_000)

  it('names a scheduled job a call names by id alone, and approving deletes exactly that one', async () => {
    const r = await call('functions', { action: 'delete_schedule', jobId: ids['nightly-a'] })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    expect((await listed(r.body.approval.id)).target).toBe('the scheduled job `nightly-a`')
    expect(await approve(r.body.approval.id)).toMatchObject({ ok: true, status: 'executed' })
    expect(await exists(ids['nightly-a'])).toBe(false)
    expect(await exists(ids['nightly-b'])).toBe(true)
  }, 120_000)
})

// ── I. One order for the tables endpoint generation reads ────────────────────

describe('I. a merge that creates several tables, a parent kind among them', () => {
  it('lists, pins and registers each table\'s endpoints with the tables in the order they were registered', async () => {
    // Registered in one order, read back in another: the registry's rows are
    // dated in the reverse of the order the database returns them in, so a
    // read in no order and a read in the order they were registered differ.
    const rows = await prisma.table.findMany({ where: { projectId }, select: { id: true } })
    expect(rows.length).toBeGreaterThanOrEqual(3)
    for (const [i, row] of rows.entries()) {
      await prisma.table.update({ where: { id: row.id }, data: { createdAt: new Date(Date.UTC(2020, 0, 1) - i * 60_000) } })
    }

    const branch = await newBranch('parent-kind')
    try {
      // campaigns, a parent kind, last: its nested endpoint lists every table before it.
      for (const sql of ['CREATE TABLE ad_jobs (status text, payload text)', 'CREATE TABLE ad_notes (body text)', 'CREATE TABLE campaigns (title text)']) {
        expect((await call('apply_migration', { branchId: branch.id, sql })).status).toBe(200)
      }
      const asked = await call('branch', { action: 'merge', branchId: branch.id })
      expect(asked.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
      const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: asked.body.approval.id } })
      const pins = (request.toolArgs as any).approvedEndpoints as string[]
      expect(pins.some((p) => p.startsWith('campaigns/campaigns-full:'))).toBe(true)
      expect(pins.some((p) => p.startsWith('ad_jobs/'))).toBe(true)

      expect(await approve(request.id)).toMatchObject({ ok: true, status: 'executed' })
      for (const p of pins) {
        const [, rest] = p.split('/')
        const [name, code] = rest.split(':')
        expect(sha((await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name } })).generatedCode)).toBe(code)
      }
      // The nested endpoint lists the other tables in the order they were registered, then by name.
      const ordered = (await prisma.table.findMany({ where: { projectId }, orderBy: [{ createdAt: 'asc' }, { name: 'asc' }], select: { name: true } }))
        .map((t) => t.name)
        .filter((t) => t !== 'campaigns' && t !== 'users' && !/_(logs|audit|history)$/.test(t))
      const full = await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: 'campaigns-full' } })
      expect(full.description).toBe(`Get a campaigns record with all nested related data (${ordered.join(', ')})`)
      expect(ordered.slice(-2)).toEqual(['ad_jobs', 'ad_notes'])
    } finally {
      await closeBranch(branch.id)
    }
  }, 300_000)
})

// ── J. An unprotected production does not pin the endpoints ──────────────────

describe('J. on an unprotected production, a person\'s merge', () => {
  it('registers the endpoints as generated when it runs, so production changing after the confirm does not refuse it', async () => {
    await setProtected(false)
    const branch = await newBranch('unpinned-endpoints')
    try {
      expect((await call('apply_migration', { branchId: branch.id, sql: 'CREATE TABLE report_jobs (status text, payload text)' })).status).toBe(200)
      // What the dashboard's confirm sends: no endpoint pins here.
      const d: any = await diffBranch(projectId, branch.id)
      const plan = await mergePlan(projectId, d)
      expect(plan.endpointsPinned).toBe(false)
      expect(plan.pin.approvedEndpoints).toBeUndefined()
      const listedEndpoints = mergeEndpointPins(plan.endpoints)
      expect(listedEndpoints.length).toBeGreaterThan(0)

      // A function of the project's own takes one of the names after the confirm.
      const name = plan.endpoints.find((e) => e.effect === 'create')!.name
      await prisma.aiFunction.create({
        data: { projectId, name, description: 'Mine', generatedCode: 'return "mine"', codeOrigin: 'agent', triggerType: 'manual', status: 'active' },
      })

      // Even with the endpoint pins an older confirm sent, the merge runs, as it did before merges listed them.
      const merged: any = await mergeBranch(projectId, ownerId, branch.id, plan.pin.approvedMigrations, plan.pin.approvedSteps, listedEndpoints)
      expect(merged).toMatchObject({ ok: true, fullyMerged: true })
      expect(await tableExists(schema, 'report_jobs')).toBe(true)
      expect((await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name } })).generatedCode).toBe('return "mine"')
    } finally {
      await setProtected(true)
      await closeBranch(branch.id)
    }
  }, 300_000)
})

// ── K. A person's own merge of a legacy branch on a protected production ─────

describe('K. a person merging a branch from before Backenly recorded its changes on a protected production', () => {
  it('merges after the confirm lists it, pinned to the endpoints listed, while an agent\'s request is refused', async () => {
    const branch = await newBranch('legacy-person')
    try {
      await prisma.workspaceBranch.update({ where: { id: branch.id }, data: { baseSnapshot: Prisma.DbNull } })
      await ddl(`CREATE TABLE ${T(branch.schemaName, 'legacy_jobs')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text, payload text)`)
      expect(await mergeRequest(projectId, branch.id, 'Requested by an agent over MCP')).toMatchObject({ kind: 'refused', code: 'BRANCH_TOO_OLD' })
      expect(await mergeBranch(projectId, ownerId, branch.id, [], [], undefined, { requestedBy: 'agent' }))
        .toMatchObject({ ok: false, code: 'BRANCH_TOO_OLD' })

      // The dashboard's confirm: the table it creates and the endpoints that registers, pinned.
      const d: any = await diffBranch(projectId, branch.id)
      const { endpoints, endpointsPinned, pin } = await mergePlan(projectId, d)
      expect(endpointsPinned).toBe(true)
      const lines = await legacyLines(d.diff, endpoints)
      expect(lines[0]).toBe("create table legacy_jobs (status TEXT, payload TEXT) with Backenly's create_table")
      expect(lines.length - 1).toBe(pin.approvedEndpoints!.length)

      // Production changes before the click: refused as stale, nothing applied.
      const [first] = pin.approvedEndpoints!
      const name = first.split('/')[1].split(':')[0]
      const mine = await prisma.aiFunction.create({
        data: { projectId, name, description: 'Mine', generatedCode: 'return "mine"', codeOrigin: 'agent', triggerType: 'manual', status: 'active' },
      })
      const stale: any = await mergeBranch(projectId, ownerId, branch.id, pin.approvedMigrations, pin.approvedSteps, pin.approvedEndpoints, { requestedBy: 'person' })
      expect(stale).toMatchObject({ ok: false, code: 'MERGE_STALE' })
      expect(await tableExists(schema, 'legacy_jobs')).toBe(false)
      await prisma.aiFunction.delete({ where: { id: mine.id } })

      // As listed: merged, with exactly the code listed.
      const merged: any = await mergeBranch(projectId, ownerId, branch.id, pin.approvedMigrations, pin.approvedSteps, pin.approvedEndpoints, { requestedBy: 'person' })
      expect(merged).toMatchObject({ ok: true, fullyMerged: true })
      expect(await tableExists(schema, 'legacy_jobs')).toBe(true)
      for (const p of pin.approvedEndpoints!) {
        const [, rest] = p.split('/')
        const [fn, code] = rest.split(':')
        expect(sha((await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name: fn } })).generatedCode)).toBe(code)
      }
    } finally {
      await closeBranch(branch.id)
    }
  }, 300_000)
})

// ── L. generate_api for a table production has but the registry does not ─────

describe('L. generate_api for a table production has that Backenly\'s registry does not', () => {
  it('approved, records the table and registers the listed endpoints, and adds no rule or trigger', async () => {
    // A table made in SQL, as the end-user users table is by ensureAuthUsersTable:
    // production has it, the registry does not. A *_jobs table gets endpoints.
    await ddl(`CREATE TABLE ${T(schema, 'sql_jobs')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES ${T(schema, 'users')}(id), status text, payload text)`)
    expect(await prisma.table.count({ where: { projectId, name: 'sql_jobs' } })).toBe(0)
    const r = await call('generate_api', { tableName: 'sql_jobs' })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    const shown = await listed(r.body.approval.id)
    expect(shown.card!.prose).toContain("sql_jobs is not yet in Backenly's list of this project's tables: approving adds it there")
    const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: r.body.approval.id } })
    const pins = (request.toolArgs as any).approvedEndpoints as string[]
    expect(pins.length).toBeGreaterThan(0)

    expect(await approve(request.id)).toMatchObject({ ok: true, status: 'executed' })
    // create_table used to run on it first: its updatedAt trigger, and the
    // rules inferred from user_id.
    expect(await policies(schema, 'sql_jobs')).toEqual([])
    expect(await triggers(schema, 'sql_jobs')).toEqual([])
    expect(await prisma.table.count({ where: { projectId, name: 'sql_jobs' } })).toBe(1)
    for (const p of pins) {
      const [name, code] = p.split(':')
      expect(sha((await prisma.aiFunction.findFirstOrThrow({ where: { projectId, name } })).generatedCode)).toBe(code)
    }
  }, 240_000)

  it('an agent\'s call that registers no endpoint runs at once, records the table, and adds no rule or trigger', async () => {
    await ddl(`CREATE TABLE ${T(schema, 'loose_notes')} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES ${T(schema, 'users')}(id), body text)`)
    try {
      const before = await pending()
      const r = await call('generate_api', { tableName: 'loose_notes' })
      expect(r.body).toMatchObject({ ok: true })
      expect(r.body.status).toBeUndefined()
      expect(await pending()).toBe(before)
      expect(await policies(schema, 'loose_notes')).toEqual([])
      expect(await triggers(schema, 'loose_notes')).toEqual([])
      expect(await prisma.table.count({ where: { projectId, name: 'loose_notes' } })).toBe(1)
    } finally {
      await ddl(`DROP TABLE IF EXISTS ${T(schema, 'loose_notes')}`)
      await prisma.table.deleteMany({ where: { projectId, name: 'loose_notes' } })
    }
  }, 120_000)
})

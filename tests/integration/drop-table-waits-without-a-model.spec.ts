/**
 * AN AGENT ASKS FOR A TABLE DROP WITHOUT A MODEL IN BETWEEN
 * =========================================================
 * Production QA (2026-11-27, report 98): the agent's one backend_chat request,
 * which queued a single table drop for approval, took the account's AI credits
 * from 635 to 692. That is 29% of a Free month, for a request no model needed
 * to read: apply_migration refused DROP TABLE and sent the agent to
 * backend_chat, which is a model turn.
 *
 * `DROP TABLE <name>` sent to apply_migration on its own is now queued for a
 * person by the route itself, as the exact call backend_chat queues
 * (drop_table { tableName }):
 *
 *   nothing runs and no model is called until a person approves
 *   approving drops the table as one governed change that keeps its rows, and
 *   restoring the change brings them back
 *   a table that is not there is answered at once, and nothing is queued
 *   a drop written wrongly, or among a migration's other statements, is
 *   refused in words that say what to send
 *   protected production queues it too: a drop that waits for a person is what
 *   protection asks for
 *
 * The real MCP route with a real key, the real approval and ledger, a real
 * database. The model provider is one that fails if it is ever called.
 */

jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'BUILDER', logRetentionDays: 7 }) }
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
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'
import { decideApproval } from '@/lib/mcp/approvals'
import { forgetProtection } from '@/lib/branches/protection'
import { withChangeAttribution } from '@/lib/changes/attribution'
import { applyMigrationToMain } from '@/lib/mcp/apply-migration'
import { previewRecovery, recoverChange } from '@/lib/changes/recovery'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { setProviderForTests } from '@/lib/ai/llm'
import { scriptedProvider, type ScriptedProvider } from '@/lib/ai/llm/providers/scripted'

let ownerId: string
let projectId: string
let mainSchema: string
let mcpKey: string
let readOnlyKey: string
let model: ScriptedProvider

const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

async function call(tool: string, args: Record<string, unknown> = {}, key = mcpKey) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

/** A person's own migration on main, as the dashboard runs it. */
async function migrated(sql: string): Promise<void> {
  const out = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
    applyMigrationToMain(projectId, ownerId, sql, { agentSurface: false, workspaceSchema: mainSchema }),
  )
  if (!out.ok) throw new Error(`"${sql}" did not apply: ${JSON.stringify(out)}`)
}

async function tableExists(name: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`, mainSchema, name,
  )
  return rows[0].n === 1
}
const reviewBodies = async () =>
  (await prisma.$queryRawUnsafe<Array<{ body: string }>>(`SELECT body FROM "${mainSchema}"."reviews" ORDER BY body`)).map((r) => r.body)
const pendingRequests = () => prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })
const changes = () => prisma.backendChange.count({ where: { projectId } })

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  // Any call to a model fails the test that made it.
  model = scriptedProvider([])
  setProviderForTests(model)

  ownerId = (await prisma.user.create({
    data: { email: `drop-table-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' },
  })).id
  const project = await createProvisionedProject({ name: 'drop-table-waits-without-a-model', userId: ownerId })
  projectId = project.id
  mainSchema = project.postgresSchema
  // An unprotected production, where an agent's migration runs on main. The
  // last describe turns protection on.
  await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: false } })
  forgetProtection(projectId)

  const mint = async (readOnly: boolean) => {
    const raw = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
    await prisma.apiKey.create({
      data: {
        name: readOnly ? 'agent (read-only)' : 'agent', keyPrefix: raw.slice(0, 12), keyHash: hashApiKey(raw),
        userId: ownerId, projectId, scope: 'mcp', mcpReadOnly: readOnly, permissions: [], capabilities: [],
      },
    })
    return raw
  }
  mcpKey = await mint(false)
  readOnlyKey = await mint(true)

  await migrated('CREATE TABLE reviews (body text); CREATE TABLE products (title text)')
  await prisma.$executeRawUnsafe(`INSERT INTO "${mainSchema}"."reviews" (body) VALUES ('good'), ('fine'), ('poor')`)
}, 240_000)

afterAll(async () => {
  setProviderForTests(null)
  await prisma.agentApprovalRequest.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(
    `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`,
  ).catch(() => [])
  for (const v of vaults) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (mainSchema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${mainSchema}" CASCADE`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool()
  process.env.BACKENLY_EDITION = originalEdition
  process.env.ENGINE_MODE = originalEngineMode
}, 120_000)

describe('what is not a request for a drop', () => {
  it('answers a table that is not there at once, and queues nothing', async () => {
    const missing = await call('apply_migration', { sql: 'DROP TABLE ghosts' })
    expect(missing.status).toBe(400)
    expect(missing.body).toMatchObject({ ok: false, code: 'TABLE_NOT_FOUND', applied: [] })
    expect(missing.body.error).toBe('There is no table "ghosts" in this project. Nothing was changed, and nothing waits for approval.')

    const ifExists = await call('apply_migration', { sql: 'DROP TABLE IF EXISTS ghosts;' })
    expect(ifExists.status).toBe(200)
    expect(ifExists.body).toMatchObject({ ok: true, applied: [] })
    expect(ifExists.body.status).toBeUndefined()
    expect(await pendingRequests()).toBe(0)
  }, 60_000)

  it.each([
    ['more than one table', 'DROP TABLE reviews, products', 'BAD_STATEMENT'],
    ['CASCADE', 'DROP TABLE reviews CASCADE', 'UNSUPPORTED_STATEMENT'],
    ['a schema-qualified name', `DROP TABLE public.reviews`, 'QUALIFIED_NAME'],
  ])('refuses a drop written with %s', async (_what, sql, code) => {
    const r = await call('apply_migration', { sql })
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ ok: false, code, applied: [] })
    expect(await pendingRequests()).toBe(0)
    expect(await tableExists('reviews')).toBe(true)
  }, 60_000)

  it('refuses a drop among a migration’s other statements, and says to send it on its own', async () => {
    const before = await changes()
    const r = await call('apply_migration', { sql: 'CREATE TABLE never_made (x text);\nDROP TABLE products' })
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ ok: false, code: 'DESTRUCTIVE_REFUSED', applied: [] })
    expect(r.body.hint).toContain('Send DROP TABLE <name> to apply_migration on its own')
    expect(r.body.hint).toContain('without using AI credits')
    expect(await tableExists('never_made')).toBe(false)
    expect(await tableExists('products')).toBe(true)
    expect(await changes()).toBe(before)
    expect(await pendingRequests()).toBe(0)
  }, 60_000)

  it('refuses a read-only key, and queues nothing', async () => {
    const r = await call('apply_migration', { sql: 'DROP TABLE reviews' }, readOnlyKey)
    expect(r.status).toBe(403)
    expect(await pendingRequests()).toBe(0)
  }, 60_000)

  it('still sends TRUNCATE to backend_chat: only a table drop has this door', async () => {
    const r = await call('apply_migration', { sql: 'TRUNCATE reviews' })
    expect(r.body).toMatchObject({ ok: false, code: 'DESTRUCTIVE_REFUSED' })
    expect(r.body.hint).toContain('backend_chat')
    expect(await reviewBodies()).toEqual(['fine', 'good', 'poor'])
  }, 60_000)
})

describe('DROP TABLE on its own', () => {
  let approvalId = ''

  it('is queued for a person as the exact call, with nothing changed and no model called', async () => {
    const before = await changes()
    const r = await call('apply_migration', { sql: 'DROP TABLE reviews;' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({
      ok: true,
      status: 'awaiting_approval',
      needsUser: true,
      data: { tableName: 'reviews', rowCount: 3, reversible: true },
      approval: { status: 'pending' },
    })
    expect(r.body.summary).toContain('needs a person\'s approval')
    expect(r.body.summary).toContain('It holds 3 rows.')
    expect(r.body.summary).toContain('No AI credits were used.')
    approvalId = r.body.approval.id

    const request = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } })
    expect(request).toMatchObject({ tool: 'drop_table', toolArgs: { tableName: 'reviews' }, status: 'pending' })

    expect(await tableExists('reviews')).toBe(true)
    expect(await reviewBodies()).toEqual(['fine', 'good', 'poor'])
    expect(await changes()).toBe(before)
    expect(model.calls).toHaveLength(0)
    expect(await prisma.userAiUsage.aggregate({ where: { userId: ownerId }, _sum: { tokenCount: true } })).toMatchObject({ _sum: { tokenCount: null } })
  }, 120_000)

  it('is what check_approval reports as waiting', async () => {
    const r = await call('check_approval', { id: approvalId })
    expect(r.body).toMatchObject({ ok: true, needsUser: true, data: { status: 'pending' } })
  }, 60_000)

  it('runs when a person approves: the table goes, its rows are kept, and restoring brings them back', async () => {
    const decided = await decideApproval({ projectId, approvalId, approverUserId: ownerId, decision: 'approve' })
    expect(decided).toMatchObject({ ok: true, status: 'executed' })
    expect(await tableExists('reviews')).toBe(false)

    const change = await prisma.backendChange.findFirstOrThrow({ where: { projectId }, orderBy: { seq: 'desc' } })
    expect(change).toMatchObject({ source: 'approval', actorUserId: ownerId })
    expect(change.title).toBe('DROP_TABLE reviews')

    const preview = (await previewRecovery(projectId, change.id))!
    const restored = await recoverChange(projectId, change.id, { mode: 'manual', actorUserId: ownerId, acknowledged: preview.acknowledgement ?? null })
    expect(restored).toMatchObject({ ok: true, status: 'restored' })
    expect(await reviewBodies()).toEqual(['fine', 'good', 'poor'])
    expect(model.calls).toHaveLength(0)
  }, 240_000)

  it("an agent's request to undo the drop says what comes back, and so does the answer once a person approves it", async () => {
    const drop = await call('apply_migration', { sql: 'drop table reviews' })
    expect(drop.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    expect(await decideApproval({ projectId, approvalId: drop.body.approval.id, approverUserId: ownerId, decision: 'approve' }))
      .toMatchObject({ ok: true, status: 'executed' })
    const dropped = await prisma.backendChange.findFirstOrThrow({ where: { projectId }, orderBy: { seq: 'desc' } })

    // The card measures the restore before a person sees it (Hack Hour
    // rehearsal, 2026-12-10: it said only "No data written since would be
    // affected", and its sentence ran on into "affected. needs a human's").
    const asked = await call('deploy', { action: 'revert_change', changeId: dropped.id })
    expect(asked.body).toMatchObject({ ok: true, status: 'awaiting_approval' })
    expect(asked.body.summary).toBe(
      `Restore the state before change #${dropped.seq}: Dropped table reviews. It brings back reviews with its 3 rows. ` +
      `No data written since would be affected. It needs a human's approval and is waiting on the project's Autonomy page. Nothing has changed yet.`,
    )

    const decided = await decideApproval({ projectId, approvalId: asked.body.approval.id, approverUserId: ownerId, decision: 'approve' })
    expect(decided).toMatchObject({ ok: true, status: 'executed' })
    expect(decided.resultSummary).toMatch(/^Restored the state before this change, and verified it \(recorded as #\d+\)\. It brought back reviews with its 3 rows\.$/)
    expect(await reviewBodies()).toEqual(['fine', 'good', 'poor'])
    expect(model.calls).toHaveLength(0)
  }, 240_000)

  it('changes nothing when a person rejects it', async () => {
    const r = await call('apply_migration', { sql: 'drop table if exists products' })
    expect(r.body).toMatchObject({ ok: true, status: 'awaiting_approval', data: { tableName: 'products' } })
    const decided = await decideApproval({ projectId, approvalId: r.body.approval.id, approverUserId: ownerId, decision: 'reject' })
    expect(decided.status).toBe('rejected')
    expect(await tableExists('products')).toBe(true)
  }, 120_000)
})

describe('on a protected production', () => {
  beforeAll(async () => {
    await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: true } })
    forgetProtection(projectId)
  }, 60_000)
  afterAll(async () => {
    await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: false } })
    forgetProtection(projectId)
  }, 60_000)

  it('queues the drop for a person too, while a migration is still sent to a branch', async () => {
    const drop = await call('apply_migration', { sql: 'DROP TABLE products' })
    expect(drop.status).toBe(200)
    expect(drop.body).toMatchObject({ ok: true, status: 'awaiting_approval', data: { tableName: 'products' } })
    expect(await tableExists('products')).toBe(true)

    const migration = await call('apply_migration', { sql: 'ALTER TABLE products ADD COLUMN price integer' })
    expect(migration.status).toBe(403)
    expect(migration.body.code).toBe('BRANCH_REQUIRED')
  }, 120_000)
})

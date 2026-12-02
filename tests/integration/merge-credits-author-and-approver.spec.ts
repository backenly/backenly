/**
 * A MERGE CREDITS WHO WROTE IT AND WHO MERGED IT, AGAINST A REAL DATABASE
 * ======================================================================
 *
 * Field report P9: a coding agent, connected over MCP with a teammate's key
 * "MCP Key", built a table on a preview branch, and a person approved and
 * merged it. `deploy changes` listed the merge as "Created table … · <the
 * person>", naming neither the branch nor the key, so a team reading History
 * could not tell who wrote a change from who approved it. Pinned here:
 *
 *   (a) two agent keys build on a branch (a migration with one, row security
 *       staged with the other), and a different person merges it: the change
 *       keeps that person as its actor and records the branch and both keys,
 *       each with the person it belongs to, and History, its details and
 *       deploy { action: "changes" } say all of it; a person approving an
 *       agent's merge request is credited as approving that request, apart
 *       from the key that wrote the branch; a key revoked after the merge is
 *       still named, and said to be revoked, and one revoked before it is an
 *       agent of its person's, with no name invented; two of one person's
 *       keys with the same name are told apart by their prefixes;
 *   (b) a person builds a branch with no agent and merges it: they are its
 *       only author; backend_chat building on a branch logs its migrations
 *       with its agent key, the turn's or the request's;
 *   (c) a migration logged before keys were recorded names only its person,
 *       and reads as that person or an agent of theirs, never as either; a
 *       merge recorded before Backenly recorded authors names its branch and
 *       says who wrote it was not recorded;
 *   (d) a change that is not a merge reads exactly as before and records no
 *       authorship: not a recovery opened inside a merge, and not a later
 *       change opened in the same request;
 *   and the guard keeps authorship as it was written: none is added to a
 *   change afterwards, and a merge's is never rewritten.
 *
 * The person who merges is not the project's owner. A checkout without the
 * Cloud overlay has no organizations to make them its ADMIN, which the merge
 * route checks before it runs the engine, so the engine is run as them here,
 * as that route runs it. Only PostgREST's schema registry is stubbed: it is a
 * list in an external service's configuration, absent from a test database.
 * Every schema, table, key, log row, staged step, change record and approval
 * here is real.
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
import { BuildBranch } from '@/lib/branches/build-branch'
import { createBranch, discardBranch, mergeBranch } from '@/lib/branches/engine'
import { applyBranchMigration } from '@/lib/branches/migrate'
import { forgetProtection } from '@/lib/branches/protection'
import { withChangeAttribution, withGovernedChange } from '@/lib/changes/ledger'
import { getChange, listChanges } from '@/lib/changes/history'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { decideApproval } from '@/lib/mcp/approvals'
import { installChangeLedgerGuard } from '../helpers/change-ledger-guard'

/** Owns the project, and the agents' keys. */
let linId: string
/** Merges, and approves. */
let adaId: string
let projectId: string
let schema: string
let mcpKey: Issued
let claudeKey: Issued

interface Issued {
  raw: string
  id: string
  /** What Connect lists it by. */
  prefix: string
}

const LIN = 'Lin Builder'
const ADA = 'Ada Reviewer'
const MCP_KEY = "MCP Key (Lin Builder's agent)"
const CLAUDE = "Claude Code (Lin Builder's agent)"

const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

const OWNER = "owner_id::text = backenly_jwt_claim('sub')"

/** An agent key of Lin's for this project, as Connect issues one (app/api/projects/[id]/mcp/keys). */
async function issue(name: string): Promise<Issued> {
  const raw = `mcp_live_${crypto.randomBytes(32).toString('hex')}`
  const prefix = raw.slice(0, 16)
  const row = await prisma.apiKey.create({
    data: {
      name, keyPrefix: prefix, keyHash: hashApiKey(raw), keyType: 'mcp',
      userId: linId, projectId, scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })
  return { raw, id: row.id, prefix }
}

async function call(key: Issued, tool: string, args: Record<string, unknown> = {}) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key.raw },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

async function newBranch(name: string) {
  const made = await createBranch(projectId, linId, name)
  if (!made.ok) throw new Error(`createBranch failed: ${(made as any).error}`)
  return (made as any).branch as { id: string; name: string; schemaName: string }
}

/** Build on a branch the way a coding agent does: apply_migration { branchId } with its key. */
async function build(key: Issued, branchId: string, sql: string) {
  const built = await call(key, 'apply_migration', { branchId, sql })
  if (built.status !== 200) throw new Error(`apply_migration on the branch failed: ${JSON.stringify(built.body)}`)
}

/**
 * Close a branch a test leaves open, and say so if it does not close: a
 * project has at most five active branches (MAX_ACTIVE_BRANCHES), so one left
 * open is the next test's "Branch limit reached". A merged branch is closed.
 */
async function closeIfOpen(id: string | undefined): Promise<void> {
  if (!id) return
  const row = await prisma.workspaceBranch.findUnique({ where: { id }, select: { status: true } })
  if (row?.status !== 'active') return
  expect(await discardBranch(projectId, linId, id)).toEqual({ ok: true })
  expect((await prisma.workspaceBranch.findUniqueOrThrow({ where: { id } })).status).toBe('discarded')
}

/** A person's merge in the dashboard: the route, once it has checked they may, runs the engine as them. */
function mergeAs(userId: string, branchId: string) {
  return withChangeAttribution({ source: 'dashboard', actorUserId: userId }, () => mergeBranch(projectId, userId, branchId)) as Promise<any>
}

/** The change as History lists it. */
async function listed(changeId: string) {
  const { changes } = await listChanges(projectId, { limit: 100 })
  const entry = changes.find((c) => c.id === changeId)
  if (!entry) throw new Error(`change ${changeId} is not in the history`)
  return entry
}

/** The change that added `table` to production. */
async function changeThatAdded(table: string) {
  const rows = await prisma.backendChange.findMany({ where: { projectId, kind: 'change' }, orderBy: { seq: 'desc' } })
  const found = rows.find((r) => ((r.footprint as any[] | null) ?? []).some((c) => !c.object && c.kind === 'added' && c.after === table))
  if (!found) throw new Error(`no change added ${table}`)
  return found
}

/** What an agent reads: deploy { action: "changes" }, its line for the change and its entry. */
async function agentReads(changeId: string) {
  const r = await call(claudeKey, 'deploy', { action: 'changes', limit: 50 })
  expect(r.status).toBe(200)
  const entry = (r.body.data.changes as any[]).find((c) => c.changeId === changeId)
  const line = String(r.body.summary).split('\n').find((l) => l.includes(`(${changeId})`))
  if (!entry || !line) throw new Error(`change ${changeId} is not in deploy changes: ${r.body.summary}`)
  return { entry, line }
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  // jest.setup.js points the executor at an in-memory graph that skips DDL;
  // the replay onto main must run the kernel as the product does.
  process.env.ENGINE_MODE = 'runtime'
  await installChangeLedgerGuard()
  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$`)

  const tag = crypto.randomBytes(6).toString('hex')
  linId = (await prisma.user.create({ data: { email: `merge-credit-lin-${tag}@example.test`, password: 'not-a-real-hash', name: LIN } })).id
  adaId = (await prisma.user.create({ data: { email: `merge-credit-ada-${tag}@example.test`, password: 'not-a-real-hash', name: ADA } })).id
  const project = await createProvisionedProject({ name: 'merge-credits', userId: linId })
  projectId = project.id
  schema = project.postgresSchema

  mcpKey = await issue('MCP Key')
  claudeKey = await issue('Claude Code')

  // Production's starting point, built by a person in the dashboard.
  const made = await withChangeAttribution({ source: 'dashboard', actorUserId: linId }, () =>
    dispatchTool('create_table', {
      tableName: 'items',
      columns: [{ name: 'owner_id', type: 'uuid' }, { name: 'title', type: 'text' }],
    }, { projectId, userId: linId, createdThisTurn: new Set<string>() }))
  if (!made.ok) throw new Error(`setup create_table failed: ${made.summary}`)
}, 180_000)

afterAll(async () => {
  const branches = await prisma.workspaceBranch.findMany({ where: { projectId }, select: { schemaName: true } }).catch(() => [])
  for (const b of branches) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${b.schemaName}" CASCADE`).catch(() => {})
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`).catch(() => [])
  for (const v of vaults) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  // The guard allows deleting a project's changes only once the project is gone.
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  for (const id of [linId, adaId]) if (id) await prisma.user.delete({ where: { id } }).catch(() => {})
  await closeChangeLockPool()
  forgetProtection()
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 180_000)

// ── (a) agents' keys build, another person merges ────────────────────────────

describe('(a) a branch two agent keys built, merged by a different person', () => {
  const CREDIT = `${ADA}, merging branch owner-availability-blocks, written by ${MCP_KEY} and ${CLAUDE}`
  let branch: { id: string; name: string; schemaName: string }
  let merged: any

  beforeAll(async () => {
    branch = await newBranch('owner-availability-blocks')
    // Through the MCP route, which is what records the key on the log: the
    // request runs as its agent's key (POST's withChangeAttribution).
    await build(mcpKey, branch.id, 'CREATE TABLE availability_blocks (owner_id uuid, starts_on date NOT NULL, ends_on date NOT NULL)')
    const ruled = await call(claudeKey, 'set_rls', {
      tableName: 'availability_blocks',
      select: { using: 'true' },
      insert: { check: OWNER },
      update: { using: OWNER, check: OWNER },
      delete: { using: OWNER },
      branchId: branch.id,
    })
    if (ruled.status !== 200 || !ruled.body.ok) throw new Error(`set_rls on the branch failed: ${JSON.stringify(ruled.body)}`)
    merged = await mergeAs(adaId, branch.id)
  }, 240_000)

  afterAll(async () => {
    await closeIfOpen(branch?.id)
  })

  it('logged the migration with the key that applied it, and the staged step with its own', async () => {
    const log = await prisma.workspaceBranchMigration.findMany({ where: { branchId: branch.id }, orderBy: { seq: 'asc' } })
    expect(log.map((m) => ({ appliedBy: m.appliedBy, apiKeyId: m.apiKeyId, keyRecorded: m.keyRecorded }))).toEqual([
      { appliedBy: linId, apiKeyId: mcpKey.id, keyRecorded: true },
    ])
    const steps = await prisma.workspaceBranchStep.findMany({ where: { branchId: branch.id } })
    expect(steps.map((s) => ({ stagedBy: s.stagedBy, apiKeyId: s.apiKeyId }))).toEqual([{ stagedBy: linId, apiKeyId: claudeKey.id }])
  })

  it('merged, as one change run as the person who merged it', async () => {
    expect(merged).toMatchObject({ ok: true, branch: 'owner-availability-blocks', fullyMerged: true })
    const r = await prisma.backendChange.findUniqueOrThrow({ where: { id: merged.change.id } })
    expect(r).toMatchObject({
      source: 'branch_merge',
      actorUserId: adaId,
      apiKeyId: null,
      title: 'Merge branch "owner-availability-blocks" (1 statement, 1 row-security step)',
    })
  })

  it('records the branch and each key that wrote on it, with its name and prefix and the person it belongs to, in the order they wrote', async () => {
    const r = await prisma.backendChange.findUniqueOrThrow({ where: { id: merged.change.id } })
    expect(r.authorship).toEqual({
      branch: { id: branch.id, name: 'owner-availability-blocks' },
      authors: [
        { userId: linId, via: 'agent', apiKeyId: mcpKey.id, keyLabel: 'MCP Key', keyPrefix: mcpKey.prefix },
        { userId: linId, via: 'agent', apiKeyId: claudeKey.id, keyLabel: 'Claude Code', keyPrefix: claudeKey.prefix },
      ],
    })
  })

  it('History keeps the person who merged it as the actor, and names who wrote it and the branch apart', async () => {
    const entry = await listed(merged.change.id)
    expect(entry.actor).toEqual({ type: 'person', label: ADA, userId: adaId, apiKeyId: null })
    expect(entry.merge).toEqual({
      branch: 'owner-availability-blocks',
      authors: [
        { type: 'agent', label: MCP_KEY, userId: linId, apiKeyId: mcpKey.id },
        { type: 'agent', label: CLAUDE, userId: linId, apiKeyId: claudeKey.id },
      ],
      authorsRecorded: true,
      credit: CREDIT,
    })
    // The details say the same.
    expect((await getChange(projectId, merged.change.id))!.merge).toEqual(entry.merge)
  })

  it('deploy { action: "changes" } says it too: who merged it, the branch and who wrote it', async () => {
    const { entry, line } = await agentReads(merged.change.id)
    expect(entry).toMatchObject({
      actor: ADA,
      merge: { branch: 'owner-availability-blocks', writtenBy: [MCP_KEY, CLAUDE], authorsRecorded: true, credit: CREDIT },
    })
    expect(line).toContain(` · ${CREDIT} · ${entry.createdAt}`)
  }, 60_000)

  it('keeps the authorship as it was written: the guard refuses a rewrite', async () => {
    await expect(
      prisma.backendChange.update({ where: { id: merged.change.id }, data: { authorship: { branch: { id: branch.id, name: 'forged' }, authors: [] } } }),
    ).rejects.toThrow(/identity and attribution/)
    await expect(prisma.$executeRawUnsafe(`UPDATE backend_changes SET authorship = NULL WHERE id = $1`, merged.change.id)).rejects.toThrow(/identity and attribution/)
  })
})

// ── (a) an agent's merge request, approved by a person ───────────────────────

describe('(a) an agent\'s merge request, approved by a different person', () => {
  let branch: { id: string; name: string; schemaName: string }
  let decided: Awaited<ReturnType<typeof decideApproval>>

  beforeAll(async () => {
    branch = await newBranch('booking-holds')
    await build(mcpKey, branch.id, 'CREATE TABLE booking_holds (starts_at timestamptz NOT NULL)')
    // Asked for by the other key, which wrote nothing on the branch.
    const parked = await call(claudeKey, 'branch', { action: 'merge', branchId: branch.id })
    if (!parked.body.ok || parked.body.status !== 'awaiting_approval') throw new Error(`merge request failed: ${JSON.stringify(parked.body)}`)
    decided = await decideApproval({ projectId, approvalId: parked.body.approval.id, approverUserId: adaId, decision: 'approve' })
  }, 240_000)

  afterAll(async () => {
    await closeIfOpen(branch?.id)
  })

  it('credits the person approving the request, whose request it was, and the key that wrote the branch, apart', async () => {
    expect(decided).toMatchObject({ ok: true, status: 'executed' })
    const r = await prisma.backendChange.findFirstOrThrow({ where: { projectId, title: 'Merge branch "booking-holds" (1 statement)' } })
    expect(r).toMatchObject({ source: 'branch_merge', actorUserId: adaId, apiKeyId: claudeKey.id })
    expect(r.authorship).toEqual({
      branch: { id: branch.id, name: 'booking-holds' },
      authors: [{ userId: linId, via: 'agent', apiKeyId: mcpKey.id, keyLabel: 'MCP Key', keyPrefix: mcpKey.prefix }],
    })

    const entry = await listed(r.id)
    // The actor reads as it always has.
    expect(entry.actor.label).toBe(`${ADA}, approving Claude Code's request`)
    expect(entry.merge).toMatchObject({
      branch: 'booking-holds',
      authors: [{ type: 'agent', label: MCP_KEY, userId: linId, apiKeyId: mcpKey.id }],
      credit: `${ADA}, approving Claude Code's request to merge branch booking-holds, written by ${MCP_KEY}`,
    })
    const { line } = await agentReads(r.id)
    expect(line).toContain(` · ${ADA}, approving Claude Code's request to merge branch booking-holds, written by ${MCP_KEY} · `)
  }, 120_000)
})

// ── (a) a key revoked before the merge ───────────────────────────────────────

describe('(a) a key revoked before the merge it wrote for', () => {
  let branch: { id: string; name: string; schemaName: string }

  afterAll(async () => {
    await closeIfOpen(branch?.id)
  })

  it('is an agent of its person\'s, its key revoked, and no name is invented for it', async () => {
    const old = await issue('Old Key')
    branch = await newBranch('gate-codes')
    await build(old, branch.id, 'CREATE TABLE gate_codes (code text NOT NULL)')
    // Revoking a key deletes its row (app/api/projects/[id]/mcp/keys/[keyId]).
    await prisma.apiKey.delete({ where: { id: old.id } })
    const merged = await mergeAs(adaId, branch.id)
    expect(merged).toMatchObject({ ok: true, fullyMerged: true })

    const r = await prisma.backendChange.findUniqueOrThrow({ where: { id: merged.change.id } })
    expect(r.authorship).toEqual({ branch: { id: branch.id, name: 'gate-codes' }, authors: [{ userId: linId, via: 'agent', apiKeyId: old.id }] })
    const said = "an agent of Lin Builder's (key since revoked)"
    const entry = await listed(merged.change.id)
    expect(entry.merge).toEqual({
      branch: 'gate-codes',
      authors: [{ type: 'agent', label: said, userId: linId, apiKeyId: old.id }],
      authorsRecorded: true,
      credit: `${ADA}, merging branch gate-codes, written by ${said}`,
    })
  }, 180_000)
})

// ── (a) two keys of one person with the same name ────────────────────────────

describe('(a) two of one person\'s keys with the same name', () => {
  let branch: { id: string; name: string; schemaName: string }

  afterAll(async () => {
    await closeIfOpen(branch?.id)
  })

  it('are told apart in the credit by the prefix Connect lists each key by', async () => {
    const one = await issue('MCP Key')
    const two = await issue('MCP Key')
    branch = await newBranch('twin-keys')
    await build(one, branch.id, 'CREATE TABLE twin_a (a text)')
    await build(two, branch.id, 'CREATE TABLE twin_b (b text)')
    const merged = await mergeAs(adaId, branch.id)
    expect(merged).toMatchObject({ ok: true, fullyMerged: true })

    const first = `MCP Key (Lin Builder's agent, ${one.prefix}…)`
    const second = `MCP Key (Lin Builder's agent, ${two.prefix}…)`
    const entry = await listed(merged.change.id)
    expect(entry.merge!.authors.map((a) => a.label)).toEqual([first, second])
    expect(entry.merge!.credit).toBe(`${ADA}, merging branch twin-keys, written by ${first} and ${second}`)
  }, 180_000)
})

// ── (b) a person builds and merges their own branch ──────────────────────────

describe('(b) a branch a person built with no agent, merged by the same person', () => {
  let branch: { id: string; name: string; schemaName: string }
  let merged: any

  beforeAll(async () => {
    branch = await newBranch('trip-notes')
    // Applied by the person, outside any agent's request.
    const built = await applyBranchMigration(projectId, branch.id, 'CREATE TABLE trip_notes (body text NOT NULL)', linId)
    if (!built.ok) throw new Error(`applyBranchMigration failed: ${JSON.stringify(built)}`)
    merged = await mergeAs(linId, branch.id)
  }, 180_000)

  afterAll(async () => {
    await closeIfOpen(branch?.id)
  })

  it('logged the migration as the person\'s, with no key', async () => {
    const log = await prisma.workspaceBranchMigration.findMany({ where: { branchId: branch.id } })
    expect(log.map((m) => ({ appliedBy: m.appliedBy, apiKeyId: m.apiKeyId, keyRecorded: m.keyRecorded }))).toEqual([
      { appliedBy: linId, apiKeyId: null, keyRecorded: true },
    ])
  })

  it('names the person as its only author, and as who merged it', async () => {
    expect(merged).toMatchObject({ ok: true, fullyMerged: true })
    const r = await prisma.backendChange.findUniqueOrThrow({ where: { id: merged.change.id } })
    expect(r.authorship).toEqual({ branch: { id: branch.id, name: 'trip-notes' }, authors: [{ userId: linId, via: 'person' }] })

    const entry = await listed(merged.change.id)
    expect(entry.actor).toEqual({ type: 'person', label: LIN, userId: linId, apiKeyId: null })
    expect(entry.merge).toEqual({
      branch: 'trip-notes',
      authors: [{ type: 'person', label: LIN, userId: linId, apiKeyId: null }],
      authorsRecorded: true,
      credit: `${LIN}, merging branch trip-notes, written by ${LIN}`,
    })
    const { entry: read } = await agentReads(merged.change.id)
    expect(read).toMatchObject({ actor: LIN, merge: { branch: 'trip-notes', writtenBy: [LIN], authorsRecorded: true } })
  }, 60_000)
})

// ── (b) backend_chat building on a branch ────────────────────────────────────

describe('(b) backend_chat building on a preview branch', () => {
  const branchIds = new Set<string>()

  afterAll(async () => {
    for (const id of branchIds) await closeIfOpen(id)
  })

  it('logs each migration with its agent key: the turn\'s, or the one its request came with', async () => {
    const told = new BuildBranch(projectId, linId, 'chat notes', mcpKey.id)
    const first = await told.apply('create_table', { tableName: 'chat_notes', columns: [{ name: 'body', type: 'text' }] })
    if ((first.data as any)?.branch?.id) branchIds.add((first.data as any).branch.id)
    expect(first.ok).toBe(true)

    // A turn not told its key: the request's attribution has it.
    const untold = new BuildBranch(projectId, linId, 'chat tags')
    const second = await withChangeAttribution({ source: 'agent_chat', actorUserId: linId, apiKeyId: claudeKey.id }, () =>
      untold.apply('create_table', { tableName: 'chat_tags', columns: [{ name: 'tag', type: 'text' }] }))
    if ((second.data as any)?.branch?.id) branchIds.add((second.data as any).branch.id)
    expect(second.ok).toBe(true)

    const log = await prisma.workspaceBranchMigration.findMany({ where: { branchId: { in: [...branchIds] } }, orderBy: { appliedAt: 'asc' } })
    const keyOf = (table: string) => {
      const row = log.find((m) => (m.statements as string[]).some((s) => s.includes(table)))
      return row ? { appliedBy: row.appliedBy, apiKeyId: row.apiKeyId, keyRecorded: row.keyRecorded } : null
    }
    expect(keyOf('chat_notes')).toEqual({ appliedBy: linId, apiKeyId: mcpKey.id, keyRecorded: true })
    expect(keyOf('chat_tags')).toEqual({ appliedBy: linId, apiKeyId: claudeKey.id, keyRecorded: true })
  }, 180_000)

  it('logs a migration the dispatcher builds on the turn\'s branch with the key it was given for the call', async () => {
    // On a protected production an agent's create_table is built on the
    // turn's branch (dispatchTool's buildOnBranch). Neither the turn nor the
    // request's attribution knows the key here: only the dispatcher does.
    const turn = new BuildBranch(projectId, linId, 'chat pins')
    const built = await dispatchTool('create_table', { tableName: 'chat_pins', columns: [{ name: 'pin', type: 'text' }] }, {
      projectId, userId: linId, apiKeyId: claudeKey.id, agentSurface: true, buildBranch: turn, createdThisTurn: new Set<string>(),
    } as any)
    const branchId = (built.data as any)?.branch?.id as string | undefined
    if (branchId) branchIds.add(branchId)
    expect(built.ok).toBe(true)
    const log = await prisma.workspaceBranchMigration.findMany({ where: { branchId } })
    const row = log.find((m) => (m.statements as string[]).some((s) => s.includes('chat_pins')))
    expect(row && { appliedBy: row.appliedBy, apiKeyId: row.apiKeyId, keyRecorded: row.keyRecorded }).toEqual({ appliedBy: linId, apiKeyId: claudeKey.id, keyRecorded: true })
  }, 180_000)
})

// ── (c) a migration logged before keys were recorded ─────────────────────────

describe('(c) a branch migration logged before keys were recorded', () => {
  let branch: { id: string; name: string; schemaName: string }
  let merged: any

  beforeAll(async () => {
    branch = await newBranch('packing-lists')
    // Written as the release before this one wrote it: with the columns it
    // knew, so the new ones take their defaults, as every older row did.
    await prisma.$executeRawUnsafe(
      `INSERT INTO "workspace_branch_migrations" ("id", "branchId", "seq", "statements", "appliedBy") VALUES ($1, $2, 1, $3::jsonb, $4)`,
      crypto.randomUUID(),
      branch.id,
      JSON.stringify(['CREATE TABLE packing_lists (item text NOT NULL)']),
      linId,
    )
    merged = await mergeAs(adaId, branch.id)
  }, 180_000)

  afterAll(async () => {
    await closeIfOpen(branch?.id)
  })

  it('has no key on the row, and says the key was not recorded', async () => {
    const [row] = await prisma.workspaceBranchMigration.findMany({ where: { branchId: branch.id } })
    expect({ apiKeyId: row.apiKeyId, keyRecorded: row.keyRecorded }).toEqual({ apiKeyId: null, keyRecorded: false })
  })

  it('names the person it was written on the authority of, as that person or an agent of theirs, never as either', async () => {
    expect(merged).toMatchObject({ ok: true, applied: ['Applied to production: CREATE TABLE packing_lists (item text NOT NULL)'] })
    const r = await prisma.backendChange.findUniqueOrThrow({ where: { id: merged.change.id } })
    expect(r.authorship).toEqual({ branch: { id: branch.id, name: 'packing-lists' }, authors: [{ userId: linId, via: 'unrecorded' }] })

    const said = `${LIN} or an agent of ${LIN}'s (not recorded which)`
    const entry = await listed(merged.change.id)
    expect(entry.actor).toEqual({ type: 'person', label: ADA, userId: adaId, apiKeyId: null })
    expect(entry.merge).toEqual({
      branch: 'packing-lists',
      authors: [{ type: 'unrecorded', label: said, userId: linId, apiKeyId: null }],
      authorsRecorded: true,
      credit: `${ADA}, merging branch packing-lists, written by ${said}`,
    })
    const { line } = await agentReads(merged.change.id)
    expect(line).toContain(` · ${ADA}, merging branch packing-lists, written by ${said} · `)
  }, 60_000)
})

// ── (c) a merge recorded before Backenly recorded who wrote it ───────────────

describe('(c) a merge recorded before Backenly recorded who wrote it', () => {
  let byPerson: string
  let byRequest: string

  beforeAll(async () => {
    // As the release before this one recorded a merge: the branch in its
    // title, the person who merged it as its actor (and the agent whose
    // request they approved), and no authorship.
    const asBefore = async (attr: { apiKeyId?: string }, branch: string, table: string) => {
      const { change } = await withChangeAttribution({ source: 'branch_merge', actorUserId: adaId, ...attr }, () =>
        withGovernedChange({ projectId, title: `Merge branch "${branch}" (1 statement)` }, () =>
          dispatchTool('create_table', { tableName: table, columns: [{ name: 'note', type: 'text' }] }, { projectId, userId: adaId, createdThisTurn: new Set<string>() })))
      if (!change) throw new Error(`the ${branch} merge recorded no change`)
      return change.id
    }
    byPerson = await asBefore({}, 'before-authors', 'before_authors_notes')
    byRequest = await asBefore({ apiKeyId: claudeKey.id }, 'before-authors-asked', 'before_authors_asked')
  }, 180_000)

  it('has no authorship on record, and cannot be given one now', async () => {
    const rows = await prisma.backendChange.findMany({ where: { id: { in: [byPerson, byRequest] } } })
    expect(rows.map((r) => [r.source, r.authorship])).toEqual([['branch_merge', null], ['branch_merge', null]])
    await expect(prisma.$executeRawUnsafe(
      `UPDATE backend_changes SET authorship = $1::jsonb WHERE id = $2`,
      JSON.stringify({ branch: { id: 'x', name: 'before-authors' }, authors: [{ userId: linId, via: 'person' }] }),
      byPerson,
    )).rejects.toThrow(/identity and attribution/)
  })

  it('names its branch, from its title, and says who wrote it was not recorded', async () => {
    const credit = `${ADA}, merging branch before-authors; who wrote it was not recorded`
    const entry = await listed(byPerson)
    expect(entry.actor).toEqual({ type: 'person', label: ADA, userId: adaId, apiKeyId: null })
    expect(entry.merge).toEqual({ branch: 'before-authors', authors: [], authorsRecorded: false, credit })
    expect((await getChange(projectId, byPerson))!.merge).toEqual(entry.merge)

    const asked = await listed(byRequest)
    expect(asked.merge!.credit).toBe(`${ADA}, approving Claude Code's request to merge branch before-authors-asked; who wrote it was not recorded`)

    const { entry: read, line } = await agentReads(byPerson)
    expect(read).toMatchObject({ actor: ADA, merge: { branch: 'before-authors', writtenBy: [], authorsRecorded: false, credit } })
    expect(line).toContain(` · ${credit} · `)
  }, 60_000)
})

// ── (c) a branch cut before Backenly logged its changes ──────────────────────

describe('(c) a branch cut before Backenly logged what a branch changes', () => {
  let branch: { id: string; name: string; schemaName: string }

  afterAll(async () => {
    await closeIfOpen(branch?.id)
  })

  it('merges each table it brings as a change that names the branch and says who wrote it was not recorded', async () => {
    branch = await newBranch('old-cut')
    await prisma.workspaceBranch.update({ where: { id: branch.id }, data: { baseSnapshot: Prisma.DbNull } })
    // Built on the branch before its statements were logged.
    await prisma.$executeRawUnsafe(`CREATE TABLE "${branch.schemaName}"."legacy_gadgets" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text)`)
    const merged = await mergeAs(adaId, branch.id)
    expect(merged).toMatchObject({ ok: true, fullyMerged: true })

    const made = await changeThatAdded('legacy_gadgets')
    expect(made).toMatchObject({ source: 'branch_merge', actorUserId: adaId, apiKeyId: null })
    expect(made.authorship).toEqual({ branch: { id: branch.id, name: 'old-cut' }, authors: [], unrecorded: true })
    const entry = await listed(made.id)
    expect(entry.actor).toEqual({ type: 'person', label: ADA, userId: adaId, apiKeyId: null })
    expect(entry.merge).toEqual({
      branch: 'old-cut',
      authors: [],
      authorsRecorded: false,
      credit: `${ADA}, merging branch old-cut; who wrote it was not recorded`,
    })
  }, 180_000)
})

// ── (d) changes that are not merges ──────────────────────────────────────────

describe('(d) changes that are not merges', () => {
  let agentChange: string
  let personChange: string

  beforeAll(async () => {
    const byAgent = await withChangeAttribution({ source: 'mcp', actorUserId: linId, apiKeyId: claudeKey.id }, () =>
      dispatchTool('create_table', { tableName: 'agent_notes', columns: [{ name: 'body', type: 'text' }] }, { projectId, userId: linId, createdThisTurn: new Set<string>() }))
    if (!byAgent.ok) throw new Error(`the agent's create_table failed: ${byAgent.summary}`)
    agentChange = (await changeThatAdded('agent_notes')).id
    const byPerson = await withChangeAttribution({ source: 'dashboard', actorUserId: linId }, () =>
      dispatchTool('create_table', { tableName: 'person_notes', columns: [{ name: 'body', type: 'text' }] }, { projectId, userId: linId, createdThisTurn: new Set<string>() }))
    if (!byPerson.ok) throw new Error(`the person's create_table failed: ${byPerson.summary}`)
    personChange = (await changeThatAdded('person_notes')).id
  }, 180_000)

  it('records no authorship on them', async () => {
    const rows = await prisma.backendChange.findMany({ where: { id: { in: [agentChange, personChange] } } })
    expect(rows.map((r) => [r.source, r.authorship])).toEqual(expect.arrayContaining([['mcp', null], ['dashboard', null]]))
  })

  it('reads as before: the agent by its key, the person by name, nothing about a branch', async () => {
    const agent = await listed(agentChange)
    expect(agent.actor).toEqual({ type: 'agent', label: 'Claude Code', userId: linId, apiKeyId: claudeKey.id })
    expect(agent.merge).toBeNull()
    const person = await listed(personChange)
    expect(person.actor).toEqual({ type: 'person', label: LIN, userId: linId, apiKeyId: null })
    expect(person.merge).toBeNull()

    for (const [id, who] of [[agentChange, 'Claude Code'], [personChange, LIN]]) {
      const { entry, line } = await agentReads(id)
      expect(entry.actor).toBe(who)
      expect(entry).not.toHaveProperty('merge')
      expect(line).toMatch(new RegExp(` · ${who} · ${entry.createdAt.replace(/[.]/g, '\\.')}$`))
    }
  }, 60_000)

  it('cannot be given an author afterwards', async () => {
    await expect(prisma.$executeRawUnsafe(
      `UPDATE backend_changes SET authorship = $1::jsonb WHERE id = $2`,
      JSON.stringify({ branch: { id: 'x', name: 'invented' }, authors: [{ userId: adaId, via: 'person' }] }),
      agentChange,
    )).rejects.toThrow(/identity and attribution/)
    expect((await listed(agentChange)).merge).toBeNull()
  })
})

// ── (d) a merge's authorship stays on the merge ──────────────────────────────

describe('(d) a merge\'s authorship stays on the merge\'s own change', () => {
  let branch: { id: string; name: string; schemaName: string }
  let merged: any

  beforeAll(async () => {
    // A row production has and the empty branch does not: the CHECK the
    // branch accepted fails on production, part-way through the merge.
    await prisma.$executeRawUnsafe(`INSERT INTO "${schema}".items (owner_id, title) VALUES (gen_random_uuid(), NULL)`)
    branch = await newBranch('titled-items')
    await build(mcpKey, branch.id, 'CREATE TABLE item_labels (label text); ALTER TABLE items ADD CONSTRAINT items_title_required CHECK (title IS NOT NULL)')
    merged = await mergeAs(adaId, branch.id)
  }, 240_000)

  afterAll(async () => {
    await closeIfOpen(branch?.id)
    await prisma.$executeRawUnsafe(`DELETE FROM "${schema}".items WHERE title IS NULL`).catch(() => {})
  })

  it('is on a merge Backenly recovered automatically, and not on the recovery opened inside it', async () => {
    expect(merged).toMatchObject({ ok: false, code: 'MERGE_FAILED' })
    const r = await prisma.backendChange.findUniqueOrThrow({ where: { id: merged.change.id } })
    expect(r).toMatchObject({ source: 'branch_merge', status: 'recovered', actorUserId: adaId })
    expect(r.authorship).toEqual({
      branch: { id: branch.id, name: 'titled-items' },
      authors: [{ userId: linId, via: 'agent', apiKeyId: mcpKey.id, keyLabel: 'MCP Key', keyPrefix: mcpKey.prefix }],
    })
    const recovery = await prisma.backendChange.findFirstOrThrow({ where: { projectId, kind: 'recovery', recoversId: r.id } })
    expect(recovery.authorship).toBeNull()
    expect((await listed(r.id)).merge!.credit).toBe(`${ADA}, merging branch titled-items, written by ${MCP_KEY}`)
  })

  it('goes to the first change opened with it, and to no later change in the same request', async () => {
    const merge = { branch: { id: crypto.randomUUID(), name: 'one-change-only' }, authors: [{ userId: linId, via: 'person' as const }] }
    const ctx = { projectId, userId: adaId, createdThisTurn: new Set<string>() }
    await withChangeAttribution({ source: 'branch_merge', actorUserId: adaId, merge }, async () => {
      expect((await dispatchTool('create_table', { tableName: 'first_in_request', columns: [{ name: 'a', type: 'text' }] }, ctx)).ok).toBe(true)
      // Opened later in the same request, as a timer or promise a merge started would be.
      expect((await dispatchTool('create_table', { tableName: 'later_in_request', columns: [{ name: 'b', type: 'text' }] }, ctx)).ok).toBe(true)
    })
    const first = await changeThatAdded('first_in_request')
    const later = await changeThatAdded('later_in_request')
    expect(first.authorship).toEqual(merge)
    expect(later.authorship).toBeNull()
    expect((await listed(later.id)).merge).toBeNull()
  }, 120_000)
})

// ── A key revoked after the merge ────────────────────────────────────────────

describe('a key revoked after the merge it wrote for', () => {
  it('is still named, by the name it had, and said to be revoked', async () => {
    const merge = await prisma.backendChange.findFirstOrThrow({ where: { projectId, title: { startsWith: 'Merge branch "owner-availability-blocks"' } } })
    // Revoking a key deletes its row (app/api/projects/[id]/mcp/keys/[keyId]).
    await prisma.apiKey.delete({ where: { id: mcpKey.id } })
    const revoked = "MCP Key (Lin Builder's agent, key since revoked)"
    const entry = await listed(merge.id)
    expect(entry.merge!.authors).toEqual([
      { type: 'agent', label: revoked, userId: linId, apiKeyId: mcpKey.id },
      { type: 'agent', label: CLAUDE, userId: linId, apiKeyId: claudeKey.id },
    ])
    expect(entry.merge!.credit).toBe(`${ADA}, merging branch owner-availability-blocks, written by ${revoked} and ${CLAUDE}`)
  })
})

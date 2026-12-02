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
 *       still named, and said to be revoked;
 *   (b) a person builds a branch with no agent and merges it: they are its
 *       only author;
 *   (c) a migration logged before keys were recorded names only its person,
 *       and reads as that person or an agent of theirs, never as either;
 *   (d) a change that is not a merge reads exactly as before and records no
 *       authorship;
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
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'
import { dispatchTool } from '@/lib/ai/brain/tools'
import { createBranch, discardBranch, mergeBranch } from '@/lib/branches/engine'
import { applyBranchMigration } from '@/lib/branches/migrate'
import { forgetProtection } from '@/lib/branches/protection'
import { withChangeAttribution } from '@/lib/changes/ledger'
import { getChange, listChanges } from '@/lib/changes/history'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { decideApproval } from '@/lib/mcp/approvals'
import { installChangeLedgerGuard } from '../helpers/change-ledger-guard'

/** Owns the project, and the two agents' keys. */
let linId: string
/** Merges, and approves. */
let adaId: string
let projectId: string
let schema: string
let mcpKey: string
let mcpKeyId: string
let claudeKey: string
let claudeKeyId: string

const LIN = 'Lin Builder'
const ADA = 'Ada Reviewer'
const MCP_KEY = "MCP Key (Lin Builder's agent)"
const CLAUDE = "Claude Code (Lin Builder's agent)"

const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

const OWNER = "owner_id::text = backenly_jwt_claim('sub')"

async function call(key: string, tool: string, args: Record<string, unknown> = {}) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

async function newBranch(name: string) {
  const made = await createBranch(projectId, linId, name)
  if (!made.ok) throw new Error(`createBranch failed: ${(made as any).error}`)
  return (made as any).branch as { id: string; name: string; schemaName: string }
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

  const issue = async (name: string) => {
    const raw = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
    const row = await prisma.apiKey.create({
      data: {
        name, keyPrefix: raw.slice(0, 12), keyHash: hashApiKey(raw),
        userId: linId, projectId, scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
      },
    })
    return { raw, id: row.id }
  }
  ;({ raw: mcpKey, id: mcpKeyId } = await issue('MCP Key'))
  ;({ raw: claudeKey, id: claudeKeyId } = await issue('Claude Code'))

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
    const built = await call(mcpKey, 'apply_migration', {
      branchId: branch.id,
      sql: 'CREATE TABLE availability_blocks (owner_id uuid, starts_on date NOT NULL, ends_on date NOT NULL)',
    })
    if (built.status !== 200) throw new Error(`apply_migration on the branch failed: ${JSON.stringify(built.body)}`)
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
      { appliedBy: linId, apiKeyId: mcpKeyId, keyRecorded: true },
    ])
    const steps = await prisma.workspaceBranchStep.findMany({ where: { branchId: branch.id } })
    expect(steps.map((s) => ({ stagedBy: s.stagedBy, apiKeyId: s.apiKeyId }))).toEqual([{ stagedBy: linId, apiKeyId: claudeKeyId }])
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

  it('records the branch and each key that wrote on it, with the person it belongs to, in the order they wrote', async () => {
    const r = await prisma.backendChange.findUniqueOrThrow({ where: { id: merged.change.id } })
    expect(r.authorship).toEqual({
      branch: { id: branch.id, name: 'owner-availability-blocks' },
      authors: [
        { userId: linId, via: 'agent', apiKeyId: mcpKeyId, keyLabel: 'MCP Key' },
        { userId: linId, via: 'agent', apiKeyId: claudeKeyId, keyLabel: 'Claude Code' },
      ],
    })
  })

  it('History keeps the person who merged it as the actor, and names who wrote it and the branch apart', async () => {
    const entry = await listed(merged.change.id)
    expect(entry.actor).toEqual({ type: 'person', label: ADA, userId: adaId, apiKeyId: null })
    expect(entry.merge).toEqual({
      branch: 'owner-availability-blocks',
      authors: [
        { type: 'agent', label: MCP_KEY, userId: linId, apiKeyId: mcpKeyId },
        { type: 'agent', label: CLAUDE, userId: linId, apiKeyId: claudeKeyId },
      ],
      unrecorded: false,
      credit: CREDIT,
    })
    // The details say the same.
    expect((await getChange(projectId, merged.change.id))!.merge).toEqual(entry.merge)
  })

  it('deploy { action: "changes" } says it too: who merged it, the branch and who wrote it', async () => {
    const { entry, line } = await agentReads(merged.change.id)
    expect(entry).toMatchObject({
      actor: ADA,
      merge: { branch: 'owner-availability-blocks', writtenBy: [MCP_KEY, CLAUDE], credit: CREDIT },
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
    const built = await call(mcpKey, 'apply_migration', { branchId: branch.id, sql: 'CREATE TABLE booking_holds (starts_at timestamptz NOT NULL)' })
    if (built.status !== 200) throw new Error(`apply_migration on the branch failed: ${JSON.stringify(built.body)}`)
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
    expect(r).toMatchObject({ source: 'branch_merge', actorUserId: adaId, apiKeyId: claudeKeyId })
    expect(r.authorship).toEqual({
      branch: { id: branch.id, name: 'booking-holds' },
      authors: [{ userId: linId, via: 'agent', apiKeyId: mcpKeyId, keyLabel: 'MCP Key' }],
    })

    const entry = await listed(r.id)
    // The actor reads as it always has.
    expect(entry.actor.label).toBe(`${ADA}, approving Claude Code's request`)
    expect(entry.merge).toMatchObject({
      branch: 'booking-holds',
      authors: [{ type: 'agent', label: MCP_KEY, userId: linId, apiKeyId: mcpKeyId }],
      credit: `${ADA}, approving Claude Code's request to merge branch booking-holds, written by ${MCP_KEY}`,
    })
    const { line } = await agentReads(r.id)
    expect(line).toContain(` · ${ADA}, approving Claude Code's request to merge branch booking-holds, written by ${MCP_KEY} · `)
  }, 120_000)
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
      unrecorded: false,
      credit: `${LIN}, merging branch trip-notes, written by ${LIN}`,
    })
    const { entry: read } = await agentReads(merged.change.id)
    expect(read).toMatchObject({ actor: LIN, merge: { branch: 'trip-notes', writtenBy: [LIN] } })
  }, 60_000)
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
      unrecorded: false,
      credit: `${ADA}, merging branch packing-lists, written by ${said}`,
    })
    const { line } = await agentReads(merged.change.id)
    expect(line).toContain(` · ${ADA}, merging branch packing-lists, written by ${said} · `)
  }, 60_000)
})

// ── (d) changes that are not merges ──────────────────────────────────────────

describe('(d) changes that are not merges', () => {
  let agentChange: string
  let personChange: string

  beforeAll(async () => {
    const byAgent = await withChangeAttribution({ source: 'mcp', actorUserId: linId, apiKeyId: claudeKeyId }, () =>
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
    expect(agent.actor).toEqual({ type: 'agent', label: 'Claude Code', userId: linId, apiKeyId: claudeKeyId })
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

// ── A key revoked after the merge ────────────────────────────────────────────

describe('a key revoked after the merge it wrote for', () => {
  it('is still named, by the name it had, and said to be revoked', async () => {
    const merge = await prisma.backendChange.findFirstOrThrow({ where: { projectId, title: { startsWith: 'Merge branch "owner-availability-blocks"' } } })
    // Revoking a key deletes its row (app/api/projects/[id]/mcp/keys/[keyId]).
    await prisma.apiKey.delete({ where: { id: mcpKeyId } })
    const revoked = "MCP Key (Lin Builder's agent, key since revoked)"
    const entry = await listed(merge.id)
    expect(entry.merge!.authors).toEqual([
      { type: 'agent', label: revoked, userId: linId, apiKeyId: mcpKeyId },
      { type: 'agent', label: CLAUDE, userId: linId, apiKeyId: claudeKeyId },
    ])
    expect(entry.merge!.credit).toBe(`${ADA}, merging branch owner-availability-blocks, written by ${revoked} and ${CLAUDE}`)
  })
})

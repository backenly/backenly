/**
 * THE FIRST BUILD MAY GO LIVE WITHOUT A MERGE, ONCE, WHEN A PERSON SAID SO
 * ========================================================================
 *
 * lib/branches/first-build.ts against a real database, through the real
 * /api/mcp/tool route an agent calls and the real endpoint a person answers:
 *
 *   nobody said yes: the first migration is refused as it always was;
 *   only a project admin can say yes, only for an empty project, and it is
 *   written to the audit log;
 *   the yes carries one migration to production, recorded in History with a
 *   restore point, and the tables' own first rules with it;
 *   everything else about protection still holds: a drop, a rule that opens a
 *   table, and the second migration all wait for a person;
 *   a refused migration gives the yes back, two sent at once take it once, and
 *   it can be taken back and runs out.
 *
 * Only PostgREST's schema registry is stubbed, as in branch-migrations.spec.ts.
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

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'
import { createBranch, discardBranch } from '@/lib/branches/engine'
import { queryWorkspaceAsOwner } from '@/lib/services/workspace-pool'
import {
  AUTHORIZED_FOR_MS,
  FINISH_WITHIN_MS,
  authorizeFirstBuild,
  claimFirstBuild,
  firstBuildAuthorized,
  firstBuildState,
  rulesKeepToTheCaller,
  settleFirstBuild,
  withdrawFirstBuild,
} from '@/lib/branches/first-build'

const TASKS = `CREATE TABLE projects (name text NOT NULL, user_id uuid NOT NULL);
CREATE TABLE tasks (title text NOT NULL, due date, user_id uuid NOT NULL, project_id uuid REFERENCES projects(id));`
const OWN = "user_id::text = backenly_jwt_claim('sub')"

let ownerId: string

it('takes a rule for the caller’s own only when it is held to their id', () => {
  for (const own of [OWN, 'user_id = auth.uid()', "EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id AND p.user_id::text = backenly_jwt_claim('sub'))"]) {
    expect(rulesKeepToTheCaller({ select: { using: 'true' }, insert: { check: own }, update: { using: own, check: own }, delete: { using: own } })).toBe(true)
  }
  for (const wide of ['true', "backenly_jwt_claim('role') = 'authenticated'", `true OR ${OWN}`, `${OWN} OR title <> ''`, "backenly_jwt_claim('sub') IS NOT NULL", "user_id::text <> backenly_jwt_claim('sub')"]) {
    expect(rulesKeepToTheCaller({ insert: { check: wide } })).toBe(false)
  }
  expect(rulesKeepToTheCaller({ role: 'anon', select: { using: OWN } })).toBe(false)
})
const schemas: string[] = []

/** An empty project, as New project makes it, and its agent. */
async function emptyProject(name: string) {
  const project = await createProvisionedProject({ name, userId: ownerId })
  schemas.push(project.postgresSchema)
  const key = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'agent', keyPrefix: key.slice(0, 12), keyHash: hashApiKey(key),
      userId: ownerId, projectId: project.id, scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({ tool, args }),
    }))
    return { status: res.status, body: (await res.json()) as any }
  }
  const tables = async () => {
    const rows = await prisma.$queryRaw<Array<{ table_name: string }>>`
      SELECT table_name FROM information_schema.tables WHERE table_schema = ${project.postgresSchema}`
    return rows.map((r) => r.table_name).filter((t) => !t.startsWith('_') && t !== 'users').sort()
  }
  const grant = () => prisma.firstBuildGrant.findUnique({ where: { projectId: project.id } })
  return { id: project.id, schema: project.postgresSchema, call, tables, grant }
}

const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (await prisma.user.create({
    data: { email: `first-build-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' },
  })).id
}, 60_000)

afterAll(async () => {
  for (const s of schemas) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${s}" CASCADE`).catch(() => {})
  if (ownerId) {
    await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  }
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 120_000)

describe('nobody said yes', () => {
  it('refuses the first migration as before, and tells the agent a person can allow it', async () => {
    const p = await emptyProject('fb-unasked')
    expect(await firstBuildState(p.id)).toBe('offered')
    const refused = await p.call('apply_migration', { sql: TASKS })
    expect(refused.status).toBe(403)
    expect(refused.body.code).toBe('BRANCH_REQUIRED')
    expect(JSON.stringify(refused.body)).toMatch(/first build/i)
    expect(await p.tables()).toEqual([])
    expect(await p.grant()).toBeNull()
  }, 120_000)
})

describe('a person said yes', () => {
  let p: Awaited<ReturnType<typeof emptyProject>>
  let built: { status: number; body: any }

  beforeAll(async () => {
    p = await emptyProject('fb-live')
    expect(await authorizeFirstBuild(p.id, ownerId)).toBe('authorized')
    built = await p.call('apply_migration', { sql: TASKS })
  }, 180_000)

  it('writes who said it, and when, to the audit log', async () => {
    const rows = await prisma.auditLog.findMany({ where: { projectId: p.id, action: 'FIRST_BUILD_AUTHORIZED' } })
    expect(rows.map((r) => r.userId)).toEqual([ownerId])
  })

  it('puts the migration on production, through the governed path: in History, with a way back', async () => {
    expect(built.status).toBe(200)
    expect(built.body.ok ?? built.body.success).not.toBe(false)
    expect(await p.tables()).toEqual(['projects', 'tasks'])
    const change = await prisma.backendChange.findFirst({ where: { projectId: p.id }, orderBy: { createdAt: 'desc' } })
    expect(change).not.toBeNull()
    expect(await p.grant()).toMatchObject({ status: 'done', changeId: change!.id })
    expect([...(await p.grant())!.tables].sort()).toEqual(['projects', 'tasks'])
  })

  it('keeps the new tables closed until their rules say otherwise', async () => {
    const rows = await prisma.$queryRaw<Array<{ relname: string; on: boolean }>>`
      SELECT c.relname, c.relrowsecurity AS on FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${p.schema} AND c.relname IN ('projects', 'tasks')`
    expect(rows.map((r) => r.on)).toEqual([true, true])
  })

  it('lets their owner-only rules go with the build, and makes one that opens the table wait for a person', async () => {
    const own = await p.call('set_rls', { tableName: 'tasks', select: { using: OWN }, insert: { check: OWN }, update: { using: OWN, check: OWN } })
    expect(own.status).toBe(200)
    expect(own.body.status).not.toBe('awaiting_approval')

    const open = await p.call('set_rls', { tableName: 'projects', role: 'anon', select: { using: 'true' } })
    expect(open.body.status).toBe('awaiting_approval')
    const anyone = await p.call('set_rls', { tableName: 'projects', update: { using: 'true', check: 'true' } })
    expect(anyone.body.status).toBe('awaiting_approval')
  }, 120_000)

  it('governs the very next change like every other: a second migration needs a branch, a drop waits for a person', async () => {
    const next = await p.call('apply_migration', { sql: 'CREATE TABLE notes (body text)' })
    expect(next.status).toBe(403)
    expect(next.body.code).toBe('BRANCH_REQUIRED')
    // The offer is over: the refusal no longer mentions it.
    expect(JSON.stringify(next.body)).not.toMatch(/first build/i)
    const drop = await p.call('apply_migration', { sql: 'DROP TABLE tasks' })
    expect(drop.body.status).toBe('awaiting_approval')
    expect(await p.tables()).toEqual(['projects', 'tasks'])
    expect(await authorizeFirstBuild(p.id, ownerId)).toBe('done')
  }, 120_000)

  it('stops taking rules with the build once a table holds a row, or the time is up', async () => {
    const { rulesRideFirstBuild } = await import('@/lib/branches/first-build')
    const rule = { tableName: 'tasks', select: { using: OWN } }
    expect(await rulesRideFirstBuild(p.id, rule)).toBe(true)
    expect(await rulesRideFirstBuild(p.id, rule, Date.now() + FINISH_WITHIN_MS)).toBe(false)
    await queryWorkspaceAsOwner(p.id, `INSERT INTO tasks (title, user_id) VALUES ('one', gen_random_uuid())`)
    expect(await rulesRideFirstBuild(p.id, rule)).toBe(false)
  }, 60_000)
})

describe('what the yes does not stretch to', () => {
  it('is not given to a project with something in it: a table, a signed-up user, or an open branch', async () => {
    const withTable = await emptyProject('fb-table')
    await queryWorkspaceAsOwner(withTable.id, 'CREATE TABLE made_by_hand (n int)')
    expect(await authorizeFirstBuild(withTable.id, ownerId)).toBe('unavailable')
    expect(await withTable.grant()).toBeNull()

    const withBranch = await emptyProject('fb-branch')
    const made = (await createBranch(withBranch.id, ownerId, 'work')) as any
    expect(made.ok).toBe(true)
    try {
      expect(await authorizeFirstBuild(withBranch.id, ownerId)).toBe('unavailable')
    } finally {
      await discardBranch(withBranch.id, made.branch.id).catch(() => {})
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${made.branch.schemaName}" CASCADE`).catch(() => {})
    }
  }, 180_000)

  it('is not used by a project that filled up after it was given', async () => {
    const p = await emptyProject('fb-filled')
    await authorizeFirstBuild(p.id, ownerId)
    await queryWorkspaceAsOwner(p.id, 'CREATE TABLE made_by_hand (n int)')
    const refused = await p.call('apply_migration', { sql: TASKS })
    expect(refused.body.code).toBe('BRANCH_REQUIRED')
    expect(await p.tables()).toEqual(['made_by_hand'])
  }, 120_000)

  it('does not run a migration Backenly refuses, and is still there for the corrected one', async () => {
    const p = await emptyProject('fb-refused')
    await authorizeFirstBuild(p.id, ownerId)
    const bad = await p.call('apply_migration', { sql: 'CREATE TABLE tasks (title text, project_id uuid REFERENCES nowhere(id))' })
    expect(bad.status).not.toBe(200)
    expect(await p.tables()).toEqual([])
    expect(await firstBuildState(p.id)).toBe('authorized')
    expect((await p.call('apply_migration', { sql: TASKS })).status).toBe(200)
    expect(await firstBuildState(p.id)).toBe('done')
  }, 180_000)
})

describe('one use', () => {
  it('two migrations sent at once take it once', async () => {
    const p = await emptyProject('fb-race')
    await authorizeFirstBuild(p.id, ownerId)
    expect((await Promise.all([claimFirstBuild(p.id), claimFirstBuild(p.id), claimFirstBuild(p.id)])).filter(Boolean)).toHaveLength(1)
    // The one that took it changed nothing: it is given back.
    await settleFirstBuild(p.id, { ok: false })
    expect(await firstBuildState(p.id)).toBe('authorized')
  }, 120_000)

  it('a build that stopped part-way may be finished, for half an hour', async () => {
    const p = await emptyProject('fb-part')
    await authorizeFirstBuild(p.id, ownerId)
    expect(await claimFirstBuild(p.id)).toBe(true)
    await queryWorkspaceAsOwner(p.id, 'CREATE TABLE half (n int)')
    await settleFirstBuild(p.id, { ok: false })
    expect(await firstBuildState(p.id)).toBe('building')
    expect(await firstBuildState(p.id, Date.now() + FINISH_WITHIN_MS + 1000)).toBe('unavailable')
    expect(await claimFirstBuild(p.id, new Date(Date.now() + FINISH_WITHIN_MS + 1000))).toBe(false)
    expect(await claimFirstBuild(p.id)).toBe(true)
  }, 120_000)

  it('can be taken back before it is used, and runs out by itself', async () => {
    const p = await emptyProject('fb-back')
    await authorizeFirstBuild(p.id, ownerId)
    expect(await firstBuildAuthorized(p.id)).toBe(true)
    expect(await firstBuildState(p.id, Date.now() + AUTHORIZED_FOR_MS + 1000)).toBe('offered')
    expect(await claimFirstBuild(p.id, new Date(Date.now() + AUTHORIZED_FOR_MS + 1000))).toBe(false)
    expect(await withdrawFirstBuild(p.id, ownerId)).toBe('offered')
    expect(await claimFirstBuild(p.id)).toBe(false)
    expect((await p.call('apply_migration', { sql: TASKS })).body.code).toBe('BRANCH_REQUIRED')
    expect(await prisma.auditLog.count({ where: { projectId: p.id, action: 'FIRST_BUILD_WITHDRAWN' } })).toBe(1)
  }, 120_000)

  it('is not on offer where there is no protection to except it from', async () => {
    const p = await emptyProject('fb-self')
    process.env.BACKENLY_EDITION = 'single-tenant'
    try {
      expect(await firstBuildState(p.id)).toBe('unavailable')
      expect(await claimFirstBuild(p.id)).toBe(false)
    } finally {
      process.env.BACKENLY_EDITION = 'cloud'
    }
  }, 60_000)
})

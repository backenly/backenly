/**
 * A CHILD TABLE OPEN TO ROWS UNDER ANOTHER USER'S PARENT IS SAID WHERE A PERSON DECIDES
 * =====================================================================================
 *
 * Production, 2026-12-01: a merge put item_blackout_dates(item_id → items,
 * owner_id) live with Backenly's default rules, owner_id = the caller. Any
 * signed-in user could add a blackout date to an item someone else owns, and
 * the readiness check passed, because every table carried a policy.
 *
 * The default rules stay as they are: a booking must be writable by a user
 * who does not own the item, and no default can tell the two apart. The table
 * is said instead, with the set_rls call that requires the parent's owner, in
 * apply_migration's notes, on the card of the merge that brings it to
 * production, and in readiness. The call it suggests is accepted by set_rls
 * as written, and closes what was said.
 *
 * Real project, real catalog, real policies, real branch engine; only
 * PostgREST's schema registry is stubbed, as in branch-limit-holds.spec.ts.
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
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { withChangeAttribution } from '@/lib/changes/attribution'
import { applyMigrationToMain, type MigrationSuccess } from '@/lib/mcp/apply-migration'
import { dispatchTool } from '@/lib/ai/brain/tools'
import { parentOwnershipGaps } from '@/lib/services/rls-parent-ownership'
import { scoreReadiness } from '@/lib/deployment/readiness-scorer'
import { createBranch } from '@/lib/branches/engine'
import { applyBranchMigration } from '@/lib/branches/migrate'
import { mergeRequest } from '@/lib/branches/merge-request'
import { closeChangeLockPool } from '@/lib/changes/lock'

let ownerId: string
let projectId: string
let schema: string
let blackoutNotes: string[] = []
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

async function migrated(sql: string): Promise<MigrationSuccess> {
  const out = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
    applyMigrationToMain(projectId, ownerId, sql, { agentSurface: false, workspaceSchema: schema }),
  )
  if (!out.ok) throw new Error(`"${sql}" did not apply: ${JSON.stringify(out)}`)
  return out as MigrationSuccess
}

const policyNames = async (table: string) =>
  (await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT policyname AS name FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY 1`,
    schema,
    table,
  )).map((r) => r.name)

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (await prisma.user.create({
    data: { email: `parent-rows-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' },
  })).id
  const project = await createProvisionedProject({ name: 'parent-rows', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema

  // The rental shape: a public catalog, items users own, and two children of
  // an item, one only its owner should write (blackout dates) and one anyone
  // may (bookings).
  await migrated('CREATE TABLE categories (name text NOT NULL)')
  await migrated('CREATE TABLE items (category_id uuid REFERENCES categories(id), owner_id uuid NOT NULL, title text NOT NULL)')
  blackoutNotes = (await migrated(
    'CREATE TABLE item_blackout_dates (item_id uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE, owner_id uuid NOT NULL, blackout_date date NOT NULL)',
  )).notes
  await migrated('CREATE TABLE bookings (item_id uuid NOT NULL REFERENCES items(id), user_id uuid NOT NULL, start_date date NOT NULL)')
}, 300_000)

afterAll(async () => {
  const branches = await prisma.workspaceBranch.findMany({ where: { projectId }, select: { schemaName: true } }).catch(() => [])
  for (const b of branches) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${b.schemaName}" CASCADE`).catch(() => {})
  const vaults = await prisma
    .$queryRawUnsafe<Array<{ nspname: string }>>(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`)
    .catch(() => [])
  for (const v of vaults) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  if (ownerId) {
    await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  }
  await closeChangeLockPool()
  await import('@/lib/branches/create-lock').then((m) => m.closeBranchCreateLockPool()).catch(() => {})
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 180_000)

describe('the tables as Backenly protected them', () => {
  it('got the default own-rows rules (the premise)', async () => {
    expect(await policyNames('item_blackout_dates')).toEqual(expect.arrayContaining(['backenly_own_rows_insert']))
    expect(await policyNames('items')).toEqual(expect.arrayContaining(['backenly_own_rows_insert']))
  })

  it('are found: each child of an owned item, and nothing under the public catalog', async () => {
    const gaps = await parentOwnershipGaps(projectId)
    expect(gaps.map((g) => `${g.table}.${g.referenceColumn} -> ${g.parent}.${g.parentOwnerColumn}`).sort()).toEqual([
      'bookings.item_id -> items.owner_id',
      'item_blackout_dates.item_id -> items.owner_id',
    ])
  })
})

describe('the migration that creates such a table', () => {
  it('says so in its notes, with the set_rls call that requires the item owner', () => {
    const note = blackoutNotes.find((n) => n.startsWith('item_blackout_dates:'))
    expect(note).toContain("any signed-in user can add a row under another user's items row (item_id)")
    expect(note).toContain(
      `"insert":{"check":"owner_id::text = backenly_jwt_claim('sub') AND EXISTS (SELECT 1 FROM items p WHERE p.id = item_blackout_dates.item_id AND p.owner_id::text = backenly_jwt_claim('sub'))"}`,
    )
  })
})

describe('readiness', () => {
  it('passes, and names the tables to read, with the call for each', async () => {
    const report = await scoreReadiness(projectId)
    const rls = report.checks.find((c) => c.id === 'rls_applied')!
    expect(rls.status).toBe('pass')
    expect(rls.message).toBe(
      "Every table carries an RLS policy. Read 2: bookings, item_blackout_dates let a user add rows under another user's parent row",
    )
    expect(rls.details.every((d) => d.startsWith('⚠ ') && d.includes('set_rls {'))).toBe(true)
  }, 180_000)
})

describe('the merge that brings such a table to production', () => {
  it('puts it on the card a person approves', async () => {
    const made = await createBranch(projectId, ownerId, 'owner-availability-blocks')
    expect(made).toMatchObject({ ok: true })
    const branch = await prisma.workspaceBranch.findFirstOrThrow({ where: { projectId, status: 'active' }, select: { id: true } })
    const applied = await applyBranchMigration(
      projectId,
      branch.id,
      'CREATE TABLE item_photos (item_id uuid NOT NULL REFERENCES items(id), owner_id uuid NOT NULL, url text NOT NULL)',
      ownerId,
    )
    expect(applied.ok).toBe(true)
    expect((applied as MigrationSuccess).notes.some((n) => n.startsWith('item_photos:'))).toBe(true)

    const card = await mergeRequest(projectId, branch.id, 'Requested by an agent over MCP')
    expect(card.kind).toBe('ok')
    const message = (card as { message: string }).message
    expect(message).toContain('Read before approving:')
    expect(message).toContain("• item_photos: any signed-in user can add a row under another user's items row (item_id)")
  }, 300_000)
})

describe('the call it suggests', () => {
  it('is accepted by set_rls as written, and closes what was said', async () => {
    const [gap] = (await parentOwnershipGaps(projectId, { tables: ['item_blackout_dates'] }))
    const out = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
      dispatchTool('set_rls', gap.setRls as any, { projectId, userId: ownerId, createdThisTurn: new Set<string>() }),
    )
    expect({ ok: out.ok, summary: out.ok ? 'ok' : out.summary }).toEqual({ ok: true, summary: 'ok' })
    expect(await parentOwnershipGaps(projectId, { tables: ['item_blackout_dates'] })).toEqual([])
    // A rule set by hand is never second-guessed; bookings is still said.
    expect((await parentOwnershipGaps(projectId)).map((g) => g.table)).toEqual(['bookings'])
  }, 180_000)
})

/**
 * PREVIEW BRANCHES ARE NAMED AS GIT BRANCHES ARE
 * ==============================================
 *
 * Production, 2026-12-01: a team's spec named its branch
 * feature/owner-availability-blocks. Backenly refused it ("Branch names are
 * 2-31 chars: letters, numbers, _ or -, starting with a letter") and the
 * branch was renamed by hand. Now a git-style name is taken as written
 * (lowercased); its schema identifier is derived, never the name itself, so
 * two names can never share a schema; and two short names that differ only
 * by - and _ (which always shared one) are told apart by name, before any
 * clone starts.
 *
 * Against a real database and the real branch engine; only PostgREST's schema
 * registry is stubbed, as in branch-limit-holds.spec.ts.
 */
jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'SANDBOX' }) }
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
import { dispatchTool } from '@/lib/ai/brain/tools'
import { createBranch } from '@/lib/branches/engine'

let ownerId: string
let projectId: string
let mainSchema: string
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

const schemaExists = async (name: string) =>
  (await prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1`, name))[0].n === 1

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (await prisma.user.create({
    data: { email: `branch-names-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' },
  })).id
  const project = await createProvisionedProject({ name: 'branch-names', userId: ownerId })
  projectId = project.id
  mainSchema = project.postgresSchema
  const made = await dispatchTool('create_table', {
    tableName: 'orders',
    columns: [{ name: 'total', type: 'integer' }],
  }, { projectId, userId: ownerId, createdThisTurn: new Set<string>() })
  if (!made.ok) throw new Error(`setup create_table failed: ${made.summary}`)
}, 180_000)

afterAll(async () => {
  const branches = await prisma.workspaceBranch.findMany({ where: { projectId }, select: { schemaName: true } }).catch(() => [])
  for (const b of branches) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${b.schemaName}" CASCADE`).catch(() => {})
  if (mainSchema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${mainSchema}" CASCADE`).catch(() => {})
  if (ownerId) {
    await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  }
  await import('@/lib/branches/create-lock').then((m) => m.closeBranchCreateLockPool()).catch(() => {})
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 180_000)

describe('a git-style branch name', () => {
  it('is taken as written, lowercased, with a schema of its own that holds the clone', async () => {
    const made = await createBranch(projectId, ownerId, 'Feature/Owner-Availability-Blocks')
    expect(made).toMatchObject({ ok: true })
    const row = await prisma.workspaceBranch.findFirstOrThrow({
      where: { projectId, name: 'feature/owner-availability-blocks', status: 'active' },
      select: { schemaName: true },
    })
    expect(row.schemaName).toMatch(new RegExp(`^${mainSchema}_br_b[0-9a-f]{12}$`))
    expect(await schemaExists(row.schemaName)).toBe(true)
    const cloned = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'orders'`,
      row.schemaName,
    )
    expect(cloned[0].n).toBe(1)
  }, 180_000)

  it('is refused only where git refuses one, and says why', async () => {
    const made = await createBranch(projectId, ownerId, 'feature//blocks')
    expect(made).toMatchObject({ ok: false })
    expect((made as { error: string }).error).toMatch(/git's own rules/)
  })
})

describe('two names that differ only by - and _', () => {
  it('are told apart by name before any clone starts, and leave no schema behind', async () => {
    expect(await createBranch(projectId, ownerId, 'ab-c')).toMatchObject({ ok: true })
    const second = await createBranch(projectId, ownerId, 'ab_c')
    expect(second).toMatchObject({ ok: false })
    expect((second as { error: string }).error).toBe(
      '"ab_c" would share its database schema with the open branch "ab-c". Pick a name that differs by more than - and _.',
    )
    expect(await prisma.workspaceBranch.count({ where: { projectId, name: 'ab_c' } })).toBe(0)
  }, 180_000)
})

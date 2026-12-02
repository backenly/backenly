/**
 * The "createdAt" and "updatedAt" every table is given are NOT NULL.
 *
 * Production, 2026-12-01: a team's spec required NOT NULL timestamps, and
 * the table its migration created got them nullable, so the migration needed
 * two ALTER COLUMN … SET NOT NULL statements of its own. Every table Backenly
 * creates is given the two columns with a default, and none of them can
 * hold a NULL a row never meant: a row that leaves them out gets now().
 * Tables created before keep what they have.
 *
 * Through both doors a table is created by (apply_migration's SQL and the
 * typed create_table), and the end-user users table. Real project, real
 * catalog.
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

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { withChangeAttribution } from '@/lib/changes/attribution'
import { applyMigrationToMain } from '@/lib/mcp/apply-migration'
import { dispatchTool } from '@/lib/ai/brain/tools'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'
import { closeChangeLockPool } from '@/lib/changes/lock'

let ownerId: string
let projectId: string
let schema: string
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

async function timestamps(table: string): Promise<Record<string, { nullable: string; hasDefault: boolean }>> {
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string; nullable: string; def: string | null }>>(
    `SELECT column_name AS name, is_nullable AS nullable, column_default AS def
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2 AND column_name IN ('createdAt', 'updatedAt')
      ORDER BY column_name`,
    schema,
    table,
  )
  return Object.fromEntries(rows.map((r) => [r.name, { nullable: r.nullable, hasDefault: !!r.def }]))
}

const BOTH_NOT_NULL = {
  createdAt: { nullable: 'NO', hasDefault: true },
  updatedAt: { nullable: 'NO', hasDefault: true },
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  const email = `timestamps-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'owner' } })).id
  const project = await createProvisionedProject({ name: 'auto-timestamps', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
}, 240_000)

afterAll(async () => {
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
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 120_000)

describe('a table a migration creates', () => {
  beforeAll(async () => {
    const out = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
      applyMigrationToMain(
        projectId,
        ownerId,
        'CREATE TABLE item_blackout_dates (item_id uuid NOT NULL, blackout_date date NOT NULL, reason text)',
        { agentSurface: false, workspaceSchema: schema },
      ),
    )
    if (!out.ok) throw new Error(`migration did not apply: ${JSON.stringify(out)}`)
  }, 180_000)

  it('gets "createdAt" and "updatedAt" NOT NULL, with a default', async () => {
    expect(await timestamps('item_blackout_dates')).toEqual(BOTH_NOT_NULL)
  })

  it('fills them for a row that leaves them out, and refuses a NULL', async () => {
    const [row] = await prisma.$queryRawUnsafe<Array<{ created: Date | null; updated: Date | null }>>(
      `INSERT INTO "${schema}"."item_blackout_dates" (item_id, blackout_date) VALUES (gen_random_uuid(), DATE '2026-12-20')
       RETURNING "createdAt" AS created, "updatedAt" AS updated`,
    )
    expect(row.created).toBeInstanceOf(Date)
    expect(row.updated).toBeInstanceOf(Date)
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO "${schema}"."item_blackout_dates" (item_id, blackout_date, "createdAt") VALUES (gen_random_uuid(), DATE '2026-12-21', NULL)`,
      ),
    ).rejects.toThrow(/23502|null value in column "createdAt"/)
  })
})

describe('a table the typed create_table creates', () => {
  it('gets them NOT NULL too', async () => {
    const made = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
      dispatchTool('create_table', { tableName: 'listings', columns: [{ name: 'title', type: 'text' }] }, {
        projectId,
        userId: ownerId,
        createdThisTurn: new Set<string>(),
      }),
    )
    expect(made.ok).toBe(true)
    expect(await timestamps('listings')).toEqual(BOTH_NOT_NULL)
  }, 180_000)
})

describe('the end-user users table', () => {
  it('gets them NOT NULL too', async () => {
    await ensureAuthUsersTable(projectId, { email: 'first-user@example.test' })
    expect(await timestamps('users')).toEqual(BOTH_NOT_NULL)
  }, 120_000)

  // The Supabase import sent a user's created_at as given, NULL when the source
  // had none it could read; NOT NULL would have failed the whole chunk.
  it('takes an imported user whose sign-up date cannot be read, stamped now', async () => {
    const { insertAuthUsers } = await import('@/lib/import/supabase-auth')
    const id = crypto.randomUUID()
    expect(await insertAuthUsers(projectId, [{ id, email: 'imported@example.test', created_at: 'not a date' }])).toBe(1)
    const [row] = await prisma.$queryRawUnsafe<Array<{ created: Date | null }>>(
      `SELECT "createdAt" AS created FROM "${schema}"."users" WHERE id = $1::uuid`,
      id,
    )
    expect(row.created).toBeInstanceOf(Date)
  }, 120_000)
})

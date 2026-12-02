/**
 * AN IMPORTED ROW WITH NO CREATED_AT OR UPDATED_AT STILL ARRIVES
 * =============================================================
 *
 * A Postgres or Supabase table's created_at and updated_at fill Backenly's own
 * "createdAt" and "updatedAt" (lib/import/pg-plan.ts). Since every table
 * CREATE_TABLE makes holds those NOT NULL DEFAULT now(), a source row whose
 * column was NULL (an updated_at set only on update, a nullable created_at)
 * reached the destination as an explicit NULL and failed its whole batch of up
 * to a thousand rows on 23502. Such a row now takes the time it arrives, as a
 * row inserted without the column does; a source time is kept exactly, a time
 * without a zone read as UTC.
 *
 * Real provisioned project, governed table creation, the project's own
 * database and the destination a sandbox task writes through; the source is a
 * stand-in reader, since no socket is involved.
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
import { closeChangeLockPool } from '@/lib/changes/lock'
import { RowRoom, limitsLeft } from '@/lib/import/limits'
import { localPgDestination } from '@/lib/import/local-destination'
import type { SourceReader } from '@/lib/import/net'
import { copyRows } from '@/lib/import/pg-engine'
import { buildPlan, type CatalogColumn, type SourceCatalog } from '@/lib/import/pg-plan'

const MB = 1024 * 1024
let ownerId: string
let projectId: string
let schema: string
const env = { BACKENLY_EDITION: process.env.BACKENLY_EDITION, ENGINE_MODE: process.env.ENGINE_MODE }

function col(name: string, formatted: string, category: string, extra: Partial<CatalogColumn> = {}): CatalogColumn {
  return {
    name,
    formatted,
    typeName: formatted,
    typeKind: 'b',
    category,
    elementFormatted: null,
    elementTypeName: null,
    elementKind: null,
    domain: null,
    nullable: true,
    defaultExpr: null,
    identity: false,
    generated: false,
    ...extra,
  }
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (
    await prisma.user.create({
      data: { email: `import-null-times-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' },
    })
  ).id
  const project = await createProvisionedProject({ name: 'import-null-times', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
}, 240_000)

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool().catch(() => {})
  process.env.BACKENLY_EDITION = env.BACKENLY_EDITION
  process.env.ENGINE_MODE = env.ENGINE_MODE
})

it('copies rows whose created_at or updated_at is NULL, and keeps the times a source does have', async () => {
  const catalog: SourceCatalog = {
    tables: [
      {
        schema: 'public',
        name: 'listings',
        columns: [
          col('id', 'uuid', 'U', { nullable: false }),
          col('title', 'text', 'S'),
          col('created_at', 'timestamp with time zone', 'D'),
          // No zone: printed as the source holds it, and read as UTC.
          col('updated_at', 'timestamp without time zone', 'D'),
        ],
        primaryKey: ['id'],
        uniques: [],
        foreignKeys: [],
        rlsEnabled: false,
        partitioned: false,
        bytes: 16_384,
        rows: 3,
        rowsExact: true,
      },
    ],
    policies: [],
    functions: 0,
    triggers: 0,
    views: 0,
    materializedViews: 0,
    extensions: [],
  }
  const plan = buildPlan(catalog, { source: 'postgres', usersMoving: false, schemas: ['public'] })
  const t = plan.tables[0]
  const at = (column: string) => {
    const c = t.copy.find((x) => x.column === column)
    if (!c) throw new Error(`the plan copies nothing into ${column}: ${t.copy.map((x) => x.column).join(', ')}`)
    return c.from
  }
  // The source's created_at and updated_at fill the platform's own columns.
  const [idAt, titleAt, createdAt, updatedAt] = [at('id'), at('title'), at('createdAt'), at('updatedAt')]

  const dest = localPgDestination({ projectId, userId: ownerId })
  await dest.createTables(plan.tables.map((x) => ({ name: x.name, columns: x.columns })), { title: 'Move in from Postgres: 1 table', usersTable: null })

  // The destination holds both NOT NULL: what made an explicit NULL fail the batch.
  const required = await prisma.$queryRawUnsafe<Array<{ column_name: string; is_nullable: string }>>(
    `SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2 AND column_name IN ('createdAt', 'updatedAt') ORDER BY column_name`,
    schema,
    t.name,
  )
  expect(required).toEqual([
    { column_name: 'createdAt', is_nullable: 'NO' },
    { column_name: 'updatedAt', is_nullable: 'NO' },
  ])

  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
  const sourceRows = [
    // Never updated: updated_at NULL.
    { id: ids[0], title: 'never updated', created: '2024-03-01 10:00:00+00', updated: null },
    // Both NULL.
    { id: ids[1], title: 'no times at all', created: null, updated: null },
    // Both set: kept exactly, the zoneless one as UTC.
    { id: ids[2], title: 'both set', created: '2024-03-02 11:30:00+05:30', updated: '2024-03-03 09:15:00' },
  ]
  let served = false
  const source: SourceReader = {
    query: async () => ({ rows: [], fields: [] }),
    queryArrays: async () => {
      if (served) return { rows: [], fields: [] }
      served = true
      const rows = sourceRows.map((r) => {
        const row: unknown[] = t.select.map(() => null)
        row[idAt] = r.id
        row[titleAt] = r.title
        row[createdAt] = r.created
        row[updatedAt] = r.updated
        return row
      })
      return { rows, fields: [] }
    },
  }

  const before = Date.now()
  const copied = await copyRows(source, plan, {
    signal: new AbortController().signal,
    secret: crypto.randomBytes(32),
    room: new RowRoom(limitsLeft({ planRowBytes: 64 * MB, planFileBytes: null, usedRowBytes: 0, usedFileBytes: 0, planName: 'Pro' }), () => dest.measure()),
    write: (table, rows) => dest.insertRows(table.name, table.copy.map((c) => c.column), rows),
    onRows: () => {},
  })
  const after = Date.now()
  expect(copied.get(t.name)).toBe(3)

  const rows = await prisma.$queryRawUnsafe<Array<{ id: string; title: string; created: Date; updated: Date }>>(
    `SELECT id::text, title, "createdAt" AS created, "updatedAt" AS updated FROM "${schema}"."${t.name}" ORDER BY title`,
  )
  expect(rows.map((r) => r.title)).toEqual(['both set', 'never updated', 'no times at all'])
  const byTitle = Object.fromEntries(rows.map((r) => [r.title, r]))

  // A time the source had is kept exactly.
  expect(byTitle['both set'].created.toISOString()).toBe('2024-03-02T06:00:00.000Z')
  expect(byTitle['both set'].updated.toISOString()).toBe('2024-03-03T09:15:00.000Z')
  expect(byTitle['never updated'].created.toISOString()).toBe('2024-03-01T10:00:00.000Z')

  // A NULL takes the time the row arrived.
  const arrived = (d: Date) => d.getTime() >= before - 5_000 && d.getTime() <= after + 5_000
  expect(arrived(byTitle['never updated'].updated)).toBe(true)
  expect(arrived(byTitle['no times at all'].created)).toBe(true)
  expect(arrived(byTitle['no times at all'].updated)).toBe(true)
}, 240_000)

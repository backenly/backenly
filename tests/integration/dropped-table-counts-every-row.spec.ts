/**
 * A DROPPED TABLE'S KEPT ROWS ARE COUNTED AS BACKENLY SEES THEM, AS PRODUCTION OWNS A WORKSPACE
 * ===========================================================================================
 * Dropping a table moves it, rows and all, into the change's vault
 * (lib/changes/preserve.ts archiveTable), which counts and checksums its rows
 * so the drop can say how many are kept and a restore can tell a vault that
 * was altered afterwards from one it can trust.
 *
 * Every workspace table has FORCE ROW LEVEL SECURITY, which binds its owner
 * too, and the role Backenly connects as owns the tables without bypassing
 * RLS. The count ran with no claims, so a table only the service role may read
 * showed it none of its rows. On production (2026-12-10) dropping a 609-row
 * table answered "Its 0 rows are kept", and the checksum that protects its
 * restore covered no row at all. Column copies were already counted as
 * Backenly (column-copies-see-every-row.spec.ts); a moved table was not.
 *
 * A restore request also said only "No data written since would be affected",
 * never how many rows it brings back.
 *
 * The local test role is a superuser, which RLS exempts, so this file hands the
 * workspace to a NOSUPERUSER NOBYPASSRLS login and points the change ledger and
 * the executor at it, as production's application role is.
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

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { withChangeAttribution } from '@/lib/changes/ledger'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { describeRestoreRequest, previewRecovery, recoverChange } from '@/lib/changes/recovery'
import { disconnectRegionalClients } from '@/lib/data-plane/regional'
import { jwtClaimFunctionSql } from '@/lib/postgrest/rls-translation'
import { executeAction } from '@/lib/ai/minimal-executor'
import { installChangeLedgerGuard } from '../helpers/change-ledger-guard'

const ADMIN_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || ''
const originalUrl = process.env.DATABASE_URL
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

const run = crypto.randomBytes(4).toString('hex')
const PLATFORM = `bkn_dropcount_plat_${run}`
const PASSWORD = crypto.randomBytes(12).toString('hex')
const ROWS = 7

let ownerId: string
let projectId: string
let schema: string

const T = (table: string) => `"${schema}"."${table}"`
const ddl = (sql: string) => prisma.$executeRawUnsafe(sql)
const rows = <R = any>(sql: string) => prisma.$queryRawUnsafe<R[]>(sql)

/** Count and checksum of every row, as the superuser reads them. */
async function everyRow(qualifiedTable: string): Promise<{ rows: number; checksum: string }> {
  const r = await rows<{ n: string; h: string }>(
    `SELECT count(*)::bigint AS n, coalesce(sum(hashtextextended(t::text, 0)::numeric), 0)::text AS h FROM ${qualifiedTable} t`,
  )
  return { rows: Number(r[0].n), checksum: r[0].h }
}

async function tableEntry(changeId: string, table: string): Promise<any> {
  const change = await prisma.backendChange.findUnique({ where: { id: changeId }, select: { preserved: true } })
  const entry = ((change?.preserved as { entries?: any[] } | null)?.entries ?? []).find((e) => e.kind === 'table' && e.table === table)
  if (!entry) throw new Error(`the change kept nothing of ${table}`)
  return entry
}

/** Rewrite a table's vault entry as the change recorded it before 2026-12-10. */
async function asRecordedBefore(changeId: string, table: string, fields: { rows: number; checksum: string }) {
  const change = await prisma.backendChange.findUnique({ where: { id: changeId }, select: { preserved: true } })
  const preserved = change!.preserved as { vault: string; entries: any[] }
  const entries = preserved.entries.map((e) => {
    if (e.kind !== 'table' || e.table !== table) return e
    const { countedAs: _counted, ...rest } = e
    return { ...rest, ...fields }
  })
  await prisma.backendChange.update({ where: { id: changeId }, data: { preserved: { ...preserved, entries } as any } })
}

/** A table only the service role may read, as Backenly closes one with no owner column, holding ROWS rows. */
async function closedTable(name: string) {
  await ddl(`CREATE TABLE ${T(name)} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_name text NOT NULL, quantity integer NOT NULL)`)
  await ddl(`ALTER TABLE ${T(name)} ENABLE ROW LEVEL SECURITY`)
  await ddl(`ALTER TABLE ${T(name)} FORCE ROW LEVEL SECURITY`)
  await ddl(`CREATE POLICY backenly_admin_only ON ${T(name)} USING ("${schema}".backenly_jwt_claim('role') = 'service_role')`)
  await ddl(`INSERT INTO ${T(name)} (product_name, quantity) SELECT 'item ' || g, g FROM generate_series(1, ${ROWS}) g`)
  await ddl(`ALTER TABLE ${T(name)} OWNER TO "${PLATFORM}"`)
  await prisma.table.create({ data: { projectId, name, schema, description: 'fixture' } })
}

/** Drop a table the way an approved drop_table runs. */
async function drop(name: string): Promise<{ message: string; changeId: string }> {
  const result: any = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
    executeAction({ action: 'DROP_TABLE', params: { tableName: name, confirmed: true } } as any, projectId, undefined, 0, undefined, false))
  expect(result.success).toBe(true)
  return { message: result.message, changeId: result.change.id }
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  await installChangeLedgerGuard()
  ownerId = (await prisma.user.create({
    data: { email: `dropcount-${run}@example.test`, password: 'not-a-real-hash', name: 'owner' },
  })).id
  const project = await createProvisionedProject({ name: 'dropped-table-counts-every-row', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema

  // The platform role: owns the workspace, is not a superuser, does not bypass RLS.
  const database = new URL(ADMIN_URL).pathname.slice(1)
  await ddl(`CREATE ROLE "${PLATFORM}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`)
  await ddl(`GRANT CREATE, CONNECT ON DATABASE "${database}" TO "${PLATFORM}"`)
  await ddl(`GRANT USAGE ON SCHEMA public TO "${PLATFORM}"`)
  await ddl(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${PLATFORM}"`)
  await ddl(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${PLATFORM}"`)

  await ddl(jwtClaimFunctionSql(schema))
  await ddl(`ALTER SCHEMA "${schema}" OWNER TO "${PLATFORM}"`)
  await closedTable('order_items')
  await closedTable('order_notes')

  // From here the change ledger and the executor connect as the platform role.
  const url = new URL(ADMIN_URL)
  url.username = PLATFORM
  url.password = PASSWORD
  process.env.DATABASE_URL = url.toString()
  await disconnectRegionalClients()
  await closeChangeLockPool()
}, 180_000)

afterAll(async () => {
  await disconnectRegionalClients()
  await closeChangeLockPool()
  process.env.DATABASE_URL = originalUrl
  const vaults = await rows<{ nspname: string }>(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`).catch(() => [])
  for (const v of vaults) await ddl(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (schema) await ddl(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await ddl(`DROP OWNED BY "${PLATFORM}"`).catch(() => {})
  await ddl(`DROP ROLE IF EXISTS "${PLATFORM}"`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  process.env.BACKENLY_EDITION = originalEdition
  process.env.ENGINE_MODE = originalEngineMode
}, 60_000)

it('is production-shaped: the platform role sees none of the rows on its own', async () => {
  const seen = await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL ROLE "${PLATFORM}"`)
    return tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${T('order_items')}`)
  })
  expect(seen[0].n).toBe(0)
})

describe('dropping a table only the service role may read', () => {
  let changeId = ''

  it(`says all ${ROWS} of its rows are kept, and records their count and checksum`, async () => {
    const contents = await everyRow(T('order_items'))
    expect(contents.rows).toBe(ROWS)
    const out = await drop('order_items')
    changeId = out.changeId
    expect(out.message).toContain(`Its ${ROWS} rows are kept`)
    const entry = await tableEntry(changeId, 'order_items')
    expect({ rows: entry.rows, checksum: entry.checksum }).toEqual(contents)
    expect(await everyRow(`"${entry.vault}"."${entry.vaultTable}"`)).toEqual(contents)
  }, 120_000)

  it('a restore request says which table it brings back, and with how many rows', async () => {
    const request = await describeRestoreRequest(projectId, changeId)
    expect(request.ok).toBe(true)
    const target = (request as Extract<typeof request, { ok: true }>).target
    expect(target).toContain(`It brings back order_items with its ${ROWS} rows.`)
    expect(target).toContain('No data written since would be affected.')
  }, 120_000)

  it('a vault altered after the drop no longer passes its integrity check', async () => {
    const entry = await tableEntry(changeId, 'order_items')
    await ddl(`UPDATE "${entry.vault}"."${entry.vaultTable}" SET quantity = quantity + 1 WHERE product_name = 'item 3'`)
    try {
      const p = (await previewRecovery(projectId, changeId))!
      expect(p.checks.find((c) => c.id === 'restore_point')).toMatchObject({ ok: false })
      expect(p.reason).toContain('altered since it was kept')
    } finally {
      await ddl(`UPDATE "${entry.vault}"."${entry.vaultTable}" SET quantity = quantity - 1 WHERE product_name = 'item 3'`)
    }
  }, 120_000)

  it('restoring brings every row back, and says how many', async () => {
    const out = await recoverChange(projectId, changeId, { mode: 'manual', actorUserId: ownerId })
    expect(out.ok).toBe(true)
    expect((out as Extract<typeof out, { ok: true }>).broughtBack).toEqual([{ table: 'order_items', rows: ROWS }])
    expect((await everyRow(T('order_items'))).rows).toBe(ROWS)
  }, 120_000)
})

describe('a drop recorded before 2026-12-10, its rows counted with no claims', () => {
  let changeId = ''

  it('still passes its integrity check and restores every row', async () => {
    const out = await drop('order_notes')
    changeId = out.changeId
    // What archiveTable recorded then: the count and checksum of the rows the
    // platform role saw with no claims, which here is none of them.
    await asRecordedBefore(changeId, 'order_notes', { rows: 0, checksum: '0' })

    const p = (await previewRecovery(projectId, changeId))!
    expect(p.checks.find((c) => c.id === 'restore_point')).toMatchObject({ ok: true })
    expect(p.safety).toBe('lossless')
    // Counted where the restore puts it back, not taken from the record.
    expect(p.broughtBack).toEqual([{ table: 'order_notes', rows: ROWS }])

    const restored = await recoverChange(projectId, changeId, { mode: 'manual', actorUserId: ownerId })
    expect(restored.ok).toBe(true)
    expect((await everyRow(T('order_notes'))).rows).toBe(ROWS)
  }, 120_000)
})

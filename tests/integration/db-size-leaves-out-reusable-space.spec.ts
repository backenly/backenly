/**
 * DELETED ROWS STOP COUNTING TOWARD THE DATABASE LIMIT
 * ====================================================
 * Database size was the size on disk, which a DELETE does not shrink:
 * PostgreSQL keeps the space of deleted rows for the table to reuse. An owner
 * over the limit who deleted 99% of a table was exactly as far over, and the
 * read-only data API never lifted. Size now leaves out the space PostgreSQL has
 * marked free (pg_freespacemap), Backenly marks it within minutes for an
 * account over its limit, and the restriction lifts on that pass. Without the
 * extension size is the size on disk, and the `pg_freespacemap` capability
 * says so rather than reporting a number it did not measure.
 *
 * Real database: the project's schema, its rows, VACUUM, the free space map,
 * usage_limit_states and the usage-alert sweep. The plan is the one stand-in.
 */
import { Client } from 'pg'
import { randomUUID } from 'crypto'
import { selfHostedEntitlements } from '@/lib/entitlements/self-hosted'
import type { UserEntitlements } from '@/lib/entitlements/types'

let ent: UserEntitlements
jest.mock('@/lib/entitlements', () => ({
  ...jest.requireActual('@/lib/entitlements'),
  getAccountEntitlements: () => Promise.resolve(ent),
  getOveragePolicy: () => Promise.resolve(null),
}))

import { prisma } from '@/lib/db/prisma'
import { measureProjectDbSize } from '@/lib/usage/db-storage'
import { evaluateAccountAlerts } from '@/lib/usage/alerts'
import { accountRestriction, invalidateRestrictions, restrictionMessage } from '@/lib/usage/restrictions'
import { hasCapability, resetCapabilityCache } from '@/lib/autonomy/platform-capabilities'
import { invalidateAccountLimits } from '@/lib/usage/overage'

const MB = 1024 * 1024
let userId = ''
let projectId = ''
let schema = ''
let sql: Client

const ensureExtension = () => sql.query('CREATE EXTENSION IF NOT EXISTS pg_freespacemap SCHEMA public')

beforeAll(async () => {
  sql = new Client({ connectionString: process.env.DATABASE_URL })
  await sql.connect()
  await ensureExtension()
  ent = { ...selfHostedEntitlements(), planName: 'BUILDER', maxPostgresStorageMb: 4 }
  userId = (await prisma.user.create({ data: { email: `dbsize-${randomUUID()}@test.invalid`, name: 'DB size' } })).id
  await prisma.notificationPreference.create({ data: { userId, type: 'usage_limit', emailEnabled: false, inAppEnabled: true } })
  projectId = (await prisma.project.create({ data: { name: 'db-size', userId } })).id
  schema = `workspace_${projectId}`
  await sql.query(`CREATE SCHEMA "${schema}"`)
  await sql.query(`CREATE TABLE "${schema}".events (id bigserial PRIMARY KEY, body text)`)
  // About 9 MB on disk, over a 4 MB limit.
  await sql.query(`INSERT INTO "${schema}".events (body) SELECT repeat(md5(g::text), 8) FROM generate_series(1, 30000) g`)
  resetCapabilityCache()
}, 60_000)

afterAll(async () => {
  await ensureExtension().catch(() => {})
  await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await sql.end()
  await prisma.$executeRaw`DELETE FROM "usage_alerts" WHERE "billingAccountId" = ${userId}`
  await prisma.$executeRaw`DELETE FROM "usage_limit_states" WHERE "billingAccountId" = ${userId}`
  await prisma.projectUsage.deleteMany({ where: { projectId } })
  await prisma.platformNotification.deleteMany({ where: { userId } })
  await prisma.project.deleteMany({ where: { id: projectId } })
  await prisma.user.deleteMany({ where: { id: userId } })
  resetCapabilityCache()
})

describe('deleting rows from an account over its database limit', () => {
  it('lowers the measured size once VACUUM has marked the space free, and lifts the read-only data API', async () => {
    const before = await measureProjectDbSize(projectId)
    expect(before.basis).toBe('reusable_excluded')
    expect(Number(before.bytes)).toBeGreaterThan(4 * MB)

    // Over the limit for eight days: restricted.
    await prisma.$executeRaw`
      INSERT INTO "usage_limit_states" ("billingAccountId", "axis", "overSince", "updatedAt")
      VALUES (${userId}, 'db_bytes', (now() - interval '8 days') AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`
    invalidateRestrictions()
    expect((await accountRestriction(userId, 'db_bytes')).restricted).toBe(true)

    // The owner deletes 99% of the rows. Their statistics reach the views
    // when this transaction ends rather than up to a second later, which is
    // all a test needs to say of a sweep that runs minutes after a delete.
    await sql.query(`DELETE FROM "${schema}".events WHERE id % 100 <> 0; SELECT pg_stat_force_next_flush()`)

    // The usage-alert sweep's next pass over the account.
    invalidateAccountLimits()
    await evaluateAccountAlerts(userId)

    const after = await measureProjectDbSize(projectId)
    expect(after.basis).toBe('reusable_excluded')
    // The table keeps its pages on disk; what counts is what the rows use.
    expect(after.onDiskBytes).toBeGreaterThan(BigInt(4 * MB))
    expect(Number(after.bytes)).toBeLessThan(Number(before.bytes) / 4)

    invalidateRestrictions()
    const r = await accountRestriction(userId, 'db_bytes')
    expect(r.restricted).toBe(false)
    expect(r.overSince).toBeNull()
  }, 120_000)

  it('says how the restriction lifts by how size is measured', () => {
    const r = { restricted: true, overSince: new Date('2026-12-01T00:00:00Z'), graceEndsAt: new Date('2026-12-08T00:00:00Z') }
    expect(restrictionMessage('db_bytes', { ...r, sizeBasis: 'reusable_excluded' })).toContain(
      'Deleted rows stop counting once PostgreSQL has marked their space free, which Backenly asks it to do within minutes; indexes keep most of their size until they are rebuilt.',
    )
    expect(restrictionMessage('db_bytes', { ...r, sizeBasis: 'on_disk' })).toContain(
      'deleting rows usually does not lower the measured size',
    )
  })
})

describe('without the free space map', () => {
  it('measures the size on disk and declares the capability missing, with the remedy', async () => {
    await sql.query('DROP EXTENSION pg_freespacemap')
    resetCapabilityCache()
    try {
      const cap = await hasCapability('pg_freespacemap')
      expect(cap.available).toBe(false)
      expect(cap.remediation).toContain('CREATE EXTENSION IF NOT EXISTS pg_freespacemap')
      expect(cap.remediation).toContain('GRANT pg_stat_scan_tables')

      const reading = await measureProjectDbSize(projectId)
      expect(reading.basis).toBe('on_disk')
      expect(reading.bytes).toBe(reading.onDiskBytes)
      expect(reading.reusableBytes).toBe(BigInt(0))
      const physical = await sql.query(
        `SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::bigint AS n
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relkind IN ('r', 'm', 'p')`,
        [schema],
      )
      expect(reading.onDiskBytes).toBe(BigInt(physical.rows[0].n))
    } finally {
      await ensureExtension()
      resetCapabilityCache()
    }
  }, 60_000)
})

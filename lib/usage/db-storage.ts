/**
 * Measure how much database a project is actually using.
 *
 * This is product functionality, not billing. Knowing the size of a project's
 * workspace schema is how the backend reports storage in the dashboard and how
 * the quota kernel decides whether a metered plan has run out of room. Cloud
 * charges for the number; measuring it is the product's own job, and a
 * self-hoster is entitled to see it on infrastructure they own.
 *
 * It lived under lib/billing because billing was its first consumer. That is
 * not what it is.
 *
 * Fanning it out is a different thing. Measuring ONE project is product;
 * deciding WHICH projects to measure is control plane, so the scheduled sweep
 * below asks FleetScheduler for its targets and does not know how to find them
 * itself. Single-tenant answers with THE project, Cloud with its estate.
 */
import { prisma } from '@/lib/db/prisma'
import { projectSchemaPrefix, workspaceSchemaName } from '@/lib/security/workspace-schema'
import { recordUsage } from '@/lib/usage/ledger'
import { workspaceRawClient } from '@/lib/data-plane/regional'

function thisMonth(): string {
  return new Date().toISOString().slice(0, 7) // YYYY-MM
}

/**
 * How database size is measured on the database holding a project.
 *
 *   reusable_excluded  the size on disk less the space PostgreSQL has marked
 *                      free for reuse (the free space map, read through the
 *                      pg_freespacemap extension): what the data occupies.
 *   on_disk            the size on disk. Used where the extension is missing
 *                      or Backenly's role cannot read it, and declared as the
 *                      `pg_freespacemap` platform capability, so it is never
 *                      passed off as the other.
 *
 * Why not the size on disk alone: a DELETE does not shrink it. PostgreSQL keeps
 * the space of deleted rows for the table to reuse and returns it to the
 * operating system only from the very end of a table (PostgreSQL 16 docs,
 * 25.1.2); only VACUUM FULL, which locks the table, gives it back, and a
 * project's own logins cannot run it. An owner over the database limit who
 * deleted 99% of a table's rows was still exactly as far over, and the write
 * block that told them deletes still work never lifted.
 *
 * Space counts as free once VACUUM has recorded it in the free space map:
 * autovacuum does that by itself after large deletes, and reclaimReusableSpace
 * does it within minutes for an account over its limit. Indexes are the honest
 * exception: an index records only entirely empty pages as free, so after a
 * delete most of an index's size still counts until the index is rebuilt.
 */
export type DbSizeBasis = 'reusable_excluded' | 'on_disk'

export interface DbSizeReading {
  /** The measured size: what quotas compare and billing records. */
  bytes: bigint
  onDiskBytes: bigint
  /** Space marked free for reuse; 0 when it could not be read. */
  reusableBytes: bigint
  basis: DbSizeBasis
}

/** How database size is measured for this project right now. On a lookup error, the size on disk. */
export async function dbSizeBasis(projectId: string): Promise<DbSizeBasis> {
  try {
    const [{ assertProjectReachable }, { capabilityTargetOf, hasCapability }] = await Promise.all([
      import('@/lib/data-plane/regional'),
      import('@/lib/autonomy/platform-capabilities'),
    ])
    const placement = await assertProjectReachable(projectId)
    const cap = await hasCapability('pg_freespacemap', capabilityTargetOf(placement))
    return cap.available ? 'reusable_excluded' : 'on_disk'
  } catch {
    return 'on_disk'
  }
}

/**
 * On-disk bytes of every schema a project owns: its workspace schema and each
 * branch (or staging) schema of the same project. Tables, indexes and TOAST.
 *
 * The schemas are read from pg_namespace, matched as the canonical name or with
 * `left(nspname, length(prefix)) = prefix`, the same rule project deletion uses:
 * `_` is a LIKE wildcard and `workspace_` is full of them, so a LIKE here would
 * be one escaping mistake away from measuring another tenant.
 *
 * Measured on the database in the project's region. Asked of another region's
 * database, the schemas are simply absent and the answer is 0 bytes, which would
 * be recorded as the project's size for the quota check and for billing. A
 * region this process cannot reach throws instead, and nothing is recorded.
 */
export async function measureProjectDbBytes(projectId: string): Promise<bigint> {
  return (await measureProjectDbSize(projectId)).bytes
}

/** The project's database size, with how it was measured (see DbSizeBasis). */
export async function measureProjectDbSize(projectId: string): Promise<DbSizeReading> {
  const canonical = workspaceSchemaName(projectId)
  const prefix = projectSchemaPrefix(projectId)
  const db = await workspaceRawClient(projectId)
  if ((await dbSizeBasis(projectId)) === 'reusable_excluded') {
    try {
      // Every relation with storage that pg_total_relation_size counts: each
      // table and materialized view, its TOAST table, and their indexes.
      const rows = await db.$queryRaw<Array<{ total_bytes: bigint | null; reusable_bytes: bigint | null }>>`
        WITH rels AS (
          SELECT c.oid, c.relkind, c.reltoastrelid
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE (n.nspname = ${canonical} OR left(n.nspname, length(${prefix})) = ${prefix})
            AND c.relkind IN ('r', 'm', 'p')
        ), heaps AS (
          SELECT oid FROM rels WHERE relkind IN ('r', 'm')
          UNION ALL
          SELECT reltoastrelid FROM rels WHERE reltoastrelid <> 0
        ), stored AS (
          SELECT oid FROM heaps
          UNION ALL
          SELECT i.indexrelid FROM pg_index i
          JOIN pg_class ic ON ic.oid = i.indexrelid
          WHERE ic.relkind = 'i' AND i.indrelid IN (SELECT oid FROM heaps)
        )
        SELECT
          (SELECT COALESCE(SUM(pg_total_relation_size(oid)), 0) FROM rels)::bigint AS total_bytes,
          (SELECT COALESCE(SUM(f.avail), 0) FROM stored s CROSS JOIN LATERAL public.pg_freespace(s.oid::regclass) f)::bigint AS reusable_bytes`
      const onDiskBytes = BigInt(rows[0]?.total_bytes ?? 0)
      const reusable = BigInt(rows[0]?.reusable_bytes ?? 0)
      const reusableBytes = reusable > onDiskBytes ? onDiskBytes : reusable
      return { bytes: onDiskBytes - reusableBytes, onDiskBytes, reusableBytes, basis: 'reusable_excluded' }
    } catch (err) {
      // Declared available and still unreadable (the privilege was revoked
      // inside the capability cache's window): this reading is the size on
      // disk, and says so.
      console.warn(`[UsageTracker] free space could not be read for ${projectId}; measuring the size on disk:`, err instanceof Error ? err.message : String(err))
    }
  }
  const rows = await db.$queryRaw<Array<{ total_bytes: bigint | null }>>`
    SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::bigint AS total_bytes
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE (n.nspname = ${canonical} OR left(n.nspname, length(${prefix})) = ${prefix})
      AND c.relkind IN ('r', 'm', 'p')`
  const onDiskBytes = BigInt(rows[0]?.total_bytes ?? 0)
  return { bytes: onDiskBytes, onDiskBytes, reusableBytes: 0n, basis: 'on_disk' }
}

/**
 * How database size is measured for an account's projects: leaving out
 * reusable space only when it does for every project checked, since a text
 * that says deleting rows helps must be true of each of them.
 */
export async function accountDbSizeBasis(billingAccountId: string): Promise<DbSizeBasis> {
  const { accountProjectsWhere } = await import('@/lib/usage/account')
  const projects = await prisma.project.findMany({ where: accountProjectsWhere(billingAccountId), select: { id: true }, take: 20 })
  if (projects.length === 0) return 'on_disk'
  for (const p of projects) if ((await dbSizeBasis(p.id)) !== 'reusable_excluded') return 'on_disk'
  return 'reusable_excluded'
}

/** A table is vacuumed by reclaimReusableSpace at most once in this long. */
export const RECLAIM_EVERY_MS = 10 * 60_000

/** Dead rows a table must carry before reclaimReusableSpace vacuums it. */
export const RECLAIM_MIN_DEAD_ROWS = 1_000

const vacuumedAt = new Map<string, number>()

/**
 * Mark the space of a project's deleted rows free, so the next measurement
 * leaves it out: a plain VACUUM of each of its tables carrying at least
 * RECLAIM_MIN_DEAD_ROWS dead rows, each at most once in RECLAIM_EVERY_MS.
 * Returns the tables vacuumed.
 *
 * For an account over its database limit (lib/usage/alerts.ts). Autovacuum
 * marks the space of a large delete by itself, but not of a delete under a
 * fifth of a table (its default trigger), which is exactly what an owner a
 * little over their limit deletes. Plain VACUUM, never VACUUM FULL: it takes a
 * SHARE UPDATE EXCLUSIVE lock, so reads and writes carry on beside it; it
 * changes no row and no schema; and it is the same statement the bloat repair
 * runs (lib/ai/minimal-executor.ts, executeVacuumTable), on the same client.
 * Only useful where size leaves out reusable space, so it runs only there.
 */
export async function reclaimReusableSpace(projectId: string, now: number = Date.now()): Promise<string[]> {
  if ((await dbSizeBasis(projectId)) !== 'reusable_excluded') return []
  const schema = workspaceSchemaName(projectId)
  const db = await workspaceRawClient(projectId)
  const tables = await db.$queryRaw<Array<{ relname: string; dead: bigint }>>`
    SELECT relname, n_dead_tup::bigint AS dead
    FROM pg_stat_user_tables
    WHERE schemaname = ${schema} AND n_dead_tup >= ${RECLAIM_MIN_DEAD_ROWS}`
  const vacuumed: string[] = []
  for (const { relname } of tables) {
    const key = `${schema}.${relname}`
    if (now - (vacuumedAt.get(key) ?? 0) < RECLAIM_EVERY_MS) continue
    vacuumedAt.set(key, now)
    try {
      // VACUUM cannot run in a transaction block: one statement, autocommit.
      await db.$executeRawUnsafe(`VACUUM "${schema}"."${relname.replace(/"/g, '""')}"`)
      vacuumed.push(relname)
    } catch (err) {
      console.warn(`[UsageTracker] could not vacuum ${key}:`, err instanceof Error ? err.message : String(err))
    }
  }
  if (vacuumedAt.size > 10_000) vacuumedAt.clear()
  return vacuumed
}

/**
 * Snapshot one project's real database footprint.
 *
 * Writes two things from ONE measurement: ProjectUsage (the current month's
 * last reading, which the quota check reads) and a `db_bytes` gauge in the
 * usage ledger, which keeps each day's maximum for billing.
 *
 * Never throws: this runs on write paths and on a scheduled sweep, and a failed
 * measurement must not fail the mutation that triggered it.
 */
export async function snapshotProjectDbStorage(projectId: string, billingAccountId?: string | null): Promise<void> {
  const month = thisMonth()

  try {
    const totalBytes = await measureProjectDbBytes(projectId)
    const totalMb = Number(totalBytes) / (1024 * 1024)

    await prisma.projectUsage.upsert({
      where: { projectId_month: { projectId, month } },
      update: { dbStorageUsedMb: totalMb },
      create: { projectId, month, dbStorageUsedMb: totalMb },
    })
    recordUsage({ projectId, axis: 'db_bytes', quantity: totalBytes, source: 'pg', billingAccountId })
  } catch (err) {
    console.error(`[UsageTracker] DB storage snapshot failed for ${projectId}:`, err)
  }
}

/**
 * Snapshot every project a maintenance pass covers.
 *
 * The set comes from FleetScheduler; the measurement is the per-project
 * primitive above. This function therefore contains no enumeration at all,
 * which is the point: it used to live in lib/fleet/db-storage-sweep.ts and open
 * with `prisma.project.findMany`, and that query is the whole of what made it
 * control-plane code.
 *
 * allSettled rather than all: one project schema being mid-migration, locked or
 * already dropped must not abandon the rest of the sweep. A few projects at a
 * time (lib/scheduler/bounded.ts): each one measured opens its database, and a
 * project with a database of its own opens a database of its own.
 */
export async function snapshotScheduledDbStorage(): Promise<void> {
  const { getFleetScheduler } = await import('@/lib/edition')
  const { allSettledBounded } = await import('@/lib/scheduler/bounded')
  const targets = await getFleetScheduler().maintenanceTargets()
  // The ledger resolves each project's billing account (its organization on
  // Cloud) when it applies the batch; the target's owner is not that account.
  await allSettledBounded(targets, (t) => snapshotProjectDbStorage(t.id))
}

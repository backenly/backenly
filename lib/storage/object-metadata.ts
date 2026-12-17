/**
 * A STORED FILE'S RECORD IN THE PROJECT'S OWN DATABASE: storage_objects
 * ====================================================================
 *
 * Kept for a project whose security its own migrations manage
 * (lib/security/security-mode.ts): one row per file in a table of its schema,
 * so its own SQL can read what it stores, lock a file's row while it publishes
 * (SELECT ... FOR UPDATE), and recover from it. There it is the authoritative
 * copy of the file's metadata; the platform's storage_files row is how
 * Backenly serves the bytes.
 *
 *   id               the file's id (storage_files.id)
 *   bucket_id, bucket_name, path   where it is: its name in the bucket, as the app gave it
 *   size, mime_type, checksum_sha256, etag, version
 *   uploaded_by      the end user who sent it, or null for a server key
 *   created_at, updated_at, deleted_at, metadata
 *
 * Written by the storage service when a file is stored, replaced, deleted,
 * restored or removed for good, before the upload reports success. A write that
 * fails is logged and left to the reconciliation (reconcileStorageObjects),
 * which compares the table with storage_files and repairs any drift: a minute
 * later in the same process, since a bucket's policies may be asked about the
 * file (lib/storage/sql-policies.ts), and daily from the storage cleanup job,
 * for every customer-managed project.
 *
 * Row-level security is on with no policies, so no API role reads or writes it
 * unless the project's own migrations add a policy and a grant. The project's
 * owner role may read it and lock its rows (an UPDATE grant on `metadata`
 * alone, which SELECT ... FOR UPDATE needs), for the functions its migrations
 * write.
 *
 * Not kept for a project Backenly manages: a table appearing in its schema
 * would be a change it did not ask for.
 *
 * Backenly's table carries Backenly's comment (MARKED_PLATFORM_TABLES,
 * lib/changes/catalog.ts). A table of the same name the project made itself
 * is never written, read or reconciled (the reconciliation deletes rows it
 * does not know): every write refuses with StorageObjectsTableTaken, which
 * says to rename the project's table.
 */

import { prisma } from '@/lib/db/prisma'
import { sqlStateOf } from '@/lib/db/existing-rows'
import { workspaceRawClient, type WorkspaceRawClient } from '@/lib/data-plane/regional'
import { directAccessRoleNames } from '@/lib/services/direct-access'
import { withFileNames } from '@/lib/storage/file-names'
import { outsideAnyChange } from '@/lib/changes/context'
import { MARKED_PLATFORM_TABLES } from '@/lib/changes/catalog'

export const STORAGE_OBJECTS_TABLE = 'storage_objects'
/** The comment that makes a storage_objects table Backenly's. */
export const STORAGE_OBJECTS_MARKER = MARKED_PLATFORM_TABLES.find((m) => m.name === STORAGE_OBJECTS_TABLE)!.marker

/** The project schema has a storage_objects table of its own: Backenly keeps no record there. */
export class StorageObjectsTableTaken extends Error {
  readonly code = 'STORAGE_OBJECTS_TABLE_TAKEN'
  constructor(schema: string) {
    super(
      `${schema}.${STORAGE_OBJECTS_TABLE} is the project's own table, not Backenly's record of its files, so Backenly writes nothing to it. ` +
        `Rename it, and Backenly makes its own on the next upload or reconciliation.`,
    )
    this.name = 'StorageObjectsTableTaken'
  }
}

export interface StorageObjectRecord {
  id: string
  bucketId: string
  bucketName: string
  /** The file's name in its bucket, as the app gave it (never a regional stand-in). */
  path: string
  size: bigint | number
  mimeType: string | null
  checksumSha256?: string | null
  etag?: string | null
  version?: number
  uploadedBy?: string | null
  createdAt?: Date
  metadata?: Record<string, unknown> | null
}

const modeCache = new Map<string, { keeps: boolean; at: number }>()
const MODE_CACHE_MS = 10_000

/** Whether the project is customer-managed, so keeps storage_objects. Throws when that cannot be read. */
async function readKeeps(projectId: string): Promise<boolean> {
  const hit = modeCache.get(projectId)
  if (hit && Date.now() - hit.at < MODE_CACHE_MS) return hit.keeps
  const row = await prisma.project.findUnique({ where: { id: projectId }, select: { securityMode: true } })
  const keeps = row?.securityMode === 'customer'
  modeCache.set(projectId, { keeps, at: Date.now() })
  return keeps
}

/**
 * Whether the project keeps storage_objects: customer-managed. A read that
 * fails is no, so a passing fault never adds a table to a project that did not
 * ask for one, and is not remembered.
 */
export async function keepsStorageObjects(projectId: string): Promise<boolean> {
  return readKeeps(projectId).catch(() => false)
}

/** Forget the cached answers and the tables seen: for tests and tools. */
export function clearStorageObjectsCache(): void {
  modeCache.clear()
  ensured.clear()
}

const ensured = new Set<string>()
const quote = (name: string) => `"${name.replace(/"/g, '""')}"`

/**
 * How long a statement that changes storage_objects waits for another session to
 * let go of it: a dump, say. Every upload and read of the table waits behind one
 * that waits, so it gives up, and what needed it tries again later.
 */
export const TABLE_LOCK_WAIT = `SET LOCAL lock_timeout = 250`

/** One statement that changes the table, waiting for it no longer than that. */
async function alterBriefly(db: WorkspaceRawClient, statement: string): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(TABLE_LOCK_WAIT)
    await tx.$executeRawUnsafe(statement)
  })
}

/** Another session has the table, or changed it at the same moment: the same statement may go through a moment later. */
export function heldByAnotherSession(err: unknown): boolean {
  return ['55P03', '40P01'].includes(sqlStateOf(err) ?? '') || /tuple concurrently (?:updated|deleted)/.test(err instanceof Error ? err.message : '')
}

/**
 * The table, its index, row-level security on, and the owner role's
 * read-and-lock grant, where missing. Looked at once per schema in each process,
 * and `again` when the caller has reason to think it has gone since.
 */
export async function ensureStorageObjectsTable(db: WorkspaceRawClient, projectId: string, schema: string, again = false): Promise<void> {
  if (again) ensured.delete(schema)
  if (ensured.has(schema)) return
  const table = `${quote(schema)}.${quote(STORAGE_OBJECTS_TABLE)}`
  const tableText = table.replace(/'/g, "''")
  try {
    // Made, and marked as Backenly's, in one statement, and only where there
    // is no table of that name: never a comment on a table the project made.
    await db.$executeRawUnsafe(`DO $backenly$ BEGIN
      IF to_regclass('${tableText}') IS NULL THEN
      CREATE TABLE ${table} (
        id              uuid        PRIMARY KEY,
        bucket_id       text        NOT NULL,
        bucket_name     text        NOT NULL,
        path            text        NOT NULL,
        size            bigint      NOT NULL,
        mime_type       text,
        checksum_sha256 text,
        etag            text,
        version         integer     NOT NULL DEFAULT 1,
        uploaded_by     text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        metadata        jsonb       NOT NULL DEFAULT '{}'::jsonb
      );
      COMMENT ON TABLE ${table} IS '${STORAGE_OBJECTS_MARKER}';
      END IF;
    END $backenly$`)
  } catch (e) {
    // Made at the same moment by another upload: it is there.
    if (!['42P07', '23505'].includes(sqlStateOf(e) ?? '')) throw e
  }
  // Looked at before it is changed. Creating the index and turning row-level
  // security on lock the table against every upload, also where there is nothing
  // to do, and a grant waits for whoever is changing the table; this runs again
  // whenever a question finds something missing.
  const owner = directAccessRoleNames(projectId).owner
  const [has] = await db.$queryRawUnsafe<
    Array<{ note: string | null; indexed: boolean; secured: boolean; open: boolean; admits: boolean | null; lent: boolean }>
  >(
    `SELECT obj_description(c.oid, 'pg_class') AS note,
            EXISTS (SELECT 1 FROM pg_class i WHERE i.relnamespace = c.relnamespace AND i.relname = 'backenly_storage_objects_by_path') AS indexed,
            c.relrowsecurity AS secured,
            EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee = 0) AS open,
            (SELECT p.polroles @> ARRAY[(SELECT r.oid FROM pg_roles r WHERE r.rolname = current_user)] FROM pg_policy p
              WHERE p.polrelid = c.oid AND p.polname = 'storage_objects_backenly_writes') AS admits,
            NOT EXISTS (SELECT 1 FROM pg_roles o WHERE o.rolname = $2 AND NOT (
              has_table_privilege(o.oid, c.oid, 'SELECT') AND has_any_column_privilege(o.oid, c.oid, 'UPDATE')
              AND 2 = (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid
                        AND p.polname IN ('storage_objects_owner_reads', 'storage_objects_owner_updates')))) AS lent
       FROM pg_class c WHERE c.oid = to_regclass($1)`,
    table,
    owner,
  )
  if (has?.note !== STORAGE_OBJECTS_MARKER) throw new StorageObjectsTableTaken(schema)
  if (!has.indexed) {
    await alterBriefly(db, `CREATE INDEX IF NOT EXISTS "backenly_storage_objects_by_path" ON ${table} (bucket_id, path) WHERE deleted_at IS NULL`)
  }
  if (!has.secured) await alterBriefly(db, `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`)
  if (has.open) await db.$executeRawUnsafe(`REVOKE ALL ON ${table} FROM PUBLIC`)
  // Backenly writes the record as a member of the role that owns the table,
  // which row-level security does not hold to its policies until the table
  // forces it. A migration that forces it on every table would stop the record:
  // each upload stored, and no row for the project's own SQL to find. This
  // admits Backenly's role, and only it, either way.
  if (!has.admits) {
    await alterBriefly(
      db,
      // There, and for another role: this database came from one where Backenly connects as that one.
      has.admits === false
        ? `ALTER POLICY storage_objects_backenly_writes ON ${table} TO CURRENT_USER`
        : `CREATE POLICY storage_objects_backenly_writes ON ${table} FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true)`,
    ).catch((e: any) => {
      if (heldByAnotherSession(e)) throw e
      // Made at the same moment by another server: it is there.
      if (sqlStateOf(e) !== '42710') console.warn('[StorageObjects] Backenly\'s own policy was not made', { projectId, error: e?.message ?? String(e) })
    })
  }
  // The project's own functions read it and lock its rows as the owner role.
  // Row-level security is on, so the grant alone is not enough: the owner role
  // passes it while it owns the table, which the direct-access sync arranges
  // for every table that exists when it runs, but a table made after the sync
  // (the first upload after the read-write login was armed) belongs to the
  // platform until the next one, and showed the owner role no rows. The two
  // policies admit that role, and only it: the API roles have no grant.
  // Looked at before PUBLIC lost what it had, which may be all this role had.
  if (!has.lent || has.open) {
    const tableLiteral = table.replace(/'/g, "''")
    const schemaLiteral = schema.replace(/'/g, "''")
    await alterBriefly(
      db,
      `DO $$ BEGIN
         IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${owner}') THEN
           EXECUTE format('GRANT SELECT, UPDATE (metadata) ON %s TO %I', '${tableLiteral}', '${owner}');
           IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = '${schemaLiteral}'
                            AND tablename = '${STORAGE_OBJECTS_TABLE}' AND policyname = 'storage_objects_owner_reads') THEN
             EXECUTE format('CREATE POLICY storage_objects_owner_reads ON %s FOR SELECT TO %I USING (true)', '${tableLiteral}', '${owner}');
           END IF;
           IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = '${schemaLiteral}'
                            AND tablename = '${STORAGE_OBJECTS_TABLE}' AND policyname = 'storage_objects_owner_updates') THEN
             EXECUTE format('CREATE POLICY storage_objects_owner_updates ON %s FOR UPDATE TO %I USING (true) WITH CHECK (true)', '${tableLiteral}', '${owner}');
           END IF;
         END IF;
       END $$`,
    ).catch((e: any) => {
      if (heldByAnotherSession(e)) throw e
      console.warn(`[StorageObjects] ${projectId}: the owner role's grant was not made:`, e?.message ?? e)
    })
  }
  ensured.add(schema)
}

/** The table, made before any file is stored, so a project's own migrations can name it (lib/security/security-mode.ts). */
export async function makeStorageObjectsTable(projectId: string): Promise<void> {
  modeCache.delete(projectId)
  if (!(await keepsStorageObjects(projectId))) return
  await ensureStorageObjectsTable(await workspaceRawClient(projectId), projectId, `workspace_${projectId}`)
}

async function run(projectId: string, what: string, work: (db: WorkspaceRawClient, schema: string) => Promise<unknown>): Promise<void> {
  try {
    // Not knowing is a write that failed, repaired like any other: a file with no
    // record is one its own project's policies cannot find.
    if (!(await readKeeps(projectId))) return
    const db = await workspaceRawClient(projectId)
    const schema = `workspace_${projectId}`
    try {
      await ensureStorageObjectsTable(db, projectId, schema)
      await work(db, schema)
    } catch (e) {
      // The table went away since this process last saw it: made again, once.
      if (sqlStateOf(e) !== '42P01') throw e
      ensured.delete(schema)
      await ensureStorageObjectsTable(db, projectId, schema)
      await work(db, schema)
    }
  } catch (e: any) {
    if (e instanceof StorageObjectsTableTaken) {
      console.error('[StorageObjects] %s: %s was not recorded: %s', projectId, what, e.message)
      return
    }
    console.error('[StorageObjects] %s: %s was not recorded; the reconciliation will repair it:', projectId, what, e?.message ?? e)
    repairSoon(projectId)
  }
}

const REPAIR_AFTER_MS = 60_000
const REPAIR_AT_MOST_MS = 60 * 60_000
const toRepair = new Set<string>()
/** How long the next repair of a project waits: longer each time one fails, as where the project's own constraint refuses the record. */
const repairWaits = new Map<string, number>()

/** Reconcile the project in a minute: once, however many of its writes failed until then. A pass that fails too is left to the next failed write, or the daily one. */
function repairSoon(projectId: string): void {
  if (toRepair.has(projectId)) return
  toRepair.add(projectId)
  const wait = repairWaits.get(projectId) ?? REPAIR_AFTER_MS
  // Its own work, whatever request it was scheduled from (lib/changes/context.ts).
  const timer = outsideAnyChange(() =>
    setTimeout(() => {
      toRepair.delete(projectId)
      reconcileStorageObjects(projectId).then(
        () => repairWaits.delete(projectId),
        (e: any) => {
          repairWaits.set(projectId, Math.min(wait * 2, REPAIR_AT_MOST_MS))
          console.error('[StorageObjects] The repair failed', { projectId, error: e?.message ?? String(e) })
        },
      )
    }, wait),
  )
  timer.unref?.()
}

const table = (schema: string) => `${quote(schema)}.${quote(STORAGE_OBJECTS_TABLE)}`

/** A file stored, or stored again (restored, replaced in place): its row as it is now. */
export async function recordStorageObject(projectId: string, rec: StorageObjectRecord): Promise<void> {
  await run(projectId, `file ${rec.id}`, (db, schema) =>
    db.$executeRawUnsafe(
      `INSERT INTO ${table(schema)}
         (id, bucket_id, bucket_name, path, size, mime_type, checksum_sha256, etag, version, uploaded_by, created_at, metadata)
       VALUES ($1::uuid, $2, $3, $4, $5::bigint, $6, $7, $8, $9, $10, $11, $12::jsonb)
       ON CONFLICT (id) DO UPDATE SET
         bucket_id = EXCLUDED.bucket_id, bucket_name = EXCLUDED.bucket_name, path = EXCLUDED.path,
         size = EXCLUDED.size, mime_type = EXCLUDED.mime_type,
         checksum_sha256 = COALESCE(EXCLUDED.checksum_sha256, ${table(schema)}.checksum_sha256),
         etag = COALESCE(EXCLUDED.etag, ${table(schema)}.etag),
         version = EXCLUDED.version, uploaded_by = EXCLUDED.uploaded_by,
         updated_at = now(), deleted_at = NULL`,
      rec.id,
      rec.bucketId,
      rec.bucketName,
      rec.path,
      String(rec.size),
      rec.mimeType,
      rec.checksumSha256 ?? null,
      rec.etag ?? null,
      rec.version ?? 1,
      rec.uploadedBy ?? null,
      rec.createdAt ?? new Date(),
      JSON.stringify(rec.metadata ?? {}),
    ),
  )
}

/** A file deleted (it can still be restored): its row says when. */
export async function markStorageObjectDeleted(projectId: string, fileId: string, at: Date = new Date()): Promise<void> {
  await run(projectId, `the deletion of file ${fileId}`, (db, schema) =>
    db.$executeRawUnsafe(`UPDATE ${table(schema)} SET deleted_at = $2, updated_at = now() WHERE id = $1::uuid`, fileId, at),
  )
}

/** A deleted file restored. */
export async function markStorageObjectRestored(projectId: string, fileId: string): Promise<void> {
  await run(projectId, `the restore of file ${fileId}`, (db, schema) =>
    db.$executeRawUnsafe(`UPDATE ${table(schema)} SET deleted_at = NULL, updated_at = now() WHERE id = $1::uuid`, fileId),
  )
}

/** A file removed for good: its row goes too. */
export async function removeStorageObject(projectId: string, fileId: string): Promise<void> {
  await run(projectId, `the removal of file ${fileId}`, (db, schema) =>
    db.$executeRawUnsafe(`DELETE FROM ${table(schema)} WHERE id = $1::uuid`, fileId),
  )
}

/** Statuses of a row that is not a stored file yet, or never became one. */
const IN_FLIGHT = new Set(['pending', 'uploading', 'aborted', 'failed', 'conflict'])

export interface StorageObjectsReconciliation {
  inserted: number
  updated: number
  removed: number
}

/**
 * Bring storage_objects to what storage_files says: a row for every stored
 * file (deleted ones with their deleted_at), none for a file removed for good.
 * Null for a project that does not keep the table.
 */
export async function reconcileStorageObjects(projectId: string): Promise<StorageObjectsReconciliation | null> {
  if (!(await keepsStorageObjects(projectId))) return null
  const db = await workspaceRawClient(projectId)
  const schema = `workspace_${projectId}`
  // Looked at again, not taken from memory: this deletes rows it does not
  // know, so it must be Backenly's table now, not one the project put in its
  // place since this process last looked.
  ensured.delete(schema)
  await ensureStorageObjectsTable(db, projectId, schema)

  // The records before the files. A file is the platform's before it has a
  // record, so every record read here has its file among those read next, and
  // one that has none is of a file removed for good. Read the other way round, a
  // file stored in between had a record and no file, and lost the record.
  const rows = await db.$queryRawUnsafe<Array<{ id: string; path: string; size: string; deleted_at: Date | null }>>(
    `SELECT id::text AS id, path, size::text AS size, deleted_at FROM ${table(schema)}`,
  )
  const files = await prisma.storageFile.findMany({
    where: { projectId },
    select: {
      id: true, bucketId: true, name: true, size: true, mimeType: true, version: true, uploadedBy: true,
      createdAt: true, deletedAt: true, metadata: true, bucket: { select: { name: true } },
    },
  })
  const stored = files.filter((f) => !IN_FLIGHT.has(String((f.metadata as { status?: unknown } | null)?.status ?? '')))
  const named = await withFileNames(projectId, stored.map((f) => ({ ...f, originalName: '' })))
  const byId = new Map(rows.map((r) => [r.id, r]))
  const result: StorageObjectsReconciliation = { inserted: 0, updated: 0, removed: 0 }

  for (const f of named) {
    const have = byId.get(f.id)
    byId.delete(f.id)
    const deletedAt = f.deletedAt ?? null
    const same =
      have &&
      have.path === f.name &&
      have.size === String(f.size) &&
      (have.deleted_at?.getTime() ?? null) === (deletedAt?.getTime() ?? null)
    if (same) continue
    const meta = (f.metadata ?? {}) as { checksumSha256?: unknown; etag?: unknown }
    await db.$executeRawUnsafe(
      `INSERT INTO ${table(schema)}
         (id, bucket_id, bucket_name, path, size, mime_type, checksum_sha256, etag, version, uploaded_by, created_at, deleted_at)
       VALUES ($1::uuid, $2, $3, $4, $5::bigint, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (id) DO UPDATE SET
         bucket_id = EXCLUDED.bucket_id, bucket_name = EXCLUDED.bucket_name, path = EXCLUDED.path, size = EXCLUDED.size,
         mime_type = EXCLUDED.mime_type, version = EXCLUDED.version, uploaded_by = EXCLUDED.uploaded_by,
         deleted_at = EXCLUDED.deleted_at, updated_at = now()`,
      f.id,
      f.bucketId,
      f.bucket.name,
      f.name,
      String(f.size),
      f.mimeType,
      typeof meta.checksumSha256 === 'string' ? meta.checksumSha256 : null,
      typeof meta.etag === 'string' ? meta.etag : null,
      f.version,
      f.uploadedBy,
      f.createdAt,
      deletedAt,
    )
    if (have) result.updated++
    else result.inserted++
  }
  // Rows whose file is gone for good.
  for (const orphan of byId.keys()) {
    await db.$executeRawUnsafe(`DELETE FROM ${table(schema)} WHERE id = $1::uuid`, orphan)
    result.removed++
  }
  return result
}

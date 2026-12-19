/**
 * SUPABASE'S NAMES FOR THE PARTS OF A FILE'S PATH: THE storage SCHEMA
 * ===================================================================
 *
 * A Supabase storage policy reads a path with three functions, most often to
 * keep each person to a folder of their own:
 *
 *   (storage.foldername(name))[1] = auth.uid()::text
 *
 *   storage.foldername('a/b/c.png')   {a,b}, the folders in order
 *   storage.filename('a/b/c.png')     c.png
 *   storage.extension('a/b/c.png')    png; a name with no dot is its own
 *
 * They answer as Supabase's own do, for a project's policies on storage_objects
 * (lib/storage/sql-policies.ts). Made beside the auth schema, in the same
 * databases and for the same reasons (lib/postgrest/auth-schema.ts): only where
 * one project has the database to itself, and never over a `storage` schema
 * somebody else made there. They work on the text they are given and read
 * nothing, so anyone may call them.
 */

import type { WorkspaceRawClient } from '@/lib/data-plane/regional'
import { outsideSqlCapture } from '@/lib/execution/sql-recorder'

export const STORAGE_SCHEMA = 'storage'

/** The comment that makes a `storage` schema Backenly's. */
export const STORAGE_SCHEMA_MARKER = 'backenly:storage'

const PARTS = `string_to_array(name, '/')`
const LAST = `(${PARTS})[array_length(${PARTS}, 1)]`

const HELPERS: ReadonlyArray<{ name: string; returns: string; body: string }> = [
  { name: 'foldername', returns: 'text[]', body: `SELECT (${PARTS})[1:array_length(${PARTS}, 1) - 1]` },
  { name: 'filename', returns: 'text', body: `SELECT ${LAST}` },
  { name: 'extension', returns: 'text', body: `SELECT reverse(split_part(reverse(${LAST}), '.', 1))` },
]

/** The statements that make the schema and its functions, in order. Safe to run over what is there. */
export function storageSchemaStatements(): string[] {
  return [
    `CREATE SCHEMA IF NOT EXISTS ${STORAGE_SCHEMA}`,
    `COMMENT ON SCHEMA ${STORAGE_SCHEMA} IS '${STORAGE_SCHEMA_MARKER}'`,
    `GRANT USAGE ON SCHEMA ${STORAGE_SCHEMA} TO PUBLIC`,
    ...HELPERS.map(
      (h) =>
        `CREATE OR REPLACE FUNCTION ${STORAGE_SCHEMA}.${h.name}(name text) RETURNS ${h.returns} LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $storage$${h.body}$storage$`,
    ),
  ]
}

type Standing = 'ours' | 'missing' | 'not_ours'

/** What the database has: 'missing' also for a schema of ours that lacks a function, or has an earlier body of one. */
async function standing(db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>): Promise<Standing> {
  const [row] = await db.$queryRawUnsafe<Array<{ exists: boolean; marker: string | null; bodies: unknown }>>(
    `SELECT n.oid IS NOT NULL AS exists,
            obj_description(n.oid, 'pg_namespace') AS marker,
            (SELECT jsonb_object_agg(p.proname, p.prosrc) FROM pg_proc p WHERE p.pronamespace = n.oid AND p.pronargs = 1) AS bodies
       FROM (SELECT 1) one LEFT JOIN pg_namespace n ON n.nspname = '${STORAGE_SCHEMA}'`,
  )
  if (!row?.exists) return 'missing'
  if (row.marker !== STORAGE_SCHEMA_MARKER) return 'not_ours'
  const bodies = (row.bodies as Record<string, string> | null) ?? {}
  return HELPERS.every((h) => bodies[h.name] === h.body) ? 'ours' : 'missing'
}

/** Arbitrary and fixed: the advisory lock for installing a database's storage schema ('stor'). */
const STORAGE_SCHEMA_LOCK = 0x73746f72

/**
 * Make the schema where it is missing or out of date, in one transaction under
 * a lock; one read where it is in place. Outside the record of a change that
 * happens to be open, which is of what the project did. The caller has settled
 * that the database is one project's own (ensureAuthSchema). Answers whether the
 * schema is Backenly's now.
 */
export async function ensureStorageSchema(db: WorkspaceRawClient): Promise<boolean> {
  const before = await standing(db)
  if (before !== 'missing') return before === 'ours'
  return outsideSqlCapture(() =>
    db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock($1::bigint)`, STORAGE_SCHEMA_LOCK)
        const now = await standing(tx)
        if (now !== 'missing') return now === 'ours'
        for (const statement of storageSchemaStatements()) await tx.$executeRawUnsafe(statement)
        return true
      },
      { maxWait: 10_000, timeout: 30_000 },
    ),
  )
}

/** Whether this database has a `storage` schema and it is Backenly's: what a dump of the project takes with it. */
export async function storageSchemaIsOurs(db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>): Promise<boolean> {
  return (await standing(db)) === 'ours'
}

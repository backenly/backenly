/**
 * A BUCKET WHOSE ACCESS THE PROJECT'S OWN POLICIES DECIDE
 * =======================================================
 *
 * On a project whose security its own migrations manage
 * (lib/security/security-mode.ts), a bucket's reads, its uploads, or both can be
 * set to `policies`. Row-level security on `storage_objects`, the project's
 * record of its files (lib/storage/object-metadata.ts), then decides each one,
 * as it does on Supabase's storage.objects:
 *
 *   CREATE POLICY "Own folder" ON storage_objects FOR INSERT TO authenticated
 *     WITH CHECK (bucket_name = 'photos' AND (storage.foldername(path))[1] = auth.uid()::text);
 *
 *   read, list, link   SELECT on the file's row
 *   upload             INSERT of the row the upload would make, and UPDATE of
 *                      the one it replaces, to what it would become, where the
 *                      bucket replaces files
 *   delete             DELETE of the file's row
 *
 * ── Asked as the caller, by the database that will be asked ─────────────────
 *
 * The question goes through the project's own PostgREST, as an rpc call goes
 * (server/routes/rpc-handler.ts): it is the one connection that can become
 * `authenticated` or `anon`, and it carries the caller's verified claims, so
 * auth.uid(), auth.jwt() and backenly_session_is_live() answer in a storage
 * policy exactly as they do everywhere else. The application's own role is
 * neither, and is never asked.
 *
 * A write is tried, not predicted: backenly_storage_may makes the change as the
 * caller and takes it back, so WITH CHECK, USING, grants, constraints and the
 * project's own triggers all have their say (Supabase's storage asks the same
 * way). It leaves no row. Backenly writes the real one, once the file is stored.
 *
 * ── What the API roles can do to the table ───────────────────────────────────
 *
 * A policy is only asked of a role that holds the privilege, so when a bucket
 * first uses its policies, authenticated is granted the table, and anon the
 * reading of it, since a visitor never writes. Row-level security is on and
 * starts with no policy, so the grant opens nothing by itself. Two things are
 * put on the table with it, so that it opens nothing else either:
 *
 *   backenly_storage_guard          a trigger that refuses any change an API role
 *                                   makes outside the question above: a row says a
 *                                   file is stored, so nobody writes one by hand.
 *   storage_objects_not_over_rest   a restrictive policy that shows an API role no
 *                                   row of it in a REST request that selects from
 *                                   it, by its name or through a table that
 *                                   references it. A rule on another table, a
 *                                   view or a function of the project's still
 *                                   reads it as the caller may.
 *
 * The grants are made once, and a privilege the project's migrations take away
 * after that stays away, its holder refused. The trigger and the policy are put
 * back whenever one is gone, a migration that drops every policy on the table
 * included. The schema itself is never granted: a project that closed it to
 * visitors keeps it closed.
 *
 * ── When there is no yes or no ───────────────────────────────────────────────
 *
 * Nothing is allowed either way, and which of the two it was is said:
 *
 *   the project's SQL failed   a policy that casts a folder that is no uuid, or
 *                              reads a table the caller may not. Refused in
 *                              PostgreSQL's own words, without the value that
 *                              broke it, which may be of a file the caller may
 *                              not see; asking again changes nothing
 *                              (StoragePolicyFailed where a page of files or one
 *                              file was asked for, which would otherwise read as
 *                              having none).
 *   it could not be asked      StoragePolicyUnavailable, which every door
 *                              answers 503.
 *
 * A project switched back to Backenly's own security keeps no record to ask, so
 * its `policies` buckets refuse everyone but its server and its team.
 *
 * A service-role key and the project's team are not asked, as under every other
 * rule (lib/storage/access-policy.ts, lib/storage/upload-access.ts). Nor is a
 * signed link: making it was the question.
 */

import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { STORAGE_NOT_OVER_REST } from '@/lib/changes/catalog'
import { projectPostgrest, workspaceRawClient, type WorkspaceRawClient } from '@/lib/data-plane/regional'
import { buildUpstreamHeaders, internalClaimsFor, mintInternalToken } from '@/lib/postgrest/gateway'
import { rpcUpstreamUrl } from '@/lib/postgrest/rpc'
import { retrySchemaCacheRefusals } from '@/lib/postgrest/schema-cache-retry'
import { directAccessRoleNames, syncDirectAccessGrants } from '@/lib/services/direct-access'
import type { EndUserSqlClaims } from '@/lib/services/rls-session'
import { mayRead, normalisePolicy, type AccessDecision, type Reader, type StoredObject } from '@/lib/storage/access-policy'
import { STORED_FILES } from '@/lib/storage/file-listing'
import { storedFileName } from '@/lib/storage/file-names'
import {
  ensureStorageObjectsTable,
  heldByAnotherSession,
  keepsStorageObjects,
  reconcileStorageObjects,
  STORAGE_OBJECTS_TABLE,
  StorageObjectsTableTaken,
  TABLE_LOCK_WAIT,
} from '@/lib/storage/object-metadata'

export type StorageOperation = 'read' | 'create' | 'replace' | 'delete'

/** Who is asking, as the runtime verified them. No end user: the anonymous role. */
export interface StorageCaller {
  endUserId?: string | null
  endUserRole?: string | null
  endUserClaims?: EndUserSqlClaims | null
}

export interface PolicyAnswer {
  allowed: boolean
  /** Why, where the project's own SQL said: what it raised (RAISE EXCEPTION), or how it failed. */
  said?: string
}

/** The project's policies could not be asked, so nothing was allowed. */
export class StoragePolicyUnavailable extends Error {
  readonly code = 'STORAGE_POLICY_UNAVAILABLE'
  readonly status = 503
  constructor(detail: string) {
    super(`This project's storage policies could not be checked just now, so nothing was allowed. Try again. (${detail})`)
    this.name = 'StoragePolicyUnavailable'
  }
}

/** A policy on storage_objects failed as it was asked what the caller may see, so nothing was shown. */
export class StoragePolicyFailed extends Error {
  readonly code = 'STORAGE_POLICY_FAILED'
  readonly status = 403
  constructor(said: string) {
    super(`A policy on storage_objects failed, so nothing was shown: ${said}`)
    this.name = 'StoragePolicyFailed'
  }
}

/** The answer either of the two gives at a door, or null for any other error. */
export function storagePolicyProblem(err: unknown): { status: number; code: string; message: string } | null {
  return err instanceof StoragePolicyUnavailable || err instanceof StoragePolicyFailed
    ? { status: err.status, code: err.code, message: err.message }
    : null
}

/** A bucket cannot be given to policies on this project. */
export class StoragePoliciesNotOffered extends Error {
  readonly code = 'CUSTOMER_MANAGED_ONLY'
  readonly status = 409
  constructor() {
    super(
      "Your own policies can decide a bucket's access once this project's security is managed by its migrations " +
        '(Settings, under Security: "Security managed by your migrations"): they are written on storage_objects, which only such a project has.',
    )
    this.name = 'StoragePoliciesNotOffered'
  }
}

/** Another session has storage_objects, or a table handed over before it, so it could not be made ready for policies. */
export class StorageObjectsInUse extends Error {
  readonly code = 'STORAGE_OBJECTS_IN_USE'
  readonly status = 409
  constructor() {
    super(
      `Another session is using this project's tables, a dump or a long query say, so ${STORAGE_OBJECTS_TABLE} could not be made ready for your policies. Try again in a minute.`,
    )
    this.name = 'StorageObjectsInUse'
  }
}

/** Why a bucket could not be given to policies, where the project can do something about it; null for any other error. */
export function storagePoliciesRefusal(err: unknown): { status: number; code: string; message: string } | null {
  if (err instanceof StoragePoliciesNotOffered || err instanceof StorageObjectsInUse) {
    return { status: err.status, code: err.code, message: err.message }
  }
  if (err instanceof StorageObjectsTableTaken) {
    return {
      status: 409,
      code: err.code,
      message:
        `Your own policies are written on Backenly's ${STORAGE_OBJECTS_TABLE} table, and this project has a table of its own with that name. ` +
        'Rename yours, then set the bucket again.',
    }
  }
  return null
}

const MAY = 'backenly_storage_may'
const LIST = 'backenly_storage_list'
const GUARD = 'backenly_storage_guard'
const API_ROLES = ['anon', 'authenticated', 'service_role'] as const
/** backenly_storage_may raises this to take back what it tried. No PostgreSQL error uses the class. */
const TAKE_BACK = 'BK001'

const qi = (name: string) => `"${name.replace(/"/g, '""')}"`

/**
 * The functions behind the question, with their bodies. Neither sets a
 * search_path: the project's own policies and triggers run inside them and find
 * their tables by the path PostgREST gives every request. Everything named here
 * is named in full.
 */
function functionsFor(schema: string): Array<{ name: string; head: string; body: string }> {
  const t = `${qi(schema)}.${qi(STORAGE_OBJECTS_TABLE)}`
  // Not on a table made again since, put back by a restore, or cleared of its policies.
  const tableOid = `'${t.replace(/'/g, "''")}'::regclass`
  const guarded = `IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = ${tableOid} AND g.tgname = '${GUARD}')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = ${tableOid} AND p.polname = '${STORAGE_NOT_OVER_REST}') THEN
    RAISE EXCEPTION '${GUARD} is not on ${STORAGE_OBJECTS_TABLE}' USING ERRCODE = 'undefined_object';
  END IF;`
  // About this table: a policy's no, or a privilege the project took away.
  // About anything else: a policy reads what the caller may not. Say so.
  const aboutThisTable = `position('${STORAGE_OBJECTS_TABLE}' IN SQLERRM) > 0`
  return [
    {
      name: MAY,
      head: `(p_operation text, p_object jsonb) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER`,
      body: `
DECLARE
  touched bigint := 0;
BEGIN
  ${guarded}
  BEGIN
    PERFORM set_config('backenly.storage_question', 'on', true);
    IF p_operation = 'read' THEN
      SELECT count(*) INTO touched FROM ${t} o WHERE o.id = (p_object ->> 'id')::uuid AND o.deleted_at IS NULL;
    ELSIF p_operation = 'create' THEN
      INSERT INTO ${t} (id, bucket_id, bucket_name, path, size, mime_type, checksum_sha256, uploaded_by)
      VALUES ((p_object ->> 'id')::uuid, p_object ->> 'bucket_id', p_object ->> 'bucket_name', p_object ->> 'path',
              (p_object ->> 'size')::bigint, p_object ->> 'mime_type', p_object ->> 'checksum_sha256', p_object ->> 'uploaded_by');
      GET DIAGNOSTICS touched = ROW_COUNT;
    ELSIF p_operation = 'replace' THEN
      -- To what it would become, so a check sees the file that takes its place.
      UPDATE ${t} o
         SET size = (p_object ->> 'size')::bigint, mime_type = p_object ->> 'mime_type', checksum_sha256 = p_object ->> 'checksum_sha256',
             uploaded_by = p_object ->> 'uploaded_by', updated_at = now()
       WHERE o.id = (p_object ->> 'replaces')::uuid AND o.deleted_at IS NULL;
      GET DIAGNOSTICS touched = ROW_COUNT;
    ELSIF p_operation = 'delete' THEN
      DELETE FROM ${t} o WHERE o.id = (p_object ->> 'id')::uuid AND o.deleted_at IS NULL;
      GET DIAGNOSTICS touched = ROW_COUNT;
    ELSE
      RAISE EXCEPTION 'unknown storage operation %', p_operation USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RAISE EXCEPTION 'asked' USING ERRCODE = '${TAKE_BACK}';
  EXCEPTION
    WHEN SQLSTATE '${TAKE_BACK}' THEN RETURN touched > 0;
    WHEN insufficient_privilege THEN
      IF ${aboutThisTable} THEN RETURN false; END IF;
      RAISE;
  END;
END
`,
    },
    {
      name: LIST,
      head: `(p_bucket_id text, p_prefix text, p_limit int, p_offset int) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER`,
      body: `
DECLARE
  answer jsonb;
BEGIN
  ${guarded}
  BEGIN
    PERFORM set_config('backenly.storage_question', 'on', true);
    WITH seen AS (
      SELECT o.id, o.created_at FROM ${t} o
       WHERE o.bucket_id = p_bucket_id AND o.deleted_at IS NULL AND (p_prefix IS NULL OR starts_with(o.path, p_prefix))
    ), page AS (
      SELECT id, created_at FROM seen ORDER BY created_at DESC, id DESC LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object('total', (SELECT count(*) FROM seen),
                              'ids', (SELECT coalesce(jsonb_agg(id ORDER BY created_at DESC, id DESC), '[]'::jsonb) FROM page))
      INTO answer;
    RAISE EXCEPTION 'asked' USING ERRCODE = '${TAKE_BACK}';
  EXCEPTION
    WHEN SQLSTATE '${TAKE_BACK}' THEN RETURN answer;
    WHEN insufficient_privilege THEN
      IF ${aboutThisTable} THEN RETURN '{"total": 0, "ids": []}'::jsonb; END IF;
      RAISE;
  END;
END
`,
    },
    {
      name: GUARD,
      head: `() RETURNS trigger LANGUAGE plpgsql`,
      body: `
BEGIN
  IF current_user IN (${API_ROLES.map((r) => `'${r}'`).join(', ')}) AND coalesce(current_setting('backenly.storage_question', true), '') <> 'on' THEN
    RAISE EXCEPTION '${STORAGE_OBJECTS_TABLE} says which files are stored: it is changed by storing and deleting files, not directly'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
`,
    },
  ]
}

/** Arbitrary and fixed: the advisory lock namespace for installing one schema's storage question ('stpl'). */
const INSTALL_LOCK = 0x7374706c
const installed = new Set<string>()

/** A look taken again for one schema, shared by the questions that arrive while it runs. */
const lookingAgain = new Map<string, Promise<boolean>>()

/**
 * When the API roles' grants go on a table that has no guard. `make`: a bucket is
 * being given to the policies. `if_none`: a question found the guard gone; a table
 * made again has no grants, and one that has any has the project's. `leave`: a
 * restore has just put back the ones the replaced table had.
 */
type GrantsOn = 'make' | 'if_none' | 'leave'

/**
 * The functions, where one is missing or out of date, the guard and the policy,
 * where either is, and with the guard the API roles' grants on storage_objects.
 * With the guard in place those were made, and any the table lacks since is one
 * the project's migrations took away. Looked at once per schema in each process,
 * and `again` when a question found one missing. Answers whether it made anything.
 */
async function installQuestion(
  db: WorkspaceRawClient,
  projectId: string,
  schema: string,
  { again = false, grants = 'if_none' as GrantsOn } = {},
): Promise<boolean> {
  if (again) installed.delete(schema)
  if (installed.has(schema)) return false
  await ensureStorageObjectsTable(db, projectId, schema, again)
  const functions = functionsFor(schema)
  const table = `${qi(schema)}.${qi(STORAGE_OBJECTS_TABLE)}`
  const made = await db.$transaction(
    async (tx) => {
      let made = false
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock($1::int4, hashtext($2))`, INSTALL_LOCK, schema)
      await tx.$executeRawUnsafe(TABLE_LOCK_WAIT)
      const have = await tx.$queryRawUnsafe<Array<{ name: string; body: string; open: boolean }>>(
        `SELECT p.proname AS name, p.prosrc AS body, has_function_privilege('public', p.oid, 'EXECUTE') AS open
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = ANY($2::name[])`,
        schema,
        functions.map((f) => f.name),
      )
      for (const f of functions) {
        if (have.some((h) => h.name === f.name && h.body === f.body && h.open)) continue
        await tx.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ${qi(schema)}.${qi(f.name)}${f.head} AS $storage$${f.body}$storage$`)
        await tx.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION ${qi(schema)}.${qi(f.name)} TO PUBLIC`)
        made = true
      }
      const [state] = await tx.$queryRawUnsafe<Array<{ guarded: boolean; kept: boolean; held: boolean | null }>>(
        `SELECT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = to_regclass($1) AND t.tgname = '${GUARD}') AS guarded,
                EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = to_regclass($1) AND p.polname = '${STORAGE_NOT_OVER_REST}') AS kept,
                (SELECT bool_or(has_table_privilege(r.oid, to_regclass($1), p.name))
                   FROM pg_roles r CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p(name)
                  WHERE r.rolname IN ('anon', 'authenticated')) AS held`,
        table,
      )
      // The guard and the policy before the grants: no role ever holds the table without them.
      if (!state?.guarded) {
        await tx.$executeRawUnsafe(
          `CREATE TRIGGER ${GUARD} BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${qi(schema)}.${qi(GUARD)}()`,
        )
        made = true
      }
      if (!state?.kept) {
        // PostgREST sets request.path for every request, and names a table it
        // selects from in quotes in the statement it sends, however the request
        // named it. A rule on another table reads this one too, and its text is in
        // no statement. Asked once a query, not once a row.
        await tx.$executeRawUnsafe(
          `CREATE POLICY ${STORAGE_NOT_OVER_REST} ON ${table} AS RESTRICTIVE FOR SELECT TO ${API_ROLES.join(', ')}
             USING ((SELECT coalesce(current_setting('backenly.storage_question', true), '') = 'on'
                         OR coalesce(current_setting('request.path', true), '') = ''
                         OR position('${qi(STORAGE_OBJECTS_TABLE)}' IN current_query()) = 0))`,
        )
        made = true
      }
      if (!state?.guarded && (grants === 'make' || (grants === 'if_none' && !state?.held))) {
        await tx.$executeRawUnsafe(`GRANT SELECT ON ${table} TO anon`)
        await tx.$executeRawUnsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO authenticated`)
      }
      // A project database's event trigger says this for the functions; a
      // database without it would leave PostgREST not knowing them.
      if (made || again) await tx.$executeRawUnsafe(`NOTIFY pgrst, 'reload schema'`)
      return made
    },
    { maxWait: 10_000, timeout: 30_000 },
  )
  installed.add(schema)
  return made
}

/** installQuestion again, once for all the questions that ask for it at the same moment. */
function lookAgain(db: WorkspaceRawClient, projectId: string, schema: string): Promise<boolean> {
  const running = lookingAgain.get(schema)
  if (running) return running
  const look = installQuestion(db, projectId, schema, { again: true }).finally(() => lookingAgain.delete(schema))
  lookingAgain.set(schema, look)
  return look
}

/**
 * `work`, which needs storage_objects to itself for a moment: tried again for a
 * few seconds while another session has it, uploads going through in between,
 * and refused then (StorageObjectsInUse).
 */
async function onceItIsFree(work: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await work()
      return
    } catch (err) {
      if (!heldByAnotherSession(err)) throw err
      if (attempt === 5) throw new StorageObjectsInUse()
      await new Promise((resolve) => setTimeout(resolve, 600))
    }
  }
}

/**
 * Hand storage_objects to the project's owner role, as the grants sync hands it
 * every table, so the project's next migration can write policies on it. Throws
 * where that could not be done: a bucket whose project cannot write its policies
 * is closed to everyone. Another table the sync could not have is the next
 * pass's (refreshLoginAccess). Nothing to do without a read-write login:
 * Backenly runs such a project's migrations, as the role that has the table.
 */
async function handOver(db: WorkspaceRawClient, projectId: string, schema: string): Promise<void> {
  if ((await prisma.databaseCredential.count({ where: { projectId, mode: 'READ_WRITE' } })) === 0) return
  try {
    await syncDirectAccessGrants(projectId, { brief: true })
  } catch (err) {
    const [table] = await db.$queryRawUnsafe<Array<{ theirs: boolean }>>(
      `SELECT pg_get_userbyid(c.relowner) = $2 AS theirs FROM pg_class c WHERE c.oid = to_regclass($1)`,
      `${qi(schema)}.${qi(STORAGE_OBJECTS_TABLE)}`,
      directAccessRoleNames(projectId).owner,
    )
    if (!table?.theirs) throw err
  }
}

/**
 * Make ready for a bucket to be decided by the project's policies: called
 * before one is set to `policies`. Refuses on a project Backenly manages, and
 * while another session keeps the table from being made ready. The record is
 * brought level with what is stored, so a file from before is one the policies
 * can see.
 */
export async function enableStoragePolicies(projectId: string): Promise<void> {
  if (!(await keepsStorageObjects(projectId))) throw new StoragePoliciesNotOffered()
  const db = await workspaceRawClient(projectId)
  const schema = `workspace_${projectId}`
  await onceItIsFree(async () => {
    // Handed over first: where that is refused, the table has no guard and no grants it did not have.
    await ensureStorageObjectsTable(db, projectId, schema, true)
    await handOver(db, projectId, schema)
    await installQuestion(db, projectId, schema, { again: true, grants: 'make' })
  })
  await reconcileStorageObjects(projectId)
}

/**
 * After a snapshot restore (lib/services/workspace-backup.ts) put an earlier
 * storage_objects in place: the guard is back on it before anyone can write to
 * it, where a bucket of the project uses policies, and the record is level with
 * the files, which a restore of the database does not touch. Until then every
 * file stored since the snapshot was refused to its users. The restore has put
 * back the grants the replaced table had (lib/security/restore-access.ts), and
 * those the project had taken away stay away.
 */
export async function storagePoliciesAfterRestore(projectId: string): Promise<void> {
  if (!(await keepsStorageObjects(projectId))) return
  const using = await prisma.storageBucket.count({ where: { projectId, OR: [{ accessPolicy: 'policies' }, { uploadPolicy: 'policies' }] } })
  if (using > 0) {
    const db = await workspaceRawClient(projectId)
    await onceItIsFree(() => installQuestion(db, projectId, `workspace_${projectId}`, { again: true, grants: 'leave' }))
  }
  await reconcileStorageObjects(projectId)
}

/** Forget what this process has installed: for tests. */
export function forgetStoragePolicyInstalls(): void {
  installed.clear()
}

const QUESTION_TIMEOUT_MS = 10_000
/** PostgREST learns of a function made a moment ago when its cache reloads. */
const CACHE_WAITS_MS = [400, 1_000, 2_000]

const codeOf = (text: string): { code: string; message: string } => {
  try {
    const body = JSON.parse(text) as { code?: unknown; message?: unknown } | null
    return { code: typeof body?.code === 'string' ? body.code : '', message: typeof body?.message === 'string' ? body.message : '' }
  } catch {
    return { code: '', message: '' }
  }
}

/** A project schema's name as PostgreSQL may print it in a message the app's user is shown. */
const SCHEMA_PREFIX = /"?workspace_[0-9a-f-]{36}"?\./gi

/**
 * A function, the guard or the table is missing: a restore or the project's own
 * DROP took it. Looked at, put back if so, and asked again. Never for a refusal
 * about the table: the functions answer that themselves, and looking again for
 * each visitor a project turned away would have them run its DDL.
 */
const missesOurs = (code: string, message: string) =>
  code === 'PGRST202' ||
  (['42501', '42883', '42704'].includes(code) && message.includes('backenly_storage_')) ||
  (code === '42P01' && message.includes(STORAGE_OBJECTS_TABLE))

/** The project closed its own schema to this caller's role, which closes its files to them too. Another schema is one a policy reads. */
const closedToTheRole = (code: string, message: string, schema: string) =>
  code === '42501' && /^permission denied for schema /i.test(message) && message.includes(schema)

/**
 * What PostgreSQL said, without the schema's name and, where a value broke the
 * policy (class 22, which quotes it), without the value: a list asks about every
 * file of the bucket, and it may be of one the caller may not see.
 */
const wordsFor = (code: string, message: string) => {
  const words = message.replace(SCHEMA_PREFIX, '')
  return (code.startsWith('22') ? words.replace(/:? ?"[\s\S]*"/, '') : words) || code
}

/**
 * Codes that say the database or PostgREST could not do the work, not that the
 * project's SQL is wrong: PostgREST's own, and PostgreSQL's connection (08),
 * rollback (40), resource (53), lock (55), operator (57), system (58) and
 * internal (XX) classes. A refusal with no code at all is one of these.
 */
const COULD_NOT_ASK = /^$|^PGRST|^(?:08|40|53|55|57|58|XX)/

/**
 * Call one of the functions above as the caller. `said`: how the project's own
 * SQL ended it instead of answering; empty when that was this table being
 * closed to the caller, which needs no explaining.
 */
async function ask<T>(projectId: string, caller: StorageCaller, fn: string, args: Record<string, unknown>): Promise<{ answer: T } | { said: string }> {
  if (!(await keepsStorageObjects(projectId))) throw new StoragePolicyUnavailable("this project's security is managed by Backenly")
  const schema = `workspace_${projectId}`
  const db = await workspaceRawClient(projectId)
  const postgrest = await projectPostgrest(projectId)
  if (!postgrest) throw new StoragePolicyUnavailable('its data plane is not configured')
  const notInPlace = (err: unknown): never => {
    console.error('[storage policies] The question could not be put in place', { projectId, error: err instanceof Error ? err.message : String(err) })
    throw new StoragePolicyUnavailable(
      err instanceof StorageObjectsTableTaken
        ? `the project has a ${STORAGE_OBJECTS_TABLE} table of its own`
        : heldByAnotherSession(err)
          ? `its ${STORAGE_OBJECTS_TABLE} table is in use by another session`
          : 'its database did not answer',
    )
  }
  await installQuestion(db, projectId, schema).catch(notInPlace)

  const claims = internalClaimsFor({
    projectId,
    endUserId: caller.endUserId,
    endUser: caller.endUserId
      ? { email: caller.endUserClaims?.email ?? null, role: caller.endUserRole ?? null, session: caller.endUserClaims?.session ?? null }
      : null,
    database: postgrest.database,
  })
  const call = async () => {
    const reply = await fetch(rpcUpstreamUrl(postgrest.url, fn, ''), {
      method: 'POST',
      headers: {
        ...buildUpstreamHeaders({}, { projectId, internalToken: mintInternalToken(claims, postgrest.jwtSecret), method: 'POST' }),
        'content-type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(QUESTION_TIMEOUT_MS),
    })
    return { upstream: reply, text: await reply.text() }
  }

  let reply: { upstream: globalThis.Response; text: string }
  try {
    reply = await retrySchemaCacheRefusals(await call(), call, `storage policies ${projectId}`)
    // Asking changes nothing, so it is always safe to ask again.
    for (const wait of CACHE_WAITS_MS) {
      const { code, message } = codeOf(reply.text)
      if (reply.upstream.ok || !missesOurs(code, message)) break
      // Nothing was missing: PostgREST has still to learn of it (PGRST202), or
      // the refusal is the project's own, a privilege its migrations took away.
      if (!(await lookAgain(db, projectId, schema).catch(notInPlace)) && code !== 'PGRST202') break
      await new Promise((resolve) => setTimeout(resolve, wait))
      reply = await call()
    }
  } catch (err) {
    throw err instanceof StoragePolicyUnavailable ? err : new StoragePolicyUnavailable(err instanceof Error ? err.name : 'no answer')
  }
  if (reply.upstream.ok) return { answer: JSON.parse(reply.text) as T }

  const { code, message } = codeOf(reply.text)
  if (closedToTheRole(code, message, schema)) return { said: '' }
  if (missesOurs(code, message) || COULD_NOT_ASK.test(code)) {
    console.error('[storage policies] %s: %s answered %d %s: %s', projectId, fn, reply.upstream.status, code, message.slice(0, 300))
    throw new StoragePolicyUnavailable(code || `status ${reply.upstream.status}`)
  }
  return { said: wordsFor(code, message) }
}

/** The file an upload would store, as its row would say it. `replaces`: the stored file it takes the place of. */
export interface FileToStore {
  bucketId: string
  bucketName: string
  path: string
  size: number | bigint
  mimeType?: string | null
  checksumSha256?: string | null
  replaces?: string | null
}

/** Whether the project's policies let the caller do this to the file: `id` of a stored one, or the one an upload would store. */
export async function policyAllows(
  projectId: string,
  caller: StorageCaller,
  operation: StorageOperation,
  object: { id: string } | FileToStore,
): Promise<PolicyAnswer> {
  const row =
    'id' in object
      ? { id: object.id }
      : {
          // The id the file will have is not known yet, and a policy has no use for it.
          id: randomUUID(),
          replaces: object.replaces ?? null,
          bucket_id: object.bucketId,
          bucket_name: object.bucketName,
          path: object.path,
          size: String(object.size),
          mime_type: object.mimeType ?? null,
          checksum_sha256: object.checksumSha256 ?? null,
          uploaded_by: caller.endUserId ?? null,
        }
  const reply = await ask<boolean>(projectId, caller, MAY, { p_operation: operation, p_object: row })
  if ('answer' in reply) return { allowed: reply.answer === true }
  return reply.said ? { allowed: false, said: reply.said } : { allowed: false }
}

/** A page of the bucket's files the caller may see, newest first, and how many there are. */
export async function visibleFileIds(
  projectId: string,
  caller: StorageCaller,
  bucketId: string,
  page: { prefix?: string; limit: number; offset: number },
): Promise<{ ids: string[]; total: number }> {
  const reply = await ask<{ ids: string[]; total: number }>(projectId, caller, LIST, {
    p_bucket_id: bucketId,
    p_prefix: page.prefix ?? null,
    p_limit: page.limit,
    p_offset: page.offset,
  })
  if ('answer' in reply) return { ids: reply.answer.ids, total: Number(reply.answer.total) }
  if (reply.said) throw new StoragePolicyFailed(reply.said)
  return { ids: [], total: 0 }
}

/**
 * mayRead (lib/storage/access-policy.ts) for a door that can wait: the same
 * answer for every rule but `policies`, where a signed-in user or a visitor is
 * decided by the project's own.
 */
export async function decideRead(
  projectId: string,
  object: StoredObject & { id: string },
  reader: Reader,
  caller: StorageCaller,
): Promise<AccessDecision> {
  const decided = mayRead(object, reader)
  if (decided.allowed || normalisePolicy(object.bucketPolicy) !== 'policies') return decided
  // Someone signed in to Backenly with no part in this project is a visitor to its app.
  if (reader.kind !== 'endUser' && reader.kind !== 'anonymous' && reader.kind !== 'stranger') return decided
  const { allowed, said } = await policyAllows(projectId, reader.kind === 'endUser' ? caller : {}, 'read', { id: object.id })
  if (said) throw new StoragePolicyFailed(said)
  return allowed
    ? { allowed: true, reason: "the project's own policies on storage_objects", status: 200 }
    : { ...decided, reason: "refused by the project's own policies on storage_objects" }
}

/**
 * The link an upload is answered with. Uploading is not reading: where the
 * project's policies decide who reads the bucket, the link goes only to someone
 * they let read the file, so a bucket people hand files in to does not hand them
 * back. Null where they do not, or could not be asked: the file is stored either
 * way. `accessPolicy` has to be said, so a caller that did not read it does not
 * compile.
 */
export async function linkAfterUpload(
  projectId: string,
  bucket: { accessPolicy: string | null | undefined },
  caller: StorageCaller & { apiKey: { serviceRole?: boolean | null } },
  fileId: string,
  url: string | null,
): Promise<string | null> {
  if (!url || caller.apiKey.serviceRole === true || normalisePolicy(bucket.accessPolicy) !== 'policies') return url
  return policyAllows(projectId, caller, 'read', { id: fileId }).then((answer) => (answer.allowed ? url : null), () => null)
}

/**
 * The stored file an upload of this name would replace, in a bucket that
 * replaces files: the caller needs UPDATE on it too, as an upsert does on
 * Supabase. Asked about and then replaced by its id (UploadOptions.replaces,
 * lib/services/storage.ts), never by its name, which another file may hold by then.
 */
export async function replacedFileId(projectId: string, bucketId: string, name: string): Promise<string | null> {
  const row = await prisma.storageFile.findFirst({
    where: { bucketId, name: await storedFileName(projectId, name), deletedAt: null, AND: [STORED_FILES] },
    select: { id: true },
    orderBy: { createdAt: 'desc' },
  })
  return row?.id ?? null
}

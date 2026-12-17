/**
 * SUPABASE'S SQL NAMES FOR THE CALLER: THE auth SCHEMA
 * ====================================================
 *
 * A Supabase migration names the caller `auth.uid()`, reads their token with
 * `auth.jwt()` and looks people up in `auth.users`. A project with a database
 * of its own has the same names, so those policies and functions run as they
 * are written:
 *
 *   auth.uid()       the signed-in user's id, a uuid; null for anyone else
 *   auth.role()      'authenticated', 'anon' or 'service_role'
 *   auth.email()     the signed-in user's address
 *   auth.jwt()       every claim, as jsonb; null outside a request
 *   auth.users       the project's end users, read only
 *   auth.sessions    their sessions that were not signed out, read only
 *
 * The claims are the ones backenly_jwt() reads (lib/postgrest/rls-translation.ts):
 * PostgREST sets them from the token the gateway mints, a function's SQL from
 * its caller. The helpers stay; these are other names for the same answers.
 *
 * ── Only a database of the project's own ─────────────────────────────────────
 *
 * `auth` is one name per database, and auth.users is one project's people. A
 * database several projects share gets none of this (ownDatabase). An `auth`
 * schema somebody else made there, which only a self-hosted install's operator
 * can, is left as it is: ours carries AUTH_SCHEMA_MARKER as its comment.
 *
 * ── The views are windows, not tables ────────────────────────────────────────
 *
 * The people are in the project's `users` table, and a foreign key has to name
 * that one: PostgreSQL lets none reference a view. auth.users has Supabase's
 * column names for what Backenly keeps, typed as Supabase types them, and never
 * the password hash.
 *
 * Each view selects from a SQL function whose body is text. PostgreSQL then
 * records no dependency on the project's tables, which is what lets a restore
 * or a rollback put another `users` table in place under it: a view over the
 * table itself would follow the old one out, or stop it being dropped. The
 * function is STABLE, not SECURITY DEFINER and sets nothing, so the planner
 * inlines it and a lookup by id or address uses the table's index
 * (tests/integration/auth-schema-names.spec.ts pins that).
 *
 * The body names two columns, the id and the address. Everything else it reads
 * from the row as JSON, where a column that is not there is null: a migration
 * or a rollback that drops one leaves auth.users answering, with no window in
 * which every policy and function reading it fails.
 *
 * Before its table exists (`users` comes with the first sign-up, `_sessions`
 * with the first sign-in) a view is empty, as on a new Supabase project. The
 * function is PL/pgSQL until then and looks for the table each time, so nobody
 * is missing from it once there is one; the next sync puts the SQL body in.
 *
 * ── Who may read them ────────────────────────────────────────────────────────
 *
 * Whoever may read the table behind them, and only with a grant on the view: the
 * project's own database logins and its owner role (grantAuthSchema). No API
 * role holds one, as on Supabase, so `select * from auth.users` in a policy or
 * an invoker function is refused, and a SECURITY DEFINER function of the
 * project's reads it.
 *
 * The caller is read from settings a session can write, so these names are as
 * trustworthy as whoever opened the session: PostgREST and Backenly's function
 * runner set them from a verified token, a direct login may set its own.
 */

import type { WorkspaceRawClient } from '@/lib/data-plane/regional'
import { outsideSqlCapture } from '@/lib/execution/sql-recorder'
import { ensureStorageSchema, STORAGE_SCHEMA, storageSchemaIsOurs, storageSchemaStatements } from './storage-schema'

export const AUTH_SCHEMA = 'auth'

/** The comment that makes an `auth` schema Backenly's. */
export const AUTH_SCHEMA_MARKER = 'backenly:auth'

const CLAIMS = `nullif(current_setting('request.jwt.claims', true), '')::jsonb`

/** The claim readers, by name: their return type and their whole body. */
const CLAIM_READERS: ReadonlyArray<{ name: string; returns: string; body: string }> = [
  { name: 'uid', returns: 'uuid', body: `SELECT nullif(${CLAIMS} ->> 'sub', '')::uuid` },
  { name: 'role', returns: 'text', body: `SELECT nullif(${CLAIMS} ->> 'role', '')` },
  { name: 'email', returns: 'text', body: `SELECT nullif(${CLAIMS} ->> 'email', '')` },
  { name: 'jwt', returns: 'jsonb', body: `SELECT ${CLAIMS}` },
]

/** What auth.users and auth.sessions select from. */
export const USERS_SOURCE = 'backenly_users'
export const SESSIONS_SOURCE = 'backenly_sessions'

/** auth.users' columns, with Supabase's names and types. Only ever added to, at the end: the view is replaced in place. */
const USERS_COLUMNS: ReadonlyArray<[name: string, type: string]> = [
  ['id', 'uuid'],
  ['aud', 'text'],
  ['role', 'text'],
  ['email', 'text'],
  ['email_confirmed_at', 'timestamptz'],
  ['phone', 'text'],
  ['phone_confirmed_at', 'timestamptz'],
  ['confirmed_at', 'timestamptz'],
  ['last_sign_in_at', 'timestamptz'],
  ['raw_app_meta_data', 'jsonb'],
  ['raw_user_meta_data', 'jsonb'],
  ['created_at', 'timestamptz'],
  ['updated_at', 'timestamptz'],
  ['banned_until', 'timestamptz'],
  ['deleted_at', 'timestamptz'],
  ['is_anonymous', 'boolean'],
]

/** auth.sessions' columns, likewise. */
const SESSIONS_COLUMNS: ReadonlyArray<[name: string, type: string]> = [
  ['id', 'uuid'],
  ['user_id', 'uuid'],
  ['created_at', 'timestamptz'],
  ['updated_at', 'timestamptz'],
  ['factor_id', 'uuid'],
  ['aal', 'text'],
  ['not_after', 'timestamptz'],
  ['refreshed_at', 'timestamptz'],
  ['user_agent', 'text'],
  ['ip', 'text'],
  ['tag', 'text'],
]

/** What a project has of the two tables behind the views. */
export interface NamedTables {
  /** Its `users` table, when its ids are uuids as auth.uid() is; null where there is none such. */
  users: { email: boolean } | null
  sessions: boolean
}

/** A project nobody has signed up to yet. */
const NO_TABLES: NamedTables = { users: null, sessions: false }

const qi = (name: string) => `"${name.replace(/"/g, '""')}"`

/**
 * The SELECT behind auth.users. A column a users table may or may not have is
 * read from the row, so the same text serves every such table:
 *
 *   role, aud            'authenticated', as on Supabase, where they are the
 *                        database's role. The app's own role is
 *                        raw_app_meta_data ->> 'role'.
 *   email_confirmed_at   when the account was made, for a verified address:
 *                        Backenly keeps whether an address was verified, not when.
 *   banned_until         'infinity' for a blocked account.
 *
 * OFFSET 0 keeps the row's JSON to one reading per person, and none at all for
 * a query that needs only the id or the address.
 */
export function usersSourceBody(schema: string, users: { email: boolean } | null): string {
  const has = (column: string) => `r.j -> '${column}' = 'true'::jsonb`
  const text = (column: string) => `r.j ->> '${column}'`
  // A time under either of its names. Only what reads as a date is cast: the
  // column may be the developer's own, of another type.
  const time = (...names: string[]) => {
    const value = `coalesce(${names.map(text).join(', ')})`
    return `CASE WHEN ${value} ~ '^[0-9]{4,}-[0-9]{2}-[0-9]{2}' THEN ${value}::timestamptz END`
  }
  const created = time('createdAt', 'created_at')
  const confirmed = `CASE WHEN ${has('email_verified')} THEN ${created} END`
  return `SELECT u."id",
       'authenticated'::text,
       'authenticated'::text,
       ${users?.email ? 'u."email"::text' : text('email')},
       ${confirmed},
       NULL::text,
       NULL::timestamptz,
       ${confirmed},
       ${time('last_login', 'lastLogin')},
       jsonb_strip_nulls(jsonb_build_object('provider', coalesce(nullif(${text('oauth_provider')}, ''), 'email'), 'role', ${text('role')})),
       jsonb_strip_nulls(jsonb_build_object('name', ${text('name')}, 'avatar_url', ${text('avatar_url')}))
         || CASE WHEN jsonb_typeof(r.j -> 'metadata') = 'object' THEN r.j -> 'metadata' ELSE '{}'::jsonb END,
       ${created},
       ${time('updatedAt', 'updated_at')},
       CASE WHEN ${has('is_blocked')} THEN 'infinity'::timestamptz END,
       NULL::timestamptz,
       false
  FROM ${qi(schema)}."users" u
 CROSS JOIN LATERAL (SELECT to_jsonb(u) AS j OFFSET 0) r`
}

/**
 * The SELECT behind auth.sessions. A signed-out session is not in it, as
 * Supabase deletes the row at sign-out, so SQL asking whether the caller's
 * session is there (`id = (auth.jwt() ->> 'session_id')::uuid`) is told no from
 * the moment it ends. One past its absolute limit is, with its `not_after`.
 */
export function sessionsSourceBody(schema: string): string {
  return `SELECT s.id,
       CASE WHEN s.user_id ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' THEN s.user_id::uuid END,
       s.created_at,
       coalesce(s.refreshed_at, s.created_at),
       NULL::uuid,
       s.aal,
       s.not_after,
       s.refreshed_at,
       s.user_agent,
       s.ip,
       NULL::text
  FROM ${qi(schema)}."_sessions" s
 WHERE s.revoked_at IS NULL`
}

/** A function's body in its language: the SQL one the planner inlines, or the one that waits for its table. */
interface Source {
  language: 'sql' | 'plpgsql'
  body: string
}

/**
 * The same rows while the table may not be there yet: none until it is, then
 * all of them. It is never inlined, so it stands only until the next install
 * finds the table. A `users` table whose ids are not uuids is said to be one:
 * auth.uid() could match nobody in it, and an empty auth.users would hide that.
 */
function waiting(schema: string, table: string, select: string, wantsUuid: boolean): Source {
  const name = `${qi(schema)}.${qi(table)}`
  return {
    language: 'plpgsql',
    body: `${wantsUuid ? '\nDECLARE ids text;' : ''}
BEGIN
  IF pg_catalog.to_regclass('${name}') IS NULL THEN
    RETURN;
  END IF;${
    wantsUuid
      ? `
  SELECT pg_catalog.format_type(a.atttypid, NULL) INTO ids FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = pg_catalog.to_regclass('${name}') AND a.attname = 'id' AND NOT a.attisdropped;
  IF ids IS DISTINCT FROM 'uuid' THEN
    RAISE EXCEPTION 'auth.users needs a users table whose ids are uuids, as auth.uid() is. This one has %.',
      coalesce('ids of type ' || ids, 'no id column') USING ERRCODE = 'feature_not_supported';
  END IF;`
      : ''
  }
  RETURN QUERY EXECUTE $rows$${select}$rows$;
END`,
  }
}

const MAIN_SCHEMA = /^workspace_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const sourceSql = (name: string, columns: ReadonlyArray<[string, string]>, source: Source) =>
  `CREATE OR REPLACE FUNCTION ${AUTH_SCHEMA}.${name}()
 RETURNS TABLE (${columns.map(([n, t]) => `${qi(n)} ${t}`).join(', ')})
 LANGUAGE ${source.language} STABLE PARALLEL SAFE
 AS $auth$${source.body}$auth$`

const viewSql = (name: string, source: string, columns: ReadonlyArray<[string, string]>) =>
  `CREATE OR REPLACE VIEW ${AUTH_SCHEMA}.${name} AS SELECT ${columns.map(([n]) => qi(n)).join(', ')} FROM ${AUTH_SCHEMA}.${source}()`

/** The two functions the views select from, as they should be for the tables the project has. */
function wantedSources(schema: string, tables: NamedTables): Array<{ view: string; name: string; columns: ReadonlyArray<[string, string]>; source: Source }> {
  return [
    {
      view: 'users',
      name: USERS_SOURCE,
      columns: USERS_COLUMNS,
      source: tables.users
        ? { language: 'sql', body: usersSourceBody(schema, tables.users) }
        : waiting(schema, 'users', usersSourceBody(schema, null), true),
    },
    {
      view: 'sessions',
      name: SESSIONS_SOURCE,
      columns: SESSIONS_COLUMNS,
      source: tables.sessions
        ? { language: 'sql', body: sessionsSourceBody(schema) }
        : waiting(schema, '_sessions', sessionsSourceBody(schema), false),
    },
  ]
}

/** What a database has of the schema: each function's body by name, each view's columns in order. */
interface Installed {
  bodies: Record<string, string>
  views: Record<string, string[]>
}

const NOTHING: Installed = { bodies: {}, views: {} }

const isView = (installed: Installed, view: string, columns: ReadonlyArray<[string, string]>) =>
  JSON.stringify(installed.views[view] ?? null) === JSON.stringify(columns.map(([n]) => n))

/**
 * The statements that bring the schema to what it should be, in order, leaving
 * out what is there already: replacing a view takes a lock that waits for every
 * session reading it, and holds up every one that comes after. The functions'
 * bodies may name tables that are still to come, so they are not checked as
 * they are made.
 */
export function authSchemaStatements(schema: string, tables: NamedTables = NO_TABLES, installed: Installed = NOTHING): string[] {
  const statements = CLAIM_READERS.filter((r) => installed.bodies[r.name] !== r.body).map(
    (r) => `CREATE OR REPLACE FUNCTION ${AUTH_SCHEMA}.${r.name}() RETURNS ${r.returns} LANGUAGE sql STABLE PARALLEL SAFE AS $auth$${r.body}$auth$`,
  )
  for (const { view, name, columns, source } of wantedSources(schema, tables)) {
    if (installed.bodies[name] !== source.body) {
      statements.push(sourceSql(name, columns, source), `REVOKE ALL ON FUNCTION ${AUTH_SCHEMA}.${name}() FROM PUBLIC`)
    }
    if (!isView(installed, view, columns)) statements.push(viewSql(view, name, columns))
  }
  if (statements.length === 0) return []
  return [
    `SET LOCAL check_function_bodies = off`,
    `CREATE SCHEMA IF NOT EXISTS ${AUTH_SCHEMA}`,
    `COMMENT ON SCHEMA ${AUTH_SCHEMA} IS '${AUTH_SCHEMA_MARKER}'`,
    `GRANT USAGE ON SCHEMA ${AUTH_SCHEMA} TO PUBLIC`,
    ...statements,
  ]
}

/**
 * The statements that make a schema of Backenly's SQL names, as one a restore
 * can run on any PostgreSQL before the project's own schema: it makes the
 * schema where there is none, and does nothing where there is one, whether
 * Backenly's, which the next sync keeps current, or somebody else's.
 * `ownDatabaseOnly`: nor in a database several projects share, which a
 * project's snapshot may be restored into.
 */
export function ifSchemaMissing(name: string, statements: readonly string[], opts: { ownDatabaseOnly?: boolean } = {}): string {
  const own = opts.ownDatabaseOnly === true
  return `DO $backenly$${own ? '\nDECLARE shared boolean := false;' : ''}
BEGIN
  IF pg_catalog.to_regnamespace('${name}') IS NOT NULL THEN
    RETURN;
  END IF;${
    own
      ? `
  IF pg_catalog.to_regprocedure('public.backenly_direct_shared_database()') IS NOT NULL THEN
    EXECUTE 'SELECT public.backenly_direct_shared_database()' INTO shared;
  END IF;
  IF shared THEN
    RETURN;
  END IF;`
      : ''
  }
${statements.map((s) => `  EXECUTE $statement$${s}$statement$;`).join('\n')}
END $backenly$;
`
}

/**
 * Whether this database holds one project and says so: a project's own on
 * Backenly Cloud, a self-hosted install's. The database answers
 * (public.backenly_direct_shared_database); one whose helpers cannot is treated
 * as shared, and gets nothing.
 */
export async function ownDatabase(db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>): Promise<boolean> {
  const [probe] = await db.$queryRawUnsafe<Array<{ present: boolean }>>(
    `SELECT to_regprocedure('public.backenly_direct_shared_database()') IS NOT NULL AS present`,
  )
  if (!probe?.present) return false
  const [row] = await db.$queryRawUnsafe<Array<{ shared: boolean }>>(`SELECT public.backenly_direct_shared_database() AS shared`)
  return row?.shared === false
}

/**
 * The schemas of Backenly's SQL names this database has, which a dump of the
 * project takes with its own: a policy calling auth.uid() or
 * storage.foldername() (storage-schema.ts) cannot be restored without them. They hold definitions only, so nobody's data is in it twice.
 * Never one somebody else made: the project's logins cannot read its tables,
 * and the dump would fail on the first.
 */
export async function nameSchemasIn(db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>): Promise<string[]> {
  const [row] = await db.$queryRawUnsafe<Array<{ ours: boolean | null }>>(
    `SELECT obj_description(to_regnamespace('${AUTH_SCHEMA}'), 'pg_namespace') = '${AUTH_SCHEMA_MARKER}' AS ours`,
  )
  return [...(row?.ours === true ? [AUTH_SCHEMA] : []), ...((await storageSchemaIsOurs(db)) ? [STORAGE_SCHEMA] : [])]
}

interface SchemaState extends Installed {
  exists: boolean
  /** The schema's comment; null for none. */
  marker: string | null
  tables: NamedTables
}

/**
 * What the database has. The tables are read from the catalog itself, not
 * information_schema, which hides one the application holds no grant on.
 */
async function readState(db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>, schema: string): Promise<SchemaState> {
  const [row] = await db.$queryRawUnsafe<
    Array<{ exists: boolean; marker: string | null; bodies: unknown; views: unknown; users: unknown; sessions: boolean }>
  >(
    `SELECT n.oid IS NOT NULL AS exists,
            obj_description(n.oid, 'pg_namespace') AS marker,
            (SELECT jsonb_object_agg(p.proname, p.prosrc) FROM pg_proc p WHERE p.pronamespace = n.oid AND p.pronargs = 0) AS bodies,
            (SELECT jsonb_object_agg(c.relname, (SELECT jsonb_agg(a.attname ORDER BY a.attnum) FROM pg_attribute a
                                                  WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped))
               FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind = 'v') AS views,
            (SELECT jsonb_object_agg(a.attname, format_type(a.atttypid, NULL))
               FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace w ON w.oid = c.relnamespace
              WHERE w.nspname = $1 AND c.relname = 'users' AND c.relkind IN ('r', 'p') AND a.attname IN ('id', 'email')
                AND a.attnum > 0 AND NOT a.attisdropped) AS users,
            EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace w ON w.oid = c.relnamespace
                     WHERE w.nspname = $1 AND c.relname = '_sessions' AND c.relkind IN ('r', 'p')) AS sessions
       FROM (SELECT 1) one LEFT JOIN pg_namespace n ON n.nspname = '${AUTH_SCHEMA}'`,
    schema,
  )
  const columns = (row?.users as Record<string, string> | null) ?? {}
  return {
    exists: row?.exists === true,
    marker: row?.marker ?? null,
    bodies: (row?.bodies as Record<string, string> | null) ?? {},
    views: (row?.views as Record<string, string[]> | null) ?? {},
    tables: { users: columns.id === 'uuid' ? { email: 'email' in columns } : null, sessions: row?.sessions === true },
  }
}

/** What is left to do, none when the schema is as it should be. */
const statementsLeft = (state: SchemaState, schema: string) => authSchemaStatements(schema, state.tables, state)

export type AuthSchemaOutcome = 'installed' | 'present' | 'shared_database' | 'not_ours'

/** Arbitrary and fixed: the advisory lock for installing a database's auth schema ('auth'). */
const AUTH_SCHEMA_LOCK = 0x61757468

/**
 * Make the auth schema what it should be for this project, where it is not:
 * whatever is left of it in one transaction, under a lock, so two callers at the
 * same moment never collide and nothing ever sees half of it. Asked before
 * anything is written: in place, this is three reads. Outside the record of a
 * change that happens to be open, which is of what the project did.
 *
 * `schemaName` is the project's own schema. A preview branch shares its
 * project's database, and auth.users there stays production's people.
 *
 * The functions a Supabase storage policy calls go in after it, in their own
 * `storage` schema (storage-schema.ts), and also where `auth` could not be made.
 * The answer is about `auth`; a failure of theirs is logged, and the next call
 * tries again.
 */
export async function ensureAuthSchema(db: WorkspaceRawClient, schemaName: string): Promise<AuthSchemaOutcome> {
  if (!MAIN_SCHEMA.test(schemaName)) return 'shared_database'
  if (!(await ownDatabase(db))) return 'shared_database'
  try {
    return await installAuthSchema(db, schemaName)
  } finally {
    await ensureStorageSchema(db).catch((err) =>
      console.warn('[storage schema] not installed', { schema: schemaName, error: err instanceof Error ? err.message : String(err) }),
    )
  }
}

async function installAuthSchema(db: WorkspaceRawClient, schemaName: string): Promise<AuthSchemaOutcome> {
  const before = await readState(db, schemaName)
  if (before.exists && before.marker !== AUTH_SCHEMA_MARKER) return 'not_ours'
  if (statementsLeft(before, schemaName).length === 0) return 'present'
  return outsideSqlCapture(() =>
    db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock($1::bigint)`, AUTH_SCHEMA_LOCK)
        const now = await readState(tx, schemaName)
        if (now.exists && now.marker !== AUTH_SCHEMA_MARKER) return 'not_ours' as const
        const left = statementsLeft(now, schemaName)
        if (left.length === 0) return 'present' as const
        // A view is only replaced by a release that gives it another column:
        // never by waiting behind a long transaction that has read it.
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '3s'`)
        for (const statement of left) await tx.$executeRawUnsafe(statement)
        return 'installed' as const
      },
      { maxWait: 10_000, timeout: 30_000 },
    ),
  )
}

/**
 * What a snapshot of the project starts with, for a restore on another server:
 * the schemas of nameSchemasIn as they are now, each made there only if that
 * server has none of its name (ifSchemaMissing). '' where the database has none.
 */
export async function nameSchemasForSnapshot(db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>, schemaName: string): Promise<string> {
  const state = await readState(db, schemaName)
  const own = { ownDatabaseOnly: true }
  return [
    ...(state.marker === AUTH_SCHEMA_MARKER ? [ifSchemaMissing(AUTH_SCHEMA, authSchemaStatements(schemaName, state.tables), own)] : []),
    ...((await storageSchemaIsOurs(db)) ? [ifSchemaMissing(STORAGE_SCHEMA, storageSchemaStatements(), own)] : []),
  ].join('')
}

const notOursSaid = new Set<string>()

/**
 * ensureAuthSchema for a caller that must not fail because of it, as
 * ensureSessionHelpersOrWarn is: creating a project, syncing its grants, the
 * hourly pass. A failure is logged, naming `where`, and the next of those tries
 * again.
 */
export async function ensureAuthSchemaOrWarn(
  db: WorkspaceRawClient,
  schemaName: string,
  where: string,
): Promise<AuthSchemaOutcome | 'failed'> {
  try {
    const outcome = await ensureAuthSchema(db, schemaName)
    if (outcome === 'not_ours' && !notOursSaid.has(schemaName)) {
      notOursSaid.add(schemaName)
      console.warn(
        `[auth schema] ${where}: the database of ${schemaName} has an "auth" schema Backenly did not make, so auth.uid(), auth.jwt() and auth.users are whatever it says`,
      )
    }
    return outcome
  } catch (err) {
    console.warn(`[auth schema] ${where}: not installed beside ${schemaName}: ${err instanceof Error ? err.message : String(err)}`)
    return 'failed'
  }
}

/**
 * Let these database roles read auth.users and auth.sessions, where they exist:
 * the project's direct logins and its owner role
 * (lib/services/direct-access.ts). Run with every grants sync, so a login gets
 * them when it is made. Nothing where the schema is not Backenly's.
 */
export async function grantAuthSchema(db: WorkspaceRawClient, roles: readonly string[]): Promise<void> {
  const named = roles.filter((r) => /^bkn_(ro|rw|own)_[0-9a-f]{12}$/.test(r))
  if (named.length === 0) return
  await db.$executeRawUnsafe(`DO $grant$
DECLARE r text;
BEGIN
  IF obj_description(to_regnamespace('${AUTH_SCHEMA}'), 'pg_namespace') IS DISTINCT FROM '${AUTH_SCHEMA_MARKER}' THEN
    RETURN;
  END IF;
  FOREACH r IN ARRAY ARRAY[${named.map((r) => `'${r}'`).join(', ')}] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('GRANT SELECT ON ${AUTH_SCHEMA}.users, ${AUTH_SCHEMA}.sessions TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION ${AUTH_SCHEMA}.${USERS_SOURCE}(), ${AUTH_SCHEMA}.${SESSIONS_SOURCE}() TO %I', r);
  END LOOP;
END $grant$`)
}

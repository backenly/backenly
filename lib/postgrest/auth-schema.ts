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
 * inlines it and a lookup by id uses the table's index
 * (tests/integration/auth-schema-names.spec.ts pins that).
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
import { ensureStorageSchema } from './storage-schema'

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

/** One column of the project's live users table. */
export interface UsersColumn {
  name: string
  /** format_type's rendering: 'uuid', 'text', 'timestamp with time zone'. */
  type: string
}

/** The table ensureAuthUsersTable makes, for a project whose first user is still to come. */
const CANONICAL_USERS: readonly UsersColumn[] = [
  { name: 'id', type: 'uuid' },
  { name: 'email', type: 'text' },
  { name: 'name', type: 'text' },
  { name: 'role', type: 'text' },
  { name: 'is_blocked', type: 'boolean' },
  { name: 'last_login', type: 'timestamp with time zone' },
  { name: 'createdAt', type: 'timestamp with time zone' },
  { name: 'updatedAt', type: 'timestamp with time zone' },
]

const qi = (name: string) => `"${name.replace(/"/g, '""')}"`

/**
 * The SELECT behind auth.users for a users table with these columns, or null
 * when its ids are not uuids: auth.uid() is a uuid, so on such a project the
 * names could never match anyone.
 *
 *   role, aud            'authenticated', as on Supabase, where they are the
 *                        database's role. The app's own role is
 *                        raw_app_meta_data ->> 'role'.
 *   email_confirmed_at   when the account was made, for a verified address:
 *                        Backenly keeps whether an address was verified, not when.
 *   banned_until         'infinity' for a blocked account.
 */
export function usersSourceBody(schema: string, columns: readonly UsersColumn[]): string | null {
  const types = new Map(columns.map((c) => [c.name, c.type]))
  if (types.get('id') !== 'uuid') return null
  const first = (...names: string[]) => names.find((n) => types.has(n))
  const time = (...names: string[]) => {
    const name = first(...names)
    return name ? `u.${qi(name)}::timestamptz` : 'NULL::timestamptz'
  }
  const text = (name: string) => (types.has(name) ? `u.${qi(name)}::text` : 'NULL::text')
  const created = time('createdAt', 'created_at')
  const confirmed = types.get('email_verified') === 'boolean' ? `CASE WHEN u."email_verified" THEN ${created} END` : 'NULL::timestamptz'
  const kept = ['jsonb', 'json'].includes(types.get('metadata') ?? '') ? `coalesce(u."metadata"::jsonb, '{}'::jsonb)` : `'{}'::jsonb`
  return `SELECT u."id",
       'authenticated'::text,
       'authenticated'::text,
       ${text('email')},
       ${confirmed},
       NULL::text,
       NULL::timestamptz,
       ${confirmed},
       ${time('last_login', 'lastLogin')},
       jsonb_strip_nulls(jsonb_build_object('provider', coalesce(nullif(${text('oauth_provider')}, ''), 'email'), 'role', ${text('role')})),
       jsonb_strip_nulls(jsonb_build_object('name', ${text('name')}, 'avatar_url', ${text('avatar_url')})) || ${kept},
       ${created},
       ${time('updatedAt', 'updated_at')},
       ${types.get('is_blocked') === 'boolean' ? `CASE WHEN u."is_blocked" THEN 'infinity'::timestamptz END` : 'NULL::timestamptz'},
       NULL::timestamptz,
       false
  FROM ${qi(schema)}."users" u`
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

const MAIN_SCHEMA = /^workspace_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const sourceSql = (name: string, columns: ReadonlyArray<[string, string]>, body: string) =>
  `CREATE OR REPLACE FUNCTION ${AUTH_SCHEMA}.${name}()
 RETURNS TABLE (${columns.map(([n, t]) => `${qi(n)} ${t}`).join(', ')})
 LANGUAGE sql STABLE PARALLEL SAFE
 AS $auth$${body}$auth$`

const viewSql = (name: string, source: string, columns: ReadonlyArray<[string, string]>) =>
  `CREATE OR REPLACE VIEW ${AUTH_SCHEMA}.${name} AS SELECT ${columns.map(([n]) => qi(n)).join(', ')} FROM ${AUTH_SCHEMA}.${source}()`

/** Every function the schema holds, by name, with the body it should have. */
function wantedBodies(schema: string, users: readonly UsersColumn[]): Map<string, string> {
  const bodies = new Map(CLAIM_READERS.map((r) => [r.name, r.body]))
  const usersBody = usersSourceBody(schema, users)
  if (usersBody) bodies.set(USERS_SOURCE, usersBody)
  bodies.set(SESSIONS_SOURCE, sessionsSourceBody(schema))
  return bodies
}

/**
 * The statements that make the schema and everything in it, in order. Safe to
 * run over what is there. The last two function bodies name tables that may not
 * exist yet (nobody has signed up), so they are not checked as they are made.
 */
export function authSchemaStatements(schema: string, users: readonly UsersColumn[] = CANONICAL_USERS): string[] {
  const bodies = wantedBodies(schema, users)
  const usersBody = bodies.get(USERS_SOURCE)
  return [
    `SET LOCAL check_function_bodies = off`,
    `CREATE SCHEMA IF NOT EXISTS ${AUTH_SCHEMA}`,
    `COMMENT ON SCHEMA ${AUTH_SCHEMA} IS '${AUTH_SCHEMA_MARKER}'`,
    `GRANT USAGE ON SCHEMA ${AUTH_SCHEMA} TO PUBLIC`,
    ...CLAIM_READERS.map(
      (r) => `CREATE OR REPLACE FUNCTION ${AUTH_SCHEMA}.${r.name}() RETURNS ${r.returns} LANGUAGE sql STABLE PARALLEL SAFE AS $auth$${r.body}$auth$`,
    ),
    ...(usersBody
      ? [
          sourceSql(USERS_SOURCE, USERS_COLUMNS, usersBody),
          `REVOKE ALL ON FUNCTION ${AUTH_SCHEMA}.${USERS_SOURCE}() FROM PUBLIC`,
          viewSql('users', USERS_SOURCE, USERS_COLUMNS),
        ]
      : []),
    sourceSql(SESSIONS_SOURCE, SESSIONS_COLUMNS, bodies.get(SESSIONS_SOURCE)!),
    `REVOKE ALL ON FUNCTION ${AUTH_SCHEMA}.${SESSIONS_SOURCE}() FROM PUBLIC`,
    viewSql('sessions', SESSIONS_SOURCE, SESSIONS_COLUMNS),
  ]
}

/**
 * Whether this database holds one project and says so: a project's own on
 * Backenly Cloud, a self-hosted install's. The database answers
 * (public.backenly_direct_shared_database); one whose helpers cannot is treated
 * as shared, and gets nothing.
 */
async function ownDatabase(db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>): Promise<boolean> {
  const [probe] = await db.$queryRawUnsafe<Array<{ present: boolean }>>(
    `SELECT to_regprocedure('public.backenly_direct_shared_database()') IS NOT NULL AS present`,
  )
  if (!probe?.present) return false
  const [row] = await db.$queryRawUnsafe<Array<{ shared: boolean }>>(`SELECT public.backenly_direct_shared_database() AS shared`)
  return row?.shared === false
}

/** Whether this database has an `auth` schema and it is Backenly's: what a dump of the project takes with it. */
export async function authSchemaIsOurs(db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>): Promise<boolean> {
  const [row] = await db.$queryRawUnsafe<Array<{ ours: boolean | null }>>(
    `SELECT obj_description(to_regnamespace('${AUTH_SCHEMA}'), 'pg_namespace') = '${AUTH_SCHEMA_MARKER}' AS ours`,
  )
  return row?.ours === true
}

interface SchemaState {
  /** null: no such schema. */
  marker: string | null
  exists: boolean
  bodies: Record<string, string>
  views: string[]
  users: UsersColumn[]
}

/**
 * What the database has. The users table's columns come from pg_attribute, not
 * information_schema, which hides a table the application holds no grant on.
 */
async function readState(db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>, schema: string): Promise<SchemaState> {
  const [row] = await db.$queryRawUnsafe<Array<{ exists: boolean; marker: string | null; bodies: unknown; views: unknown; users: unknown }>>(
    `SELECT n.oid IS NOT NULL AS exists,
            obj_description(n.oid, 'pg_namespace') AS marker,
            (SELECT coalesce(jsonb_object_agg(p.proname, p.prosrc), '{}'::jsonb) FROM pg_proc p WHERE p.pronamespace = n.oid AND p.pronargs = 0) AS bodies,
            (SELECT coalesce(jsonb_agg(c.relname), '[]'::jsonb) FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind = 'v') AS views,
            (SELECT coalesce(jsonb_agg(jsonb_build_object('name', a.attname, 'type', format_type(a.atttypid, NULL)) ORDER BY a.attnum), '[]'::jsonb)
               FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace w ON w.oid = c.relnamespace
              WHERE w.nspname = $1 AND c.relname = 'users' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped) AS users
       FROM (SELECT 1) one LEFT JOIN pg_namespace n ON n.nspname = '${AUTH_SCHEMA}'`,
    schema,
  )
  const users = (row?.users as UsersColumn[] | null) ?? []
  return {
    exists: row?.exists === true,
    marker: row?.marker ?? null,
    bodies: (row?.bodies as Record<string, string> | null) ?? {},
    views: (row?.views as string[] | null) ?? [],
    users: users.length > 0 ? users : [...CANONICAL_USERS],
  }
}

function isCurrent(state: SchemaState, schema: string): boolean {
  if (!state.exists) return false
  const wanted = wantedBodies(schema, state.users)
  for (const [name, body] of wanted) if (state.bodies[name] !== body) return false
  return state.views.includes('sessions') && (!wanted.has(USERS_SOURCE) || state.views.includes('users'))
}

export type AuthSchemaOutcome = 'installed' | 'present' | 'shared_database' | 'not_ours'

/** Arbitrary and fixed: the advisory lock for installing a database's auth schema ('auth'). */
const AUTH_SCHEMA_LOCK = 0x61757468

/**
 * Make the auth schema what it should be for this project, where it is not:
 * the whole of it in one transaction, under a lock, so two callers at the same
 * moment never collide and nothing ever sees half of it. Asked before anything
 * is written: in place, this is two reads.
 *
 * `schemaName` is the project's own schema. A preview branch shares its
 * project's database, and auth.users there stays production's people.
 *
 * The functions a Supabase storage policy calls go in after it, in their own
 * `storage` schema (storage-schema.ts). The answer is about `auth`; a failure
 * of theirs is logged, and the next call tries again.
 */
export async function ensureAuthSchema(db: WorkspaceRawClient, schemaName: string): Promise<AuthSchemaOutcome> {
  if (!MAIN_SCHEMA.test(schemaName)) return 'shared_database'
  if (!(await ownDatabase(db))) return 'shared_database'
  const outcome = await installAuthSchema(db, schemaName)
  await ensureStorageSchema(db).catch((err) =>
    console.warn('[storage schema] not installed', { schema: schemaName, error: err instanceof Error ? err.message : String(err) }),
  )
  return outcome
}

async function installAuthSchema(db: WorkspaceRawClient, schemaName: string): Promise<AuthSchemaOutcome> {
  const before = await readState(db, schemaName)
  if (before.exists && before.marker !== AUTH_SCHEMA_MARKER) return 'not_ours'
  if (isCurrent(before, schemaName)) return 'present'
  return db.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock($1::bigint)`, AUTH_SCHEMA_LOCK)
      const now = await readState(tx, schemaName)
      if (now.exists && now.marker !== AUTH_SCHEMA_MARKER) return 'not_ours' as const
      if (isCurrent(now, schemaName)) return 'present' as const
      for (const statement of authSchemaStatements(schemaName, now.users)) await tx.$executeRawUnsafe(statement)
      return 'installed' as const
    },
    { maxWait: 10_000, timeout: 30_000 },
  )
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
    IF to_regclass('${AUTH_SCHEMA}.users') IS NOT NULL THEN
      EXECUTE format('GRANT SELECT ON ${AUTH_SCHEMA}.users TO %I', r);
      EXECUTE format('GRANT EXECUTE ON FUNCTION ${AUTH_SCHEMA}.${USERS_SOURCE}() TO %I', r);
    END IF;
    EXECUTE format('GRANT SELECT ON ${AUTH_SCHEMA}.sessions TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION ${AUTH_SCHEMA}.${SESSIONS_SOURCE}() TO %I', r);
  END LOOP;
END $grant$`)
}

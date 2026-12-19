/**
 * SUPABASE'S SQL NAMES WORK IN A PROJECT'S OWN DATABASE, AND ITS LOGINS KEEP UP
 * =============================================================================
 *
 * auth.uid(), auth.jwt(), auth.role(), auth.email(), auth.users and
 * auth.sessions (lib/postgrest/auth-schema.ts), so a migration written for
 * Supabase runs as it is, apart from what a foreign key may reference.
 *
 * And what a project's own database logins can reach once Backenly makes a
 * table after they were issued (completeLoginAccess, lib/services/direct-access.ts).
 * On production (2026-12-14) a read-write login issued before the first sign-up
 * could not reference `users`, and a read-only one could not pg_dump a schema
 * Backenly had added a table to, until each was issued again.
 *
 * Real PostgreSQL, shaped as production is: one database for one project, the
 * helpers installed by a superuser, and the application connected as a role
 * that is not one. On a superuser connection row-level security and grants are
 * never asked, so every case here would pass without them.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Client } from 'pg'
import { PrismaClient } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { disconnectRegionalClients, forgetProjectDatabase, workspaceRawClient } from '@/lib/data-plane/regional'
import { ensureAuthSchema, nameSchemasForSnapshot } from '@/lib/postgrest/auth-schema'
import { productionRulesSha } from '@/lib/branches/staged-steps'
import { isDirectAccessPolicy } from '@/lib/changes/catalog'
import { refreshSchemaViews } from '@/lib/changes/freshness'
import { withChangeLock } from '@/lib/changes/lock'
import { withSqlCapture } from '@/lib/execution/sql-recorder'
import { withAuthSchema } from '@/lib/recovery/restore'
import { HOME_REGION } from '@/lib/regions'
import { revokeUserSessions, startEndUserSession } from '@/lib/auth/end-user-sessions'
import { directAccessRoleNames, projectsWithReadWriteLogins, refreshLoginAccess, revokeDirectAccess, syncDirectAccessGrants } from '@/lib/services/direct-access'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'
import { backupWorkspace, restoreWorkspace } from '@/lib/services/workspace-backup'

const ADMIN_URL = process.env.TEST_DATABASE_URL || ''
const hex = randomBytes(4).toString('hex')
const DATABASE = `p_${randomBytes(16).toString('hex')}`
const APP = `bkn_test_app_${hex}`
const AUTHENTICATOR = `bkn_test_auth_${hex}`
const BACKUP = `bkn_test_backup_${hex}`
const PASSWORD = `pw-${randomBytes(18).toString('hex')}`
const projectId = randomUUID()
const schema = `workspace_${projectId}`
const { ro, rw, owner } = directAccessRoleNames(projectId)
const saved = new Map(['DATA_DATABASE_URL', 'DATA_BACKUP_DATABASE_URL', 'BACKUP_DIR'].map((name) => [name, process.env[name]]))
const snapshots = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-names-'))

const url = (database: string, user?: string) => {
  const u = new URL(ADMIN_URL)
  u.pathname = `/${database}`
  if (user) {
    u.username = user
    u.password = PASSWORD
  }
  return u.toString()
}

async function on<T = any>(connection: string, statements: string | string[], params: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: connection })
  await client.connect()
  try {
    let rows: T[] = []
    for (const statement of [statements].flat()) rows = (await client.query(statement, params)).rows as T[]
    return rows
  } finally {
    await client.end()
  }
}

const asSuper = <T = any>(statements: string | string[], params: unknown[] = []) => on<T>(url(DATABASE), statements, params)
const asLogin = <T = any>(login: string, statements: string | string[], params: unknown[] = []) => on<T>(url(DATABASE, login), statements, params)

/** A request as PostgREST makes it: the role, the schema and the verified claims, for one transaction. */
async function asRequest<T = any>(role: 'authenticated' | 'anon' | 'service_role', claims: Record<string, unknown>, sql: string): Promise<T[]> {
  const client = new Client({ connectionString: url(DATABASE) })
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('search_path', $1, true), set_config('role', $2, true), set_config('request.jwt.claims', $3, true)`, [
      `"${schema}"`,
      role,
      JSON.stringify({ role, ...claims }),
    ])
    const { rows } = await client.query(sql)
    await client.query('COMMIT')
    return rows as T[]
  } finally {
    await client.end()
  }
}

/** `work`, or a failure once it has taken too long: what waits for a lock this test holds would never end. */
const soon = <T>(work: Promise<T>): Promise<T> =>
  Promise.race([work, new Promise<never>((_, reject) => setTimeout(reject, 5_000, new Error('still waiting after 5 s')))])

const code = (work: Promise<unknown>) => work.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error')

const ana = { id: randomUUID(), email: 'ana@example.test' }
const ben = { id: randomUUID(), email: 'ben@example.test' }
let ownerId = ''
let session = { session_id: '', auth_time: 0 }

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!ADMIN_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')

  await on(url('postgres'), [
    `CREATE ROLE ${APP} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOCREATEROLE NOBYPASSRLS`,
    `CREATE ROLE ${BACKUP} NOLOGIN BYPASSRLS`,
    `CREATE DATABASE ${DATABASE}`,
  ])
  await on(url('postgres'), [
    `ALTER DATABASE ${DATABASE} SET backenly.app_role = '${APP}'`,
    `ALTER DATABASE ${DATABASE} SET backenly.backup_role = '${BACKUP}'`,
    `ALTER DATABASE ${DATABASE} SET backenly.database_tenancy = 'dedicated'`,
    `REVOKE ALL ON DATABASE ${DATABASE} FROM PUBLIC`,
    `GRANT CONNECT, TEMPORARY, CREATE ON DATABASE ${DATABASE} TO ${APP}`,
  ])
  for (const file of ['postgrest-schema-registry.sql', 'postgrest-ddl-sync.sql']) {
    await asSuper(fs.readFileSync(path.join('scripts', 'sql', file), 'utf8').replace(/backenly_authenticator/g, AUTHENTICATOR))
  }
  for (const file of ['scripts/setup-direct-access.sql', 'scripts/sql/schema-drift-events.sql']) {
    execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', file, '-d', url(DATABASE)], { stdio: 'pipe' })
  }

  ownerId = (await prisma.user.create({ data: { email: `auth-names-${hex}@example.test`, name: 'auth names fixture' }, select: { id: true } })).id
  await prisma.project.create({
    data: { id: projectId, name: `auth-names-${hex}`, userId: ownerId, databaseTenancy: 'dedicated', databaseName: DATABASE, databaseInstance: 'primary', securityMode: 'customer' } as any,
  })
  await prisma.workspace.create({ data: { name: 'auth names', projectId, postgresSchema: schema, userId: ownerId } as any })
  process.env.DATA_DATABASE_URL = url('postgres', APP)
  process.env.DATA_BACKUP_DATABASE_URL = url('postgres')
  process.env.BACKUP_DIR = snapshots
  forgetProjectDatabase(projectId)

  const db = await workspaceRawClient(projectId)
  await db.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
  await db.$queryRawUnsafe(`SELECT public.backenly_pgrst_set_security_mode($1, 'customer')`, schema)
}, 180_000)

afterAll(async () => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  fs.rmSync(snapshots, { recursive: true, force: true })
  await disconnectRegionalClients().catch(() => {})
  await prisma.databaseCredential.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.workspaceBackup.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.workspace.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.permissionPolicy.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  await on(url('postgres'), `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`).catch(() => {})
  for (const role of [ro, rw, owner, APP, AUTHENTICATOR, BACKUP]) await on(url('postgres'), `DROP ROLE IF EXISTS "${role}"`).catch(() => {})
}, 120_000)

/** As if the last schema change over the login were two minutes ago, which the every-minute pass waits for. */
const quiet = () => asSuper(`UPDATE public.schema_drift_events SET "capturedAt" = "capturedAt" - interval '2 minutes'`)

/** A login as provisioning makes one, without the pooler: the helper, its credential row, the sync. */
async function issueLogin(mode: 'READ_ONLY' | 'READ_WRITE'): Promise<void> {
  const roleName = mode === 'READ_ONLY' ? ro : rw
  const db = await workspaceRawClient(projectId)
  await db.$queryRawUnsafe(`SELECT public.backenly_direct_create_role($1, $2, $3, $4)`, roleName, PASSWORD, schema, mode)
  if (mode === 'READ_WRITE') await db.$queryRawUnsafe(`SELECT public.backenly_direct_set_schema_changes($1, true)`, roleName)
  await prisma.databaseCredential.upsert({
    where: { projectId_mode: { projectId, mode } },
    create: { projectId, mode, roleName, passwordCipher: 'x', passwordIv: 'x', passwordTag: 'x' },
    update: {},
  })
  await syncDirectAccessGrants(projectId)
}

describe('before anyone has signed up', () => {
  it('has every name from the first grants sync, made and owned by the application', async () => {
    await issueLogin('READ_WRITE')
    await issueLogin('READ_ONLY')
    const rows = await asSuper<{ n: string; owner: string }>(
      `SELECT p.proname AS n, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p WHERE p.pronamespace = 'auth'::regnamespace
       UNION ALL SELECT c.relname, pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.relnamespace = 'auth'::regnamespace AND c.relkind = 'v' ORDER BY 1`,
    )
    expect(rows.map((r) => r.n)).toEqual(['backenly_sessions', 'backenly_users', 'email', 'jwt', 'role', 'sessions', 'uid', 'users'])
    expect(new Set(rows.map((r) => r.owner))).toEqual(new Set([APP]))
  })

  it('answers null outside a request, as on Supabase', async () => {
    const [row] = await asLogin(rw, `SELECT auth.uid() AS uid, auth.role() AS role, auth.email() AS email, auth.jwt() AS jwt`)
    expect(row).toEqual({ uid: null, role: null, email: null, jwt: null })
  })

  it('writes nothing the second time', async () => {
    expect(await ensureAuthSchema(await workspaceRawClient(projectId), schema)).toBe('present')
  })

  it('puts back what is out of date, the storage names also where auth’s cannot be, and no change records it', async () => {
    const db = await workspaceRawClient(projectId)
    const bodies = () => asSuper<{ f: string; b: string }>(`SELECT p.oid::regprocedure::text AS f, md5(p.prosrc) AS b FROM pg_proc p WHERE p.pronamespace IN ('auth'::regnamespace, 'storage'::regnamespace) ORDER BY 1`)
    const right = await bodies()
    const spoil = [
      `CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$`,
      `CREATE OR REPLACE FUNCTION storage.extension(name text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'wrong'::text $$`,
    ]
    await asSuper(spoil)
    const { result, statements } = await withSqlCapture(() => ensureAuthSchema(db, schema))
    expect(result).toBe('installed')
    expect(statements).toEqual([])
    expect(await bodies()).toEqual(right)

    // auth.uid() is somebody else's to change now, so installing auth fails.
    await asSuper([...spoil, `ALTER FUNCTION auth.uid() OWNER TO CURRENT_USER`])
    await expect(ensureAuthSchema(db, schema)).rejects.toThrow(/must be owner/)
    expect((await asSuper(`SELECT storage.extension('a/b.png') AS e`))[0].e).toBe('png')
    await asSuper(`ALTER FUNCTION auth.uid() OWNER TO ${APP}`)
    expect(await ensureAuthSchema(db, schema)).toBe('installed')
    expect(await bodies()).toEqual(right)
  })

  it('has nobody in auth.users and no session, as a new project has on Supabase, not an error', async () => {
    expect(await asLogin(rw, `SELECT * FROM auth.users`)).toEqual([])
    expect(await asLogin(rw, `SELECT * FROM auth.sessions`)).toEqual([])
  })

  it('shows a users table of the project’s own from its first row, with nothing run in between', async () => {
    await asLogin(rw, [`CREATE TABLE users (id uuid PRIMARY KEY, email text, created_at text)`, `INSERT INTO users VALUES ('${ana.id}', '${ana.email}', 'a while ago')`])
    expect(await asLogin(rw, `SELECT id, email, created_at FROM auth.users`)).toEqual([{ id: ana.id, email: ana.email, created_at: null }])
    // Ids auth.uid() could never be: said, not shown as a project without people.
    await asLogin(rw, [`DROP TABLE users`, `CREATE TABLE users (id bigint PRIMARY KEY, email text)`])
    await expect(asLogin(rw, `SELECT * FROM auth.users`)).rejects.toThrow(/whose ids are uuids.*ids of type bigint/)
    await asLogin(rw, `DROP TABLE users`)
  })
})

describe('a users table made after the login was issued', () => {
  it('can be referenced by a foreign key at once, over the read-write login', async () => {
    // The order that failed on production: login first, people second.
    await ensureAuthUsersTable(projectId, { email: null })
    expect(
      await code(
        asLogin(rw, [
          `CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, bio text)`,
          `CREATE TABLE notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), body text)`,
        ]),
      ),
    ).toBe('ok')
  })

  it('is what auth.users shows, with Supabase’s column names and never the password', async () => {
    await asSuper([
      `INSERT INTO "${schema}".users (id, email, name, role, password, last_login) VALUES
         ('${ana.id}', '${ana.email}', 'Ana', 'coach', 'hash-of-ana', now()), ('${ben.id}', '${ben.email}', NULL, 'user', 'hash-of-ben', NULL)`,
      `UPDATE "${schema}".users SET is_blocked = true WHERE id = '${ben.id}'`,
    ])
    const people = await asLogin(rw, `SELECT * FROM auth.users ORDER BY email`)
    expect(people).toHaveLength(2)
    expect(people[0]).toMatchObject({
      id: ana.id, email: ana.email, aud: 'authenticated', role: 'authenticated',
      raw_app_meta_data: { provider: 'email', role: 'coach' }, raw_user_meta_data: { name: 'Ana' }, banned_until: null,
    })
    expect(people[0].last_sign_in_at).toBeInstanceOf(Date)
    expect(people[1].banned_until).toBe(Infinity)
    expect(JSON.stringify(people)).not.toContain('hash-of')
  })

  it('shows a verified address once the project keeps that', async () => {
    const { ensureEmailVerifiedColumn } = await import('@/lib/services/end-user-auth-flows')
    expect((await asLogin(rw, `SELECT email_confirmed_at FROM auth.users WHERE id = '${ana.id}'`))[0].email_confirmed_at).toBeNull()
    await ensureEmailVerifiedColumn(projectId, schema)
    expect((await asLogin(rw, `SELECT email_confirmed_at FROM auth.users WHERE id = '${ana.id}'`))[0].email_confirmed_at).toBeInstanceOf(Date)
  })

  it('finds one person through the table’s index, not by reading everyone', async () => {
    const planOf = async (query: string) =>
      (await asLogin<{ 'QUERY PLAN': string }>(rw, [`SET enable_seqscan = off`, `EXPLAIN (VERBOSE) ${query}`])).map((r) => r['QUERY PLAN']).join('\n')
    const byId = await planOf(`SELECT email FROM auth.users WHERE id = '${ana.id}'`)
    expect(byId).toContain('users_pkey')
    expect(byId).not.toContain('Function Scan')
    // The rest of the row is read only for a query that asks for it.
    expect(byId).not.toContain('to_jsonb')
    expect(await planOf(`SELECT id FROM auth.users WHERE email = '${ana.email}'`)).toContain('users_email_key')
    expect(await planOf(`SELECT raw_user_meta_data FROM auth.users WHERE id = '${ana.id}'`)).toContain('users_pkey')
  })

  it('goes on answering when a column it shows is gone, as after a rollback of the change that added it', async () => {
    const asked = () => asLogin(rw, `SELECT email, raw_user_meta_data, raw_app_meta_data FROM auth.users WHERE id = '${ana.id}'`)
    await asSuper([`ALTER TABLE "${schema}".users ADD COLUMN avatar_url text, ADD COLUMN metadata jsonb`, `UPDATE "${schema}".users SET avatar_url = 'a.png', metadata = '{"plan":"pro"}'`])
    expect((await asked())[0].raw_user_meta_data).toEqual({ name: 'Ana', avatar_url: 'a.png', plan: 'pro' })
    await asSuper(`ALTER TABLE "${schema}".users DROP COLUMN avatar_url, DROP COLUMN metadata, DROP COLUMN name`)
    expect(await asked()).toEqual([{ email: ana.email, raw_user_meta_data: {}, raw_app_meta_data: { provider: 'email', role: 'coach' } }])
    // None of that was the schema's to follow: what it runs is the same.
    expect(await ensureAuthSchema(await workspaceRawClient(projectId), schema)).toBe('present')
  })
})

describe('a migration written for Supabase, run as it is', () => {
  beforeAll(async () => {
    const started = await startEndUserSession({
      db: await workspaceRawClient(projectId), schemaName: schema, projectId, secret: 'test-secret', user: { ...ana, role: 'coach' }, method: 'otp',
    })
    session = { session_id: started.sessionId, auth_time: started.claims.auth_time }
    await asLogin(rw, [
      `ALTER TABLE profiles ENABLE ROW LEVEL SECURITY`,
      `ALTER TABLE notes ENABLE ROW LEVEL SECURITY`,
      `GRANT SELECT, INSERT, UPDATE ON profiles, notes TO authenticated`,
      `CREATE POLICY "Own profile" ON profiles FOR ALL TO authenticated USING (auth.uid() = id) WITH CHECK (auth.uid() = id)`,
      `CREATE POLICY "Own notes" ON notes FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id)`,
      `CREATE POLICY "Write at aal1" ON notes FOR INSERT TO authenticated WITH CHECK ((SELECT auth.uid()) = user_id AND (auth.jwt() ->> 'aal') = 'aal1')`,
      `CREATE FUNCTION my_email() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT email FROM auth.users WHERE id = auth.uid() $$`,
      `CREATE FUNCTION session_is_live() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
         SELECT EXISTS (SELECT 1 FROM auth.sessions s WHERE s.id = (auth.jwt() ->> 'session_id')::uuid AND s.user_id = auth.uid()) $$`,
      `CREATE FUNCTION everyone() RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT count(*) FROM auth.users $$`,
      `GRANT EXECUTE ON FUNCTION my_email(), session_is_live(), everyone() TO authenticated`,
    ])
  })

  it('keeps each signed-in person to their own rows through auth.uid()', async () => {
    await asRequest('authenticated', { sub: ana.id }, `INSERT INTO profiles (id, bio) VALUES (auth.uid(), 'mine')`)
    expect(await asRequest('authenticated', { sub: ana.id }, `SELECT bio FROM profiles`)).toEqual([{ bio: 'mine' }])
    expect(await asRequest('authenticated', { sub: ben.id }, `SELECT bio FROM profiles`)).toEqual([])
    expect(await code(asRequest('authenticated', { sub: ben.id }, `INSERT INTO profiles (id, bio) VALUES ('${ana.id}', 'not mine')`))).toBe('42501')
  })

  it('reads the token with auth.jwt()', async () => {
    const write = (claims: Record<string, unknown>) => code(asRequest('authenticated', { sub: ana.id, ...claims }, `INSERT INTO notes (user_id, body) VALUES (auth.uid(), 'x')`))
    expect(await write({ aal: 'aal1' })).toBe('ok')
    expect(await write({})).toBe('42501')
    const [row] = await asRequest('authenticated', { sub: ana.id, email: ana.email, ...session }, `SELECT auth.role() AS role, auth.email() AS email, auth.jwt() ->> 'session_id' AS sid`)
    expect(row).toEqual({ role: 'authenticated', email: ana.email, sid: session.session_id })
  })

  it('lets a SECURITY DEFINER function read auth.users, and no API role read it directly', async () => {
    expect(await asRequest('authenticated', { sub: ana.id }, `SELECT my_email() AS e`)).toEqual([{ e: ana.email }])
    for (const role of ['authenticated', 'anon', 'service_role'] as const) {
      expect(await code(asRequest(role, { sub: ana.id }, `SELECT * FROM auth.users`))).toBe('42501')
      expect(await code(asRequest(role, { sub: ana.id }, `SELECT * FROM auth.sessions`))).toBe('42501')
      expect(await code(asRequest(role, { sub: ana.id }, `SELECT * FROM auth.backenly_users()`))).toBe('42501')
    }
  })

  it('reads sessions through the table itself from the first sign-in, not the way it waited for one', async () => {
    const [source] = await asSuper<{ l: string }>(`SELECT l.lanname AS l FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.proname = 'backenly_sessions'`)
    expect(source.l).toBe('sql')
  })

  it('finds the caller’s session in auth.sessions until it is signed out', async () => {
    const live = () => asRequest('authenticated', { sub: ana.id, ...session }, `SELECT session_is_live() AS live`)
    expect(await live()).toEqual([{ live: true }])
    await revokeUserSessions(await workspaceRawClient(projectId), schema, ana.id, { reason: 'test' })
    expect(await live()).toEqual([{ live: false }])
  })

  it('refuses every change to auth, over the login that may change the project’s own schema', async () => {
    expect(await code(asLogin(rw, `CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$`))).toBe('42501')
    expect(await code(asLogin(rw, `CREATE TABLE auth.mine (id int)`))).toBe('42501')
    expect(await code(asLogin(rw, `DELETE FROM auth.users`))).not.toBe('ok')
    expect(await code(asLogin(rw, `DROP SCHEMA auth CASCADE`))).toBe('42501')
  })
})

describe('what the logins can reach as tables appear', () => {
  it('gives each a table Backenly makes later, with no sync in between', async () => {
    const db = await workspaceRawClient(projectId)
    await db.$executeRawUnsafe(`CREATE TABLE "${schema}"."_made_later" (id bigint GENERATED BY DEFAULT AS IDENTITY, note text)`)
    expect(await code(asLogin(ro, `SELECT * FROM "_made_later"`))).toBe('ok')
    expect(await code(asLogin(rw, `INSERT INTO "_made_later" (note) VALUES ('x')`))).toBe('ok')
    expect(await code(asLogin(ro, `INSERT INTO "_made_later" (note) VALUES ('x')`))).not.toBe('ok')
  })

  it('gives that to logins issued before there was such a grant, without waiting for a table to be missing', async () => {
    await refreshLoginAccess(projectId)
    const db = await workspaceRawClient(projectId)
    await db.$executeRawUnsafe(`ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" REVOKE ALL ON TABLES FROM "${ro}", "${rw}"`)
    expect(await refreshLoginAccess(projectId)).toBe(true)
    expect(await refreshLoginAccess(projectId)).toBe(false)
    await db.$executeRawUnsafe(`CREATE TABLE "${schema}"."_made_after" (id int)`)
    expect(await code(asLogin(ro, `SELECT * FROM "_made_after"`))).toBe('ok')
    expect(await code(asLogin(rw, `INSERT INTO "_made_after" VALUES (1)`))).toBe('ok')
  })

  it('hands it to the login that may change the schema, whose migrations put triggers and policies on it', async () => {
    // Nothing else is behind, so it is this table's owner that the next refresh notices.
    await refreshLoginAccess(projectId)
    expect(await refreshLoginAccess(projectId)).toBe(false)
    await (await workspaceRawClient(projectId)).$executeRawUnsafe(`CREATE TABLE "${schema}"."_backenly_made" (id int)`)
    const trigger = () => code(asLogin(rw, `CREATE TRIGGER quiet BEFORE UPDATE ON "_backenly_made" FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`))
    expect(await trigger()).toBe('42501')
    expect(await refreshLoginAccess(projectId)).toBe(true)
    expect(await trigger()).toBe('ok')
  })

  it('brings the read-only login up to a table made over the read-write one when its details are read', async () => {
    await asLogin(rw, [`CREATE TABLE plans (id int PRIMARY KEY)`, `ALTER TABLE plans ENABLE ROW LEVEL SECURITY`, `INSERT INTO plans VALUES (1)`])
    expect(await code(asLogin(ro, `SELECT * FROM plans`))).toBe('42501')
    expect(await refreshLoginAccess(projectId)).toBe(true)
    expect(await asLogin(ro, `SELECT * FROM plans`)).toEqual([{ id: 1 }])
    expect(await refreshLoginAccess(projectId)).toBe(false)
  })

  it('reaches a materialized view, which failed every sync of a project that had one', async () => {
    await asLogin(rw, `CREATE MATERIALIZED VIEW plan_count AS SELECT count(*)::int AS n FROM plans`)
    expect(await code(asLogin(ro, `SELECT * FROM plan_count`))).toBe('42501')
    expect(await refreshLoginAccess(projectId)).toBe(true)
    expect(await asLogin(ro, `SELECT * FROM plan_count`)).toEqual([{ n: 1 }])
    expect(await refreshLoginAccess(projectId)).toBe(false)
  })

  it('leaves a migration that is still running to finish, and waits for one that never does ten minutes at most', async () => {
    const pass = () => refreshLoginAccess(projectId, { background: true })
    const reads = (table: string) => code(asLogin(ro, `SELECT * FROM "${table}"`))
    await asLogin(rw, `CREATE TABLE step_one (id int)`)
    expect(await pass()).toBe(false)
    expect(await reads('step_one')).toBe('42501')
    await asLogin(rw, `ALTER TABLE step_one ENABLE ROW LEVEL SECURITY`)
    await quiet()
    // A policy, whose record names no project.
    await asLogin(rw, `CREATE POLICY everyone ON step_one FOR SELECT TO authenticated USING (true)`)
    expect(await pass()).toBe(false)
    await quiet()
    expect(await pass()).toBe(true)
    expect(await reads('step_one')).toBe('ok')

    // A schema that changes all the time.
    await asLogin(rw, `CREATE TABLE step_two (id int)`)
    expect(await pass()).toBe(false)
    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
    try {
      expect(await pass()).toBe(true)
    } finally {
      later.mockRestore()
    }
    expect(await reads('step_two')).toBe('ok')
  })

  it('makes no statement of a migration fail that meets it: one on a table it is writing waits, the rest do not notice', async () => {
    // One to be handed over, and one that only lacks a grant.
    await asLogin(rw, [`CREATE TABLE met (id int PRIMARY KEY)`, `REVOKE SELECT ON plans FROM "${ro}"`])
    // Every catalog row of the schema's with the transaction that wrote it last.
    const rows = `SELECT 'table ' || relname AS what, xmin::text AS by FROM pg_class WHERE relnamespace = '"${schema}"'::regnamespace AND relkind = 'r' AND relname NOT IN ('met', 'plans')
        UNION ALL SELECT 'schema', xmin::text FROM pg_namespace WHERE oid = '"${schema}"'::regnamespace
        UNION ALL SELECT 'standing grants of ' || defaclrole::regrole, xmin::text FROM pg_default_acl WHERE defaclnamespace = '"${schema}"'::regnamespace ORDER BY 1, 2`
    const sync = new Client({ connectionString: url(DATABASE) })
    await sync.connect()
    try {
      await sync.query('BEGIN')
      const before = (await sync.query(rows)).rows
      expect(before.map((r) => r.what)).toEqual(expect.arrayContaining(['schema', `standing grants of ${rw}`, 'table profiles']))
      await sync.query(`SELECT public.backenly_direct_sync_schema($1, $2, $3, $4)`, [schema, ro, rw, owner])
      // It wrote nothing that had what it needs, so each of these, which would have failed with "tuple concurrently
      // updated", does not even wait.
      expect((await sync.query(rows)).rows).toEqual(before)
      for (const statement of [
        `GRANT SELECT ON profiles TO PUBLIC`,
        `ALTER TABLE profiles ADD COLUMN met_by int`,
        `CREATE TABLE met_too (id int REFERENCES notes(id))`,
        `GRANT USAGE ON SCHEMA "${schema}" TO PUBLIC`,
        `ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" GRANT SELECT ON TABLES TO authenticated`,
      ]) {
        expect({ statement, code: await code(asLogin(rw, [`SET statement_timeout = '5s'`, statement])) }).toEqual({ statement, code: 'ok' })
      }
      const waits = ['met', 'plans'].map((table) => code(asLogin(rw, `ALTER TABLE ${table} ADD COLUMN later int`)))
      expect(await Promise.race([...waits, new Promise((resolve) => setTimeout(resolve, 400, 'waiting'))])).toBe('waiting')
      await sync.query('COMMIT')
      expect(await Promise.all(waits)).toEqual(['ok', 'ok'])
    } finally {
      await sync.end()
    }
    await asLogin(rw, [
      `REVOKE SELECT ON profiles FROM PUBLIC`,
      `REVOKE USAGE ON SCHEMA "${schema}" FROM PUBLIC`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" REVOKE SELECT ON TABLES FROM authenticated`,
    ])
    await refreshLoginAccess(projectId)
  })

  it('makes none fail on a project Backenly secures either, where the API roles get each new table as it is made', async () => {
    const db = await workspaceRawClient(projectId)
    const secured = async (mode: 'managed' | 'customer') => {
      await db.$queryRawUnsafe(`SELECT public.backenly_pgrst_set_security_mode($1, $2)`, schema, mode)
      await db.$queryRawUnsafe(`SELECT public.backenly_pgrst_register_schema($1)`, schema)
    }
    await secured('managed')
    const sync = new Client({ connectionString: url(DATABASE) })
    await sync.connect()
    try {
      await asLogin(rw, `CREATE TABLE managed_one (id int)`)
      await db.$executeRawUnsafe(`CREATE TABLE "${schema}"."_managed_own" (id int)`)
      await sync.query('BEGIN')
      await sync.query(`SELECT public.backenly_direct_sync_schema($1, $2, $3, $4)`, [schema, ro, rw, owner])
      // Each runs the data plane's own trigger, which granted every table of the schema again, and closed Backenly's
      // own again: "tuple concurrently updated", for the two above are written and not committed.
      expect(await code(asLogin(rw, [`SET statement_timeout = '5s'`, `CREATE TABLE managed_two (id serial)`]))).toBe('ok')
      expect(await code(asLogin(APP, [`SET statement_timeout = '5s'`, `CREATE TABLE "${schema}".managed_three (id int)`]))).toBe('ok')
      await sync.query('COMMIT')
      const held = await asSuper<{ t: string; role: string; may: string }>(
        `SELECT t, role, concat_ws(' ', ${['SELECT', 'INSERT', 'UPDATE', 'DELETE'].map((p) => `CASE WHEN has_table_privilege(role, format('%I.%I', '${schema}', t), '${p}') THEN '${p}' END`).join(', ')}) AS may
           FROM unnest(ARRAY['managed_one', 'managed_two', 'managed_three', 'users', '_sessions', '_managed_own']) AS t CROSS JOIN unnest(ARRAY['anon', 'authenticated', 'service_role']) AS role ORDER BY 1, 2`,
      )
      const all = 'SELECT INSERT UPDATE DELETE'
      for (const { t, role, may } of held) {
        expect({ t, role, may }).toEqual({ t, role, may: t === 'users' || t.startsWith('_') ? '' : role === 'anon' ? 'SELECT' : all })
      }
      expect(await asSuper(`SELECT has_sequence_privilege('authenticated', '"${schema}".managed_two_id_seq', 'USAGE') AS ok`)).toEqual([{ ok: true }])
    } finally {
      await sync.end()
      await secured('customer')
    }
    await refreshLoginAccess(projectId)
  })

  it('brings any number of tables up in short steps, each leaving fewer', async () => {
    await asLogin(rw, Array.from({ length: 12 }, (_, i) => `CREATE TABLE many_${i} (id int)`))
    const left = async () =>
      (await asSuper<{ n: number }>(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = '${schema}' AND left(tablename, 5) = 'many_' AND tableowner = '${rw}'`))[0].n
    // No time at all: one table a step.
    const step = () => asSuper<{ done: boolean }>([`SET backenly.sync_budget_ms = '0'`, `SELECT public.backenly_direct_sync_schema('${schema}', '${ro}', '${rw}', '${owner}') AS done`])
    expect(await left()).toBe(12)
    expect(await step()).toEqual([{ done: false }])
    expect(await step()).toEqual([{ done: false }])
    expect(await left()).toBe(10)
    // The ones done are whole: the read-only login reads them already.
    expect(await code(asLogin(ro, `SELECT * FROM many_0`))).toBe('ok')
    expect(await code(asLogin(ro, `SELECT * FROM many_11`))).toBe('42501')

    // The application takes step after step until none is left. Here each does one table, however fast it was.
    const signature = 'public.backenly_direct_sync_schema(text, text, text, text)'
    await asSuper([
      `ALTER FUNCTION ${signature} RENAME TO one_whole_step`,
      `CREATE FUNCTION public.backenly_direct_sync_schema(text, text, text, text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
         BEGIN PERFORM set_config('backenly.sync_budget_ms', '0', true); RETURN public.one_whole_step($1, $2, $3, $4); END $$`,
      `GRANT EXECUTE ON FUNCTION ${signature} TO ${APP}`,
    ])
    try {
      expect(await refreshLoginAccess(projectId)).toBe(true)
      expect(await left()).toBe(0)
    } finally {
      await asSuper([`DROP FUNCTION ${signature}`, `ALTER FUNCTION public.one_whole_step(text, text, text, text) RENAME TO backenly_direct_sync_schema`])
    }
    expect(await step()).toEqual([{ done: true }])
  })

  it('does not take what everybody may do for what a login or a snapshot may do', async () => {
    const backupReads = async () => (await asSuper<{ ok: boolean }>(`SELECT has_table_privilege('${BACKUP}', '"${schema}".open_to_all', 'SELECT') AS ok`))[0].ok
    await asSuper([`GRANT USAGE ON SCHEMA "${schema}" TO PUBLIC`, `REVOKE USAGE ON SCHEMA "${schema}" FROM "${ro}"`])
    await asLogin(rw, [`CREATE TABLE open_to_all (id int)`, `GRANT SELECT ON open_to_all TO PUBLIC`])
    await asSuper(`REVOKE SELECT ON "${schema}".open_to_all FROM "${BACKUP}"`)
    expect(await refreshLoginAccess(projectId)).toBe(true)
    await asLogin(rw, `REVOKE SELECT ON open_to_all FROM PUBLIC`)
    await asSuper(`REVOKE USAGE ON SCHEMA "${schema}" FROM PUBLIC`)
    expect(await code(asLogin(ro, `SELECT * FROM open_to_all`))).toBe('ok')
    expect(await backupReads()).toBe(true)

    // And each is noticed when it is what is missing: a snapshot fails at the first table it cannot read.
    expect(await refreshLoginAccess(projectId)).toBe(false)
    await asSuper([`GRANT SELECT ON "${schema}".open_to_all TO PUBLIC`, `REVOKE SELECT ON "${schema}".open_to_all FROM "${ro}"`])
    expect(await refreshLoginAccess(projectId)).toBe(true)
    await asSuper(`REVOKE SELECT ON "${schema}".open_to_all FROM PUBLIC`)
    expect(await code(asLogin(ro, `SELECT * FROM open_to_all`))).toBe('ok')
    await asSuper(`REVOKE SELECT ON "${schema}".open_to_all FROM "${BACKUP}"`)
    expect(await refreshLoginAccess(projectId)).toBe(true)
    expect(await backupReads()).toBe(true)
    await asSuper(`REVOKE USAGE ON SCHEMA "${schema}" FROM "${ro}"`)
    expect(await refreshLoginAccess(projectId)).toBe(true)
    expect(await code(asLogin(ro, `SELECT * FROM open_to_all`))).toBe('ok')
  })

  it('leaves a change of Backenly’s own to finish too, a migration an agent applies say', async () => {
    await asLogin(rw, `CREATE TABLE beside_a_change (id int)`)
    await quiet()
    // What every such change holds from its first step until it has settled.
    await withChangeLock(projectId, async () => {
      expect(await refreshLoginAccess(projectId, { background: true })).toBe(false)
    })
    expect(await refreshLoginAccess(projectId, { background: true })).toBe(true)
  })

  it('never holds a table up: behind a session that has it, it gives up at once and comes back later', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    await asLogin(rw, `CREATE TABLE busy (id int)`)
    await quiet()
    const reader = new Client({ connectionString: url(DATABASE) })
    await reader.connect()
    try {
      // What pg_dump does to every table it dumps, for as long as it runs.
      await reader.query('BEGIN')
      await reader.query(`LOCK TABLE "${schema}".busy IN ACCESS SHARE MODE`)
      // People opening the console meanwhile: none of them puts the pass off.
      for (let i = 0; i < 3; i += 1) expect(await soon(refreshLoginAccess(projectId))).toBe(false)
      const started = Date.now()
      const pass = refreshLoginAccess(projectId, { background: true })
      let longest = 0
      for (let i = 0; i < 12; i += 1) {
        const asked = Date.now()
        await soon(asSuper(`SELECT * FROM "${schema}".busy`))
        longest = Math.max(longest, Date.now() - asked)
      }
      expect(await pass).toBe(false)
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(longest).toBeLessThan(700)
      expect(warn.mock.calls.flat().join(' ')).toContain('next try in 1 min')
    } finally {
      await reader.query('ROLLBACK')
      await reader.end()
      warn.mockRestore()
    }
    // The pass leaves it for a minute; whoever needs it now does not wait for that.
    expect(await refreshLoginAccess(projectId, { background: true })).toBe(false)
    expect(await code(asLogin(ro, `SELECT * FROM busy`))).toBe('42501')
    expect(await refreshLoginAccess(projectId)).toBe(true)
    expect(await code(asLogin(ro, `SELECT * FROM busy`))).toBe('ok')
  })

  it('needs no lock on a table it has nothing to do to, so a dump of the rest does not stop it', async () => {
    const dump = new Client({ connectionString: url(DATABASE) })
    await dump.connect()
    try {
      await dump.query('BEGIN')
      await dump.query(`LOCK TABLE "${schema}".users, "${schema}".profiles, "${schema}".notes, "${schema}".plans, "${schema}".busy IN ACCESS SHARE MODE`)
      await asLogin(rw, `CREATE TABLE made_meanwhile (id int)`)
      expect(await refreshLoginAccess(projectId)).toBe(true)
      expect(await code(asLogin(ro, `SELECT * FROM made_meanwhile`))).toBe('ok')
    } finally {
      await dump.query('ROLLBACK')
      await dump.end()
    }
  })

  it('is kept up every minute for every project with a read-write login, whatever Backenly built in it', async () => {
    const visited = async () => (await projectsWithReadWriteLogins(HOME_REGION)).some((p) => p.id === projectId)
    // Nothing here was built by Backenly's records: no table, function or bucket of it is registered.
    expect(await prisma.table.count({ where: { projectId } })).toBe(0)
    expect(await visited()).toBe(true)
    expect((await projectsWithReadWriteLogins('us-east-1')).some((p) => p.id === projectId)).toBe(false)
    // A paused project's logins are stopped.
    await prisma.project.update({ where: { id: projectId }, data: { pausedAt: new Date() } })
    expect(await visited()).toBe(false)
    await prisma.project.update({ where: { id: projectId }, data: { pausedAt: null } })
  })

  it('notices a table that stopped admitting the project’s own functions, and auth.users closed to a login', async () => {
    const rules = await productionRulesSha(projectId, 'users')
    await asSuper(`DROP POLICY bkn_direct_owner ON "${schema}".users`)
    // A preview branch staged before that policy came, or after it went, still merges: it is no rule of the project's.
    expect(await productionRulesSha(projectId, 'users')).toBe(rules)
    expect(await refreshLoginAccess(projectId)).toBe(true)
    expect(await productionRulesSha(projectId, 'users')).toBe(rules)
    expect(await asSuper(`SELECT 1 FROM pg_policies WHERE schemaname = '${schema}' AND tablename = 'users' AND policyname = 'bkn_direct_owner'`)).toHaveLength(1)
    await asSuper(`CREATE POLICY bkn_direct_owner_too ON "${schema}".users FOR SELECT TO authenticated USING (false)`)
    expect(await productionRulesSha(projectId, 'users')).not.toBe(rules)
    await asSuper(`DROP POLICY bkn_direct_owner_too ON "${schema}".users`)

    await asSuper(`REVOKE SELECT ON auth.users FROM "${ro}"`)
    expect(await code(asLogin(ro, `SELECT * FROM auth.users`))).toBe('42501')
    expect(await refreshLoginAccess(projectId)).toBe(true)
    expect(await asLogin(ro, `SELECT email FROM auth.users ORDER BY 1`)).toEqual([{ email: ana.email }, { email: ben.email }])
  })

  it('dumps the whole schema with the read-only login, as the console’s command does', async () => {
    const out = execFileSync(
      'pg_dump',
      [url(DATABASE, ro), `--schema="${schema}"`, '--enable-row-security', '--no-owner', '--no-privileges'],
      { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    ).toString('utf8')
    expect(out).toContain(`CREATE TABLE "${schema}".profiles`)
    expect(out).toContain(`${ana.id}\tmine`)
    expect(out).toContain('auth.uid()')
  })

  it('keeps a function made over the read-write login reading everyone once that login is gone', async () => {
    expect(await asRequest('authenticated', { sub: ben.id }, `SELECT everyone() AS n`)).toEqual([{ n: '2' }])
    // And one over a table made the moment before, which no sync has seen.
    await asLogin(rw, [
      `CREATE TABLE ledger (id int)`,
      `INSERT INTO ledger VALUES (1), (2), (3)`,
      `ALTER TABLE ledger ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY`,
      `CREATE FUNCTION entries() RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT count(*) FROM "${schema}".ledger $$`,
      `GRANT EXECUTE ON FUNCTION entries() TO authenticated`,
    ])
    // As the project's last login, so that no pass comes back to what it left.
    const readOnly = (await prisma.databaseCredential.findFirst({ where: { projectId, mode: 'READ_ONLY' } }))!
    await prisma.databaseCredential.delete({ where: { id: readOnly.id } })
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {}) // no pooler here
    await revokeDirectAccess(projectId, 'READ_WRITE')
    warn.mockRestore()
    await prisma.databaseCredential.create({ data: readOnly })
    const [fn] = await asSuper<{ o: string }>(`SELECT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE proname = 'everyone'`)
    expect(fn.o).toBe(owner)
    // It read one row here before: the caller's own, with no error to say so.
    expect(await asRequest('authenticated', { sub: ben.id }, `SELECT everyone() AS n`)).toEqual([{ n: '2' }])
    expect(await asRequest('authenticated', { sub: ben.id }, `SELECT entries() AS n`)).toEqual([{ n: '3' }])
  })

  it('leaves the read-only login reading what a revoked one made, and no pass opening this database every minute', async () => {
    await issueLogin('READ_WRITE')
    await asLogin(rw, [`CREATE TABLE ledger_two (id int)`, `INSERT INTO ledger_two VALUES (1), (2)`])
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {}) // no pooler here
    await revokeDirectAccess(projectId, 'READ_WRITE')
    warn.mockRestore()
    expect(await asLogin(ro, `SELECT count(*)::int AS n FROM ledger_two`)).toEqual([{ n: 2 }])
    // An agent's first query gives every project its read-only login: with that one alone, Backenly is told of every
    // table, and looks in once an hour.
    expect((await projectsWithReadWriteLogins(HOME_REGION)).some((p) => p.id === projectId)).toBe(false)
  })

  it('never lets the application read people it was not asked as: the owner role’s policy is not its own', async () => {
    const db = await workspaceRawClient(projectId)
    expect(await db.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "${schema}".users`)).toEqual([{ n: 0 }])
    const [p] = await asSuper<any>(
      `SELECT p.polname AS name, p.polcmd AS cmd, p.polpermissive AS permissive, ARRAY(SELECT rolname::text FROM pg_roles WHERE oid = ANY(p.polroles)) AS roles,
              pg_get_expr(p.polqual, p.polrelid) AS "using", pg_get_expr(p.polwithcheck, p.polrelid) AS "check"
         FROM pg_policy p WHERE p.polrelid = '"${schema}".users'::regclass AND p.polname = 'bkn_direct_owner'`,
    )
    expect(isDirectAccessPolicy(p)).toBe(true)
    expect(isDirectAccessPolicy({ ...p, using: 'true' })).toBe(false)
  })
})

describe('a snapshot of the project', () => {
  const elsewhere = `p_${randomBytes(16).toString('hex')}`
  afterAll(() => on(url('postgres'), `DROP DATABASE IF EXISTS ${elsewhere} WITH (FORCE)`))

  it('restores on another server with the names its policies call, and the people they are about', async () => {
    const made = await backupWorkspace(projectId)
    expect(made).toMatchObject({ success: true })
    const file = path.join(snapshots, 'elsewhere.sql')
    fs.writeFileSync(file, gunzipSync(fs.readFileSync(made.filePath!)))
    await on(url('postgres'), `CREATE DATABASE ${elsewhere}`)
    execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', file, '-d', url(elsewhere)], { stdio: 'pipe' })
    expect(await on(url(elsewhere), `SELECT email FROM auth.users ORDER BY 1`)).toEqual([{ email: ana.email }, { email: ben.email }])
    const own = await on(url(elsewhere), [
      `SELECT set_config('request.jwt.claims', '{"sub":"${ana.id}","role":"authenticated"}', false)`,
      `GRANT USAGE ON SCHEMA "${schema}" TO authenticated`,
      `GRANT SELECT ON "${schema}".profiles TO authenticated`,
      `SET ROLE authenticated`,
      `SELECT bio FROM "${schema}".profiles`,
    ])
    expect(own).toEqual([{ bio: 'mine' }])
  })

  it('restores in place, where the names are already there, and leaves them as they are', async () => {
    // xmin is the transaction that last wrote each: none of them by the restore, which would hold auth.users
    // locked for as long as it ran.
    const written = () => asSuper(`SELECT proname, xmin::text FROM pg_proc WHERE pronamespace = 'auth'::regnamespace AND proname IN ('uid', 'role', 'email', 'jwt') ORDER BY 1`)
    const before = await written()
    expect(before).toHaveLength(4)
    await asSuper(`DELETE FROM "${schema}".profiles`)
    const restored = await restoreWorkspace(projectId)
    expect(restored).toMatchObject({ success: true })
    expect(await asRequest('authenticated', { sub: ana.id }, `SELECT bio FROM profiles`)).toEqual([{ bio: 'mine' }])
    expect(await asLogin(ro, `SELECT email FROM auth.users ORDER BY 1`)).toEqual([{ email: ana.email }, { email: ben.email }])
    expect(await written()).toEqual(before)
  })
})

describe('putting another users table in place', () => {
  it('is never stopped by auth.users, which shows the new one at once', async () => {
    await asSuper([
      `ALTER TABLE "${schema}".users RENAME TO users_before`,
      `CREATE TABLE "${schema}".users (id uuid PRIMARY KEY, email text)`,
      `INSERT INTO "${schema}".users VALUES ('${ben.id}', 'restored@example.test')`,
      `DROP TABLE "${schema}".users_before CASCADE`,
    ])
    expect(await asSuper(`SELECT id, email, created_at FROM auth.users`)).toEqual([{ id: ben.id, email: 'restored@example.test', created_at: null }])
  })

  it('leaves auth.users empty when a rollback takes the table away, once the rollback has settled', async () => {
    await asSuper(`DROP TABLE "${schema}".users CASCADE`)
    expect(await code(asSuper(`SELECT * FROM auth.users`))).toBe('42P01')
    // What every change and every rollback ends with (lib/changes/freshness.ts).
    await refreshSchemaViews(projectId, ['users'])
    expect(await asSuper(`SELECT * FROM auth.users`)).toEqual([])
  })
})

describe('where there must be none', () => {
  const other = `p_${randomBytes(16).toString('hex')}`
  let client: PrismaClient

  beforeAll(async () => {
    await on(url('postgres'), `CREATE DATABASE ${other}`)
    execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', 'scripts/setup-direct-access.sql', '-d', url(other)], { stdio: 'pipe' })
    client = new PrismaClient({ datasourceUrl: url(other) })
  }, 120_000)
  afterAll(async () => {
    await client.$disconnect()
    await on(url('postgres'), `DROP DATABASE IF EXISTS ${other} WITH (FORCE)`)
  })

  it('makes nothing in a database several projects share', async () => {
    expect(await ensureAuthSchema(client, schema)).toBe('shared_database')
    // Nor does a snapshot of a project that has them, restored there.
    const names = await nameSchemasForSnapshot(await workspaceRawClient(projectId), schema)
    expect(names).toContain('CREATE SCHEMA IF NOT EXISTS auth')
    expect(names).toContain('CREATE SCHEMA IF NOT EXISTS storage')
    await on(url(other), names)
    expect(await client.$queryRawUnsafe(`SELECT nspname FROM pg_namespace WHERE nspname IN ('auth', 'storage')`)).toEqual([])
  })

  it('leaves an auth schema somebody else made as it is', async () => {
    await on(url('postgres'), `ALTER DATABASE ${other} SET backenly.database_tenancy = 'dedicated'`)
    await on(url(other), [`CREATE SCHEMA auth`, `CREATE FUNCTION auth.uid() RETURNS text LANGUAGE sql AS $$ SELECT 'theirs' $$`])
    expect(await ensureAuthSchema(client, schema)).toBe('not_ours')
    expect(await on(url(other), `SELECT auth.uid() AS u`)).toEqual([{ u: 'theirs' }])
  })

  it('nor does restoring a bundle there change it, though its functions call the same names', async () => {
    const dump = withAuthSchema(Buffer.from(`CREATE SCHEMA "${schema}";\nCREATE FUNCTION "${schema}".me() RETURNS text LANGUAGE sql AS $$ SELECT auth.uid()::text $$;\n`))
    const file = path.join(snapshots, 'bundle.sql')
    fs.writeFileSync(file, dump!)
    const replay = (database: string) => execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', file, '-d', url(database)], { stdio: 'pipe' })
    replay(other)
    expect(await on(url(other), `SELECT auth.uid() AS u, "${schema}".me() AS me`)).toEqual([{ u: 'theirs', me: 'theirs' }])
    // On a machine that has none, the bundle makes it, before the function that needs it.
    await on(url(other), [`DROP SCHEMA "${schema}" CASCADE`, `DROP SCHEMA auth CASCADE`])
    replay(other)
    expect(await on(url(other), `SELECT auth.uid() AS u, "${schema}".me() AS me`)).toEqual([{ u: null, me: null }])
  })
})

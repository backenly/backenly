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
import path from 'node:path'
import { Client } from 'pg'
import { PrismaClient } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { disconnectRegionalClients, forgetProjectDatabase, workspaceRawClient } from '@/lib/data-plane/regional'
import { ensureAuthSchema } from '@/lib/postgrest/auth-schema'
import { isDirectAccessPolicy } from '@/lib/changes/catalog'
import { revokeUserSessions, startEndUserSession } from '@/lib/auth/end-user-sessions'
import { directAccessRoleNames, refreshLoginAccess, syncDirectAccessGrants } from '@/lib/services/direct-access'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'

const ADMIN_URL = process.env.TEST_DATABASE_URL || ''
const hex = randomBytes(4).toString('hex')
const DATABASE = `p_${randomBytes(16).toString('hex')}`
const APP = `bkn_test_app_${hex}`
const AUTHENTICATOR = `bkn_test_auth_${hex}`
const PASSWORD = `pw-${randomBytes(18).toString('hex')}`
const projectId = randomUUID()
const schema = `workspace_${projectId}`
const { ro, rw, owner } = directAccessRoleNames(projectId)
const ORIGINAL_DATA_URL = process.env.DATA_DATABASE_URL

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
    `CREATE DATABASE ${DATABASE}`,
  ])
  await on(url('postgres'), [
    `ALTER DATABASE ${DATABASE} SET backenly.app_role = '${APP}'`,
    `ALTER DATABASE ${DATABASE} SET backenly.database_tenancy = 'dedicated'`,
    `REVOKE ALL ON DATABASE ${DATABASE} FROM PUBLIC`,
    `GRANT CONNECT, TEMPORARY, CREATE ON DATABASE ${DATABASE} TO ${APP}`,
  ])
  for (const file of ['postgrest-schema-registry.sql', 'postgrest-ddl-sync.sql']) {
    await asSuper(fs.readFileSync(path.join('scripts', 'sql', file), 'utf8').replace(/backenly_authenticator/g, AUTHENTICATOR))
  }
  execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', 'scripts/setup-direct-access.sql', '-d', url(DATABASE)], { stdio: 'pipe' })

  ownerId = (await prisma.user.create({ data: { email: `auth-names-${hex}@example.test`, name: 'auth names fixture' }, select: { id: true } })).id
  await prisma.project.create({
    data: { id: projectId, name: `auth-names-${hex}`, userId: ownerId, databaseTenancy: 'dedicated', databaseName: DATABASE, databaseInstance: 'primary', securityMode: 'customer' } as any,
  })
  await prisma.workspace.create({ data: { name: 'auth names', projectId, postgresSchema: schema, userId: ownerId } as any })
  process.env.DATA_DATABASE_URL = url('postgres', APP)
  forgetProjectDatabase(projectId)

  const db = await workspaceRawClient(projectId)
  await db.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
  await db.$queryRawUnsafe(`SELECT public.backenly_pgrst_set_security_mode($1, 'customer')`, schema)
}, 180_000)

afterAll(async () => {
  if (ORIGINAL_DATA_URL === undefined) delete process.env.DATA_DATABASE_URL
  else process.env.DATA_DATABASE_URL = ORIGINAL_DATA_URL
  await disconnectRegionalClients().catch(() => {})
  await prisma.databaseCredential.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.workspace.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.permissionPolicy.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  await on(url('postgres'), `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`).catch(() => {})
  for (const role of [ro, rw, owner, APP, AUTHENTICATOR]) await on(url('postgres'), `DROP ROLE IF EXISTS "${role}"`).catch(() => {})
}, 120_000)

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
    const plan = await asLogin<{ 'QUERY PLAN': string }>(rw, [
      `SET enable_seqscan = off`,
      `EXPLAIN SELECT email FROM auth.users WHERE id = '${ana.id}'`,
    ])
    const text = plan.map((r) => r['QUERY PLAN']).join('\n')
    expect(text).toContain('users_pkey')
    expect(text).not.toContain('Function Scan')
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

  it('brings the read-only login up to a table made over the read-write one when its details are read', async () => {
    await asLogin(rw, [`CREATE TABLE plans (id int PRIMARY KEY)`, `ALTER TABLE plans ENABLE ROW LEVEL SECURITY`, `INSERT INTO plans VALUES (1)`])
    expect(await code(asLogin(ro, `SELECT * FROM plans`))).toBe('42501')
    expect(await refreshLoginAccess(projectId)).toBe(true)
    expect(await asLogin(ro, `SELECT * FROM plans`)).toEqual([{ id: 1 }])
    expect(await refreshLoginAccess(projectId)).toBe(false)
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
    const db = await workspaceRawClient(projectId)
    await db.$queryRawUnsafe(`SELECT public.backenly_direct_drop_role($1)`, rw)
    await prisma.databaseCredential.deleteMany({ where: { projectId, mode: 'READ_WRITE' } })
    const [fn] = await asSuper<{ o: string }>(`SELECT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE proname = 'everyone'`)
    expect(fn.o).toBe(owner)
    // It read one row here before: the caller's own, with no error to say so.
    expect(await asRequest('authenticated', { sub: ben.id }, `SELECT everyone() AS n`)).toEqual([{ n: '2' }])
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

describe('putting another users table in place', () => {
  it('is never stopped by auth.users, which then shows the new one', async () => {
    await asSuper([
      `ALTER TABLE "${schema}".users RENAME TO users_before`,
      `CREATE TABLE "${schema}".users (id uuid PRIMARY KEY, email text)`,
      `INSERT INTO "${schema}".users VALUES ('${ben.id}', 'restored@example.test')`,
      `DROP TABLE "${schema}".users_before CASCADE`,
    ])
    expect(await ensureAuthSchema(await workspaceRawClient(projectId), schema)).toBe('installed')
    expect(await asSuper(`SELECT id, email, created_at FROM auth.users`)).toEqual([{ id: ben.id, email: 'restored@example.test', created_at: null }])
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
    expect(await client.$queryRawUnsafe(`SELECT nspname FROM pg_namespace WHERE nspname = 'auth'`)).toEqual([])
  })

  it('leaves an auth schema somebody else made as it is', async () => {
    await on(url('postgres'), `ALTER DATABASE ${other} SET backenly.database_tenancy = 'dedicated'`)
    await on(url(other), [`CREATE SCHEMA auth`, `CREATE FUNCTION auth.uid() RETURNS text LANGUAGE sql AS $$ SELECT 'theirs' $$`])
    expect(await ensureAuthSchema(client, schema)).toBe('not_ours')
    expect(await on(url(other), `SELECT auth.uid() AS u`)).toEqual([{ u: 'theirs' }])
  })
})

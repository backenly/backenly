/**
 * A PROJECT THAT WRITES ITS OWN GRANTS KEEPS THEM
 * ================================================
 *
 * Customer-managed security (lib/security/security-mode.ts): a project whose
 * own SQL migrations write its grants, policies and column defaults. Before
 * it existed, the database side of Backenly changed all three on its own:
 *
 *   - every CREATE TABLE in a served schema ran GRANT ... ON ALL TABLES to the
 *     REST API's roles (scripts/sql/postgrest-ddl-sync.sql), so a grant a
 *     migration had narrowed was widened again by the next table;
 *   - every CREATE and ALTER TABLE added a soft-delete policy and set an owner
 *     column's DEFAULT (scripts/sql/postgrest-schema-registry.sql);
 *   - registration, which runs again on every self-heal, did all of it at once.
 *
 * And revoking a read-write login handed what it owned to the platform's own
 * role (scripts/setup-direct-access.sql), so a SECURITY DEFINER function a
 * developer created over it then ran as the platform.
 *
 * Real PostgreSQL, the real SQL files installed as the installer installs
 * them, in a database of this suite's own (event triggers are database-wide).
 * Every customer-managed case has its managed control beside it: the managed
 * behaviour must be exactly what it was.
 */

import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Client } from 'pg'
import { captureAccess, restoreAccess } from '@/lib/security/restore-access'
import type { WorkspaceRawClient } from '@/lib/data-plane/regional'

const ADMIN_URL = process.env.TEST_DATABASE_URL
const DB_NAME = `backenly_custsec_${randomBytes(4).toString('hex')}`
const TEST_AUTHENTICATOR = `bkn_auth_test_${randomBytes(4).toString('hex')}`
let DB_URL = ''
let APP = ''

/** Roles are cluster-wide: every one this suite makes is named for this run and dropped at the end. */
const rolesMade: string[] = []

function urlForDatabase(base: string, name: string): string {
  const u = new URL(base)
  u.pathname = `/${name}`
  return u.toString()
}

async function adminExec(query: string): Promise<void> {
  const client = new Client({ connectionString: urlForDatabase(ADMIN_URL!, 'postgres') })
  await client.connect()
  try {
    await client.query(query)
  } finally {
    await client.end()
  }
}

async function sql<T = any>(query: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: DB_URL })
  await client.connect()
  try {
    return (await client.query(query, params)).rows as T[]
  } finally {
    await client.end()
  }
}

/** The installer's files, as postgrest-install.sh applies them, with a throwaway authenticator. */
async function installPostgrestFiles(): Promise<void> {
  for (const file of ['postgrest-schema-registry.sql', 'postgrest-ddl-sync.sql', 'function-roles.sql']) {
    const text = fs
      .readFileSync(path.join(process.cwd(), 'scripts', 'sql', file), 'utf8')
      .replace(/backenly_authenticator/g, TEST_AUTHENTICATOR)
    await sql(text)
  }
}

/** Direct access's helpers, statement by statement, as scripts/install-sql.sh runs them. */
function installDirectAccess(): void {
  execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', path.join('scripts', 'setup-direct-access.sql'), '-d', DB_URL], {
    stdio: 'pipe',
  })
}

const newSchema = () => `workspace_${randomUUID()}`
const T = (schema: string, table: string) => `"${schema}"."${table}"`

/** The REST API roles' privileges on a table, sorted, as information_schema reports them. */
async function apiGrants(schema: string, table: string): Promise<string[]> {
  const rows = await sql<{ g: string }>(
    `SELECT grantee || ':' || privilege_type AS g
       FROM information_schema.role_table_grants
      WHERE table_schema = $1 AND table_name = $2 AND grantee IN ('anon', 'authenticated', 'service_role')
      ORDER BY 1`,
    [schema, table],
  )
  return rows.map((r) => r.g)
}

async function policies(schema: string, table: string): Promise<string[]> {
  const rows = await sql<{ p: string }>(
    `SELECT policyname::text AS p FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY 1`,
    [schema, table],
  )
  return rows.map((r) => r.p)
}

async function columnDefault(schema: string, table: string, column: string): Promise<string | null> {
  const rows = await sql<{ d: string | null }>(
    `SELECT column_default AS d FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
    [schema, table, column],
  )
  return rows[0]?.d ?? null
}

const setMode = (schema: string, mode: 'managed' | 'customer') =>
  sql(`SELECT public.backenly_pgrst_set_security_mode($1, $2)`, [schema, mode])

/** A served workspace schema with the claim reader its owner defaults call. */
async function servedSchema(): Promise<string> {
  const schema = newSchema()
  // The CREATE SCHEMA trigger registers it (backenly_pgrst_on_schema_create).
  await sql(`CREATE SCHEMA "${schema}"`)
  await sql(
    `CREATE FUNCTION "${schema}".backenly_jwt_claim(claim text) RETURNS text LANGUAGE sql STABLE
       AS $$ SELECT nullif(current_setting('request.jwt.claims', true), '')::json ->> claim $$`,
  )
  const served = (await sql<{ s: string }>(`SELECT public.backenly_pgrst_current_schemas() AS s`))[0].s.split(',')
  expect(served).toContain(schema)
  return schema
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!ADMIN_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  DB_URL = urlForDatabase(ADMIN_URL, DB_NAME)
  APP = decodeURIComponent(new URL(ADMIN_URL).username)

  await adminExec(`DROP DATABASE IF EXISTS ${DB_NAME}`)
  await adminExec(`CREATE DATABASE ${DB_NAME}`)
  // This suite's connection is the application's role, as the event triggers
  // and default privileges see it.
  await adminExec(`ALTER DATABASE ${DB_NAME} SET backenly.app_role = '${APP}'`)
  // One project's database: direct access leaves its read-write logins alone
  // (scripts/setup-direct-access.sql, section 7), and no cluster role of
  // another suite is touched by installing it here.
  await adminExec(`ALTER DATABASE ${DB_NAME} SET backenly.database_tenancy = 'dedicated'`)

  await installPostgrestFiles()
  installDirectAccess()
}, 180_000)

afterAll(async () => {
  for (const role of rolesMade.reverse()) {
    await sql(`DROP OWNED BY "${role}" CASCADE`).catch(() => {})
  }
  await sql(`DROP OWNED BY ${TEST_AUTHENTICATOR} CASCADE`).catch(() => {})
  await adminExec(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`).catch(() => {})
  for (const role of rolesMade) await adminExec(`DROP ROLE IF EXISTS "${role}"`).catch(() => {})
  await adminExec(`DROP ROLE IF EXISTS ${TEST_AUTHENTICATOR}`).catch(() => {})
}, 120_000)

describe('the next CREATE TABLE', () => {
  it('widens a narrowed grant again on a managed schema, as it always has', async () => {
    const schema = await servedSchema()
    await sql(`CREATE TABLE ${T(schema, 'notes')} (id int PRIMARY KEY, body text)`)
    await sql(`REVOKE ALL ON ${T(schema, 'notes')} FROM anon, authenticated, service_role`)
    await sql(`GRANT SELECT ON ${T(schema, 'notes')} TO authenticated`)
    expect(await apiGrants(schema, 'notes')).toEqual(['authenticated:SELECT'])

    await sql(`CREATE TABLE ${T(schema, 'other')} (id int PRIMARY KEY)`)

    expect(await apiGrants(schema, 'notes')).toEqual(
      expect.arrayContaining(['anon:SELECT', 'authenticated:DELETE', 'authenticated:INSERT', 'authenticated:UPDATE']),
    )
  })

  it('leaves every grant of a customer-managed schema as its migrations wrote it', async () => {
    const schema = await servedSchema()
    await sql(`CREATE TABLE ${T(schema, 'notes')} (id int PRIMARY KEY, body text)`)
    await setMode(schema, 'customer')
    await sql(`REVOKE ALL ON ${T(schema, 'notes')} FROM anon, authenticated, service_role`)
    await sql(`GRANT SELECT ON ${T(schema, 'notes')} TO authenticated`)

    await sql(`CREATE TABLE ${T(schema, 'other')} (id int PRIMARY KEY)`)

    expect(await apiGrants(schema, 'notes')).toEqual(['authenticated:SELECT'])
    // The new table is the project's to grant: neither the trigger nor the
    // platform's default privileges gave the API roles anything.
    expect(await apiGrants(schema, 'other')).toEqual([])
  })

  it('still closes Backenly\'s own tables to the API roles on a customer-managed schema', async () => {
    const schema = await servedSchema()
    await setMode(schema, 'customer')
    await sql(`CREATE TABLE ${T(schema, 'users')} (id uuid PRIMARY KEY, password text)`)
    await sql(`GRANT SELECT ON ${T(schema, 'users')} TO anon`)
    await sql(`CREATE TABLE ${T(schema, '_bookkeeping')} (id int PRIMARY KEY)`)
    expect(await apiGrants(schema, 'users')).toEqual([])
    expect(await apiGrants(schema, '_bookkeeping')).toEqual([])
  })

  it('still asks PostgREST to reload, so what a customer-managed schema creates is served at once', async () => {
    const schema = await servedSchema()
    await setMode(schema, 'customer')
    const listener = new Client({ connectionString: DB_URL })
    await listener.connect()
    const heard: string[] = []
    listener.on('notification', (n) => {
      if (n.channel === 'pgrst') heard.push(n.payload ?? '')
    })
    try {
      await listener.query('LISTEN pgrst')
      await sql(`CREATE FUNCTION "${schema}".answer() RETURNS int LANGUAGE sql AS $$ SELECT 42 $$`)
      const until = Date.now() + 2_000
      while (!heard.includes('reload schema') && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
      expect(heard).toContain('reload schema')
    } finally {
      await listener.end()
    }
  })
})

describe('policies and defaults Backenly adds by itself', () => {
  const ownedTable = (schema: string) =>
    `CREATE TABLE ${T(schema, 'posts')} (id int PRIMARY KEY, owner_id uuid, deleted_at timestamptz);
     ALTER TABLE ${T(schema, 'posts')} ENABLE ROW LEVEL SECURITY;
     ALTER TABLE ${T(schema, 'posts')} ADD COLUMN title text`

  it('are added on a managed schema, as before', async () => {
    const schema = await servedSchema()
    await sql(ownedTable(schema))
    expect(await policies(schema, 'posts')).toEqual(['bkn_pgrst_soft_delete'])
    expect(await columnDefault(schema, 'posts', 'owner_id')).toContain('backenly_jwt_claim')
  })

  it('are never added on a customer-managed schema', async () => {
    const schema = await servedSchema()
    await setMode(schema, 'customer')
    await sql(ownedTable(schema))
    expect(await policies(schema, 'posts')).toEqual([])
    expect(await columnDefault(schema, 'posts', 'owner_id')).toBeNull()
  })
})

describe('registration, which runs again on every self-heal', () => {
  it('widens nothing on a customer-managed schema and adds no policy or default', async () => {
    const schema = await servedSchema()
    await setMode(schema, 'customer')
    await sql(
      `CREATE TABLE ${T(schema, 'posts')} (id int PRIMARY KEY, owner_id uuid, deleted_at timestamptz);
       ALTER TABLE ${T(schema, 'posts')} ENABLE ROW LEVEL SECURITY;
       GRANT SELECT ON ${T(schema, 'posts')} TO authenticated;
       CREATE POLICY own ON ${T(schema, 'posts')} FOR SELECT TO authenticated USING (true)`,
    )

    await sql(`SELECT public.backenly_pgrst_register_schema($1)`, [schema])
    await sql(`SELECT public.backenly_pgrst_reload()`)

    expect(await apiGrants(schema, 'posts')).toEqual(['authenticated:SELECT'])
    expect(await policies(schema, 'posts')).toEqual(['own'])
    expect(await columnDefault(schema, 'posts', 'owner_id')).toBeNull()
  })

  it('grants a managed schema every table, as before', async () => {
    const schema = await servedSchema()
    await sql(`CREATE TABLE ${T(schema, 'posts')} (id int PRIMARY KEY)`)
    await sql(`REVOKE ALL ON ${T(schema, 'posts')} FROM anon, authenticated, service_role`)
    await sql(`SELECT public.backenly_pgrst_register_schema($1)`, [schema])
    expect(await apiGrants(schema, 'posts')).toEqual(expect.arrayContaining(['anon:SELECT', 'authenticated:SELECT']))
  })
})

describe('switching who manages a schema', () => {
  it('changes nothing that exists when a schema becomes customer-managed', async () => {
    const schema = await servedSchema()
    await sql(`CREATE TABLE ${T(schema, 'notes')} (id int PRIMARY KEY, owner_id uuid, deleted_at timestamptz)`)
    await sql(`ALTER TABLE ${T(schema, 'notes')} ENABLE ROW LEVEL SECURITY`)
    await sql(`ALTER TABLE ${T(schema, 'notes')} ADD COLUMN body text`)
    const before = { grants: await apiGrants(schema, 'notes'), policies: await policies(schema, 'notes'), d: await columnDefault(schema, 'notes', 'owner_id') }

    await setMode(schema, 'customer')

    expect({ grants: await apiGrants(schema, 'notes'), policies: await policies(schema, 'notes'), d: await columnDefault(schema, 'notes', 'owner_id') }).toEqual(before)
    expect((await sql<{ c: boolean }>(`SELECT public.backenly_pgrst_is_customer_managed($1) AS c`, [schema]))[0].c).toBe(true)
  })

  it('gives Backenly\'s grants back at once when it becomes managed again', async () => {
    const schema = await servedSchema()
    await setMode(schema, 'customer')
    await sql(`CREATE TABLE ${T(schema, 'notes')} (id int PRIMARY KEY)`)
    expect(await apiGrants(schema, 'notes')).toEqual([])

    await setMode(schema, 'managed')

    expect(await apiGrants(schema, 'notes')).toEqual(expect.arrayContaining(['anon:SELECT', 'authenticated:INSERT']))
    expect((await sql<{ c: boolean }>(`SELECT public.backenly_pgrst_is_customer_managed($1) AS c`, [schema]))[0].c).toBe(false)
  })

  it('makes a preview branch follow the project it branches', async () => {
    const schema = await servedSchema()
    await setMode(schema, 'customer')
    const [row] = await sql<{ c: boolean }>(`SELECT public.backenly_pgrst_is_customer_managed($1) AS c`, [`${schema}_br_feature_x`])
    expect(row.c).toBe(true)
  })

  it('refuses a schema that is not a canonical workspace, and a mode it does not know', async () => {
    await expect(setMode('public', 'customer')).rejects.toThrow(/not a canonical workspace schema/)
    await expect(setMode(`${newSchema()}_staging`, 'customer')).rejects.toThrow(/not a canonical workspace schema/)
    const schema = await servedSchema()
    await expect(sql(`SELECT public.backenly_pgrst_set_security_mode($1, 'open')`, [schema])).rejects.toThrow(/Unknown security mode/)
    await expect(setMode(newSchema(), 'customer')).rejects.toThrow(/does not exist/)
  })

  it('is closed to everyone but the application', async () => {
    const [row] = await sql<{ setter: boolean; reader: boolean; mirror: boolean }>(
      `SELECT has_function_privilege('public', 'public.backenly_pgrst_set_security_mode(text,text)', 'EXECUTE') AS setter,
              has_function_privilege('public', 'public.backenly_pgrst_is_customer_managed(text)', 'EXECUTE') AS reader,
              has_table_privilege('public', 'public.backenly_pgrst_security_mode', 'SELECT') AS mirror`,
    )
    expect(row).toEqual({ setter: false, reader: false, mirror: false })
  })
})

describe('revoking a read-write login', () => {
  it("hands what it owned to the project's owner role, never to the platform's", async () => {
    const schema = await servedSchema()
    const hex = randomBytes(6).toString('hex')
    const login = `bkn_rw_${hex}`
    const owner = `bkn_own_${hex}`
    rolesMade.push(login, owner)
    await sql(`SELECT public.backenly_direct_create_role($1, $2, $3, 'READ_WRITE')`, [login, randomBytes(24).toString('base64url'), schema])
    // What the login created over its connection: a SECURITY DEFINER function.
    await sql(
      `CREATE FUNCTION "${schema}".publish() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 1 $$;
       ALTER FUNCTION "${schema}".publish() OWNER TO "${login}"`,
    )

    const [dropped] = await sql<{ gone: boolean }>(`SELECT public.backenly_direct_drop_role($1) AS gone`, [login])

    expect(dropped.gone).toBe(true)
    const [fn] = await sql<{ owner: string }>(
      `SELECT pg_get_userbyid(p.proowner)::text AS owner FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = 'publish'`,
      [schema],
    )
    expect(fn.owner).toBe(owner)
    expect(fn.owner).not.toBe(APP)
    expect((await sql(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [login])).length).toBe(0)
    // The application still acts for the project's owner role, as the sync arranges.
    const [member] = await sql<{ m: boolean }>(`SELECT pg_has_role($1, $2, 'MEMBER') AS m`, [APP, owner])
    expect(member.m).toBe(true)
  })

  it('needs no owner role for a login that owned nothing', async () => {
    const schema = await servedSchema()
    const hex = randomBytes(6).toString('hex')
    const login = `bkn_ro_${hex}`
    rolesMade.push(login)
    await sql(`SELECT public.backenly_direct_create_role($1, $2, $3, 'READ_ONLY')`, [login, randomBytes(24).toString('base64url'), schema])
    const [dropped] = await sql<{ gone: boolean }>(`SELECT public.backenly_direct_drop_role($1) AS gone`, [login])
    expect(dropped.gone).toBe(true)
    expect((await sql(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [`bkn_own_${hex}`])).length).toBe(0)
  })
})

describe("a release's SQL install", () => {
  it("leaves a customer-managed schema's policies, grants and function grants exactly as they were", async () => {
    const schema = await servedSchema()
    await setMode(schema, 'customer')
    await sql(
      `CREATE TABLE ${T(schema, 'ledger')} (id int PRIMARY KEY, account uuid, owner_id uuid, deleted_at timestamptz);
       ALTER TABLE ${T(schema, 'ledger')} ENABLE ROW LEVEL SECURITY;
       REVOKE ALL ON ${T(schema, 'ledger')} FROM anon, authenticated, service_role;
       GRANT SELECT ON ${T(schema, 'ledger')} TO authenticated;
       GRANT UPDATE (account) ON ${T(schema, 'ledger')} TO authenticated;
       CREATE POLICY service_all ON ${T(schema, 'ledger')} TO service_role USING (true) WITH CHECK (true);
       CREATE POLICY read_own ON ${T(schema, 'ledger')} FOR SELECT TO authenticated USING (owner_id::text = "${schema}".backenly_jwt_claim('sub'));
       CREATE FUNCTION "${schema}".publish(expected int) RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT expected $$;
       REVOKE EXECUTE ON FUNCTION "${schema}".publish(int) FROM PUBLIC;
       GRANT EXECUTE ON FUNCTION "${schema}".publish(int) TO authenticated`,
    )
    const snapshot = async () => ({
      policies: await sql(
        `SELECT tablename, policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies WHERE schemaname = $1 ORDER BY 1, 2`,
        [schema],
      ),
      grants: await sql(
        `SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants WHERE table_schema = $1 ORDER BY 1, 2, 3`,
        [schema],
      ),
      columns: await sql(
        `SELECT table_name, column_name, grantee, privilege_type FROM information_schema.column_privileges
          WHERE table_schema = $1 AND grantee IN ('anon', 'authenticated', 'service_role') ORDER BY 1, 2, 3, 4`,
        [schema],
      ),
      functions: await sql(
        `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 ORDER BY 1`,
        [schema],
      ),
      defaults: await sql(
        `SELECT table_name, column_name, column_default FROM information_schema.columns WHERE table_schema = $1 ORDER BY 1, 2`,
        [schema],
      ),
    })
    const before = await snapshot()

    await installPostgrestFiles()
    installDirectAccess()

    expect(await snapshot()).toEqual(before)
  })
})

/** A pg client as the restore's raw client: the two calls the module makes. */
function rawClient(client: Client): WorkspaceRawClient {
  return {
    $queryRawUnsafe: async (query: string, ...params: unknown[]) => (await client.query(query, params)).rows,
    $executeRawUnsafe: async (query: string, ...params: unknown[]) => (await client.query(query, params)).rowCount ?? 0,
  } as unknown as WorkspaceRawClient
}

describe('a snapshot restore', () => {
  /**
   * The schema a restore replaced, owned by the project's owner role with the
   * grants its migrations made, and the one the replay made from a dump with
   * no owners or privileges, as the restore's grants sync leaves it: the
   * schema and its tables the owner role's, the functions still the
   * application's, PostgreSQL's default privileges only. Names outside the
   * workspace pattern, so the event triggers leave both alone and the module
   * is all that acts. `app` stands for the application, so the module runs
   * with the application's privileges rather than a superuser's.
   */
  async function replacedAndRestored() {
    const hex = randomBytes(6).toString('hex')
    const app = `bkn_test_app_${hex}`
    const owner = `bkn_own_${hex}`
    rolesMade.push(app, owner)
    await sql(`CREATE ROLE "${app}" NOLOGIN`)
    await sql(`CREATE ROLE "${owner}" NOLOGIN`)
    await sql(`GRANT "${owner}" TO "${app}"`)
    const replaced = `rst_${hex}_old`
    const restored = `rst_${hex}_new`
    const objects = (s: string) =>
      `CREATE TABLE "${s}".ledger (id serial PRIMARY KEY, account uuid, title text);
       CREATE VIEW "${s}".ledger_view AS SELECT id FROM "${s}".ledger;
       CREATE FUNCTION "${s}".publish(expected int) RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT expected $$;
       CREATE FUNCTION "${s}".helper() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`
    // Backenly's own function, made by the application in both, as Backenly makes it.
    const backenlys = (s: string) =>
      `CREATE FUNCTION "${s}".backenly_notify_realtime() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$`
    await sql(`CREATE SCHEMA "${replaced}" AUTHORIZATION "${owner}"`)
    await sql(`SET ROLE "${owner}"; ${objects(replaced)}; RESET ROLE`)
    await sql(`SET ROLE "${app}"; ${backenlys(replaced)}; RESET ROLE`)
    await sql(
      `GRANT USAGE ON SCHEMA "${replaced}" TO authenticated;
       GRANT SELECT ON "${replaced}".ledger TO authenticated;
       GRANT UPDATE (title) ON "${replaced}".ledger TO authenticated;
       GRANT SELECT ON "${replaced}".ledger_view TO anon;
       GRANT USAGE ON SEQUENCE "${replaced}".ledger_id_seq TO authenticated;
       REVOKE EXECUTE ON FUNCTION "${replaced}".publish(int) FROM PUBLIC;
       GRANT EXECUTE ON FUNCTION "${replaced}".publish(int) TO authenticated`,
    )
    // The replay, made by the application, plus a SECURITY DEFINER function
    // the replaced schema did not have; then the grants sync's hand-over.
    await sql(`CREATE SCHEMA "${restored}" AUTHORIZATION "${owner}"`)
    await sql(
      `SET ROLE "${app}"; ${objects(restored)}; ${backenlys(restored)};
       CREATE FUNCTION "${restored}".orphan() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 2 $$;
       RESET ROLE;
       ALTER TABLE "${restored}".ledger OWNER TO "${owner}";
       ALTER VIEW "${restored}".ledger_view OWNER TO "${owner}"`,
    )
    return { app, owner, replaced, restored }
  }

  async function asApp<R>(app: string, run: (db: WorkspaceRawClient) => Promise<R>): Promise<R> {
    const client = new Client({ connectionString: DB_URL })
    await client.connect()
    try {
      await client.query(`SET ROLE "${app}"`)
      return await run(rawClient(client))
    } finally {
      await client.end()
    }
  }

  /** The restore, as restoreWorkspace runs it: read the replaced schema, then put back. */
  const restore = (app: string, input: { replaced: string; restored: string; ownerRole: string; customerManaged: boolean }) =>
    asApp(app, async (db) =>
      restoreAccess(db, {
        schema: input.restored,
        captured: await captureAccess(db, input.replaced),
        ownerRole: input.ownerRole,
        customerManaged: input.customerManaged,
      }),
    )

  const fn = async (schema: string, name: string) =>
    (await sql<{ owner: string; execute: boolean; authed: boolean }>(
      `SELECT pg_get_userbyid(p.proowner)::text AS owner,
              has_function_privilege('public', p.oid, 'EXECUTE') AS execute,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authed
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2`,
      [schema, name],
    ))[0]

  it("gives every project's own functions back a project owner and their grants, and closes one it cannot know", async () => {
    const { app, owner, replaced, restored } = await replacedAndRestored()
    expect(await fn(restored, 'publish')).toEqual({ owner: app, execute: true, authed: true })

    const result = await restore(app, { replaced, restored, ownerRole: owner, customerManaged: false })

    expect(result.problems).toEqual([])
    expect(await fn(restored, 'publish')).toEqual({ owner, execute: false, authed: true })
    expect((await fn(restored, 'helper')).owner).toBe(owner)
    // No counterpart, so its grants are unknown: callable by nobody until a migration says.
    expect(await fn(restored, 'orphan')).toEqual({ owner, execute: false, authed: false })
    expect(result.functionsClosed.join('\n')).toContain('orphan')
    // Backenly's own function stays the platform's.
    expect((await fn(restored, 'backenly_notify_realtime')).owner).toBe(app)
    // A managed project's table grants are the event trigger's to make, not this module's.
    expect(await apiGrants(restored, 'ledger')).toEqual([])
  })

  it("puts back a customer-managed project's grants on its schema, tables, views, sequences and columns", async () => {
    const { app, owner, replaced, restored } = await replacedAndRestored()

    const result = await restore(app, { replaced, restored, ownerRole: owner, customerManaged: true })

    expect(result.problems).toEqual([])
    expect(result.schemaGrantsCopied).toBe(true)
    expect(await apiGrants(restored, 'ledger')).toEqual(['authenticated:SELECT'])
    expect(await apiGrants(restored, 'ledger_view')).toEqual(['anon:SELECT'])
    const access = async (s: string) =>
      (await sql<Record<string, boolean>>(
        `SELECT has_schema_privilege('authenticated', $1, 'USAGE') AS usage,
                has_column_privilege('authenticated', $1 || '.ledger', 'title', 'UPDATE') AS title,
                has_column_privilege('authenticated', $1 || '.ledger', 'account', 'UPDATE') AS account,
                has_sequence_privilege('authenticated', $1 || '.ledger_id_seq', 'USAGE') AS seq`,
        [s],
      ))[0]
    expect(await access(restored)).toEqual(await access(replaced))
    expect(await access(restored)).toEqual({ usage: true, title: true, account: false, seq: true })
  })

  it('leaves a SECURITY DEFINER function it cannot give a project owner callable by nobody', async () => {
    const { app, owner, replaced, restored } = await replacedAndRestored()
    const missing = `bkn_own_${randomBytes(6).toString('hex')}`

    const result = await restore(app, { replaced, restored, ownerRole: missing, customerManaged: false })

    // Its counterpart's owner, the project's owner role, takes the function that had one.
    expect(await fn(restored, 'publish')).toEqual({ owner, execute: false, authed: true })
    // The orphan has neither: still the platform's, so nobody may execute it.
    expect(await fn(restored, 'orphan')).toEqual({ owner: app, execute: false, authed: false })
    expect(result.functionsClosed.join('\n')).toContain('could not be given an owner of the project')
  })

  it("never gives the platform's role a project's function named like Backenly's, an exact name included", async () => {
    const { app, owner, replaced, restored } = await replacedAndRestored()
    // A login's definer called backenly_anything, and one squatting a name
    // Backenly really uses: the replaced schema has them as the project's.
    const squats = (s: string) =>
      `CREATE FUNCTION "${s}".backenly_pwn() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT current_user::text $$;
       CREATE FUNCTION "${s}".backenly_notify_presence() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT current_user::text $$`
    await sql(`SET ROLE "${owner}"; ${squats(replaced)}; RESET ROLE`)
    // The replay makes them as the application, as it makes everything.
    await sql(`SET ROLE "${app}"; ${squats(restored)}; RESET ROLE`)
    expect((await fn(restored, 'backenly_pwn')).owner).toBe(app)

    const result = await restore(app, { replaced, restored, ownerRole: owner, customerManaged: true })

    expect(result.problems).toEqual([])
    expect((await fn(restored, 'backenly_pwn')).owner).toBe(owner)
    expect((await fn(restored, 'backenly_notify_presence')).owner).toBe(owner)
    expect((await sql<{ who: string }>(`SELECT "${restored}".backenly_pwn() AS who`))[0].who).toBe(owner)
    // Backenly's own, unchanged, stays the platform's.
    expect((await fn(restored, 'backenly_notify_realtime')).owner).toBe(app)
    expect(result.platformFunctionsReplaced).toEqual([])
  })

  it("puts back the version of Backenly's function the platform runs now over an older one from the snapshot", async () => {
    const { app, owner, replaced, restored } = await replacedAndRestored()
    await sql(`SET ROLE "${app}";
      CREATE OR REPLACE FUNCTION "${restored}".backenly_notify_realtime() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 3 $$;
      RESET ROLE`)
    await sql(`REVOKE EXECUTE ON FUNCTION "${replaced}".backenly_notify_realtime() FROM PUBLIC`)

    const result = await restore(app, { replaced, restored, ownerRole: owner, customerManaged: false })

    expect(result.problems).toEqual([])
    expect(result.platformFunctionsReplaced).toEqual([`"${restored}"."backenly_notify_realtime"()`])
    expect((await sql<{ n: number }>(`SELECT "${restored}".backenly_notify_realtime() AS n`))[0].n).toBe(1)
    // The platform's still, with the grants it had: not PUBLIC's, as the replay left it.
    expect(await fn(restored, 'backenly_notify_realtime')).toEqual({ owner: app, execute: false, authed: false })
  })

  it("copies no invoker's grants onto a definer of its name, and no table's onto a view of its name", async () => {
    const { app, owner, replaced, restored } = await replacedAndRestored()
    await sql(`SET ROLE "${owner}";
      CREATE FUNCTION "${replaced}".swapped() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
      CREATE TABLE "${replaced}".shape (id int);
      RESET ROLE;
      GRANT EXECUTE ON FUNCTION "${replaced}".swapped() TO anon;
      GRANT SELECT ON "${replaced}".shape TO anon`)
    await sql(`SET ROLE "${app}";
      CREATE FUNCTION "${restored}".swapped() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 1 $$;
      CREATE VIEW "${restored}".shape AS SELECT 1 AS id;
      RESET ROLE;
      ALTER VIEW "${restored}".shape OWNER TO "${owner}"`)

    const result = await restore(app, { replaced, restored, ownerRole: owner, customerManaged: true })

    expect(await fn(restored, 'swapped')).toEqual({ owner, execute: false, authed: false })
    expect(result.functionsClosed.join('\n')).toMatch(/swapped.*not SECURITY DEFINER/)
    expect(await apiGrants(restored, 'shape')).toEqual([])
  })

  it('closes every SECURITY DEFINER function when the replaced schema could not be read', async () => {
    const { app, owner, restored } = await replacedAndRestored()

    const result = await asApp(app, (db) => restoreAccess(db, { schema: restored, captured: null, ownerRole: owner, customerManaged: true }))

    expect(await fn(restored, 'publish')).toEqual({ owner, execute: false, authed: false })
    expect(result.problems.join('\n')).toContain('no schema to take grants from')
  })
})

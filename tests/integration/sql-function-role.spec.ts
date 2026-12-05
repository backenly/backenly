/**
 * THE ROLE A PROJECT'S SQL FUNCTIONS RUN AS (scripts/sql/sql-functions.sql)
 * =========================================================================
 *
 * Two projects on one database, the installer's own files, and the DDL event
 * trigger that keeps grants in step: a project's function role is NOLOGIN, a
 * member of no role, holds what `authenticated` holds in its own project's
 * schemas (its preview branches' included) and nothing in another project's,
 * never `users` or a `_` table, and no CREATE. A function is handed to it only
 * when it is written the way Backenly runs project functions, and EXECUTE goes
 * to the REST roles by name. Run in a database made for this suite, so the
 * event triggers it installs touch nothing else.
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { Client } from 'pg'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { dropLogins } from '@/lib/projects/logins'
import { ensureSqlFunctionRole, sqlFunctionsAvailable } from '@/lib/sql-functions/role'

const base = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
const dbName = `sqlfn_role_${crypto.randomBytes(4).toString('hex')}_test`
const A = `workspace_${crypto.randomUUID()}`
const B = `workspace_${crypto.randomUUID()}`
const BRANCH = `${A}_br_feature`
const ROLE = `bkn_sqlfn_${crypto.randomBytes(8).toString('hex')}`

let admin: Client
let db: Client

const sqlFile = (name: string) => fs.readFileSync(path.join(process.cwd(), 'scripts', 'sql', name), 'utf8')
const one = async <T = any>(sql: string, params: unknown[] = []): Promise<T> => (await db.query(sql, params)).rows[0] as T
const can = async (fn: string, ...args: string[]) =>
  (await one<{ ok: boolean }>(`SELECT ${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) AS ok`, args)).ok
const refusal = async (sql: string, params: unknown[] = []): Promise<string> => {
  try {
    await db.query(sql, params)
    return ''
  } catch (err) {
    return (err as Error).message
  }
}

beforeAll(async () => {
  admin = new Client({ connectionString: base.toString() })
  await admin.connect()
  await admin.query(`CREATE DATABASE "${dbName}"`)
  const url = new URL(base.toString())
  url.pathname = `/${dbName}`
  db = new Client({ connectionString: url.toString() })
  await db.connect()
  await db.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$`)
  for (const file of ['postgrest-schema-registry.sql', 'postgrest-ddl-sync.sql', 'sql-functions.sql']) await db.query(sqlFile(file))
  for (const s of [A, B]) {
    await db.query(`CREATE SCHEMA "${s}"`)
    await db.query(`SELECT public.backenly_pgrst_register_schema($1)`, [s])
  }
  await db.query(`CREATE TABLE "${A}".items (id serial PRIMARY KEY, v text)`)
  await db.query(`CREATE TABLE "${A}".users (id uuid PRIMARY KEY, email text, password text)`)
  await db.query(`CREATE TABLE "${A}"._sessions (id uuid PRIMARY KEY)`)
  await db.query(`CREATE TABLE "${B}".secret (v text)`)
  await db.query(`SELECT public.backenly_sqlfn_role_ensure($1, $2)`, [A, ROLE])
}, 120_000)

afterAll(async () => {
  await db?.end().catch(() => {})
  if (admin) {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]).catch(() => {})
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => {})
    await admin.query(`DROP ROLE IF EXISTS "${ROLE}"`).catch(() => {})
    await admin.end().catch(() => {})
  }
}, 120_000)

describe('the installer', () => {
  it('marks the database as able to hold project functions', async () => {
    expect((await one<{ v: number }>(`SELECT public.backenly_sql_functions_version() AS v`)).v).toBe(1)
  })
})

describe('a project\'s function role', () => {
  it('cannot log in, bypass row security, create roles or databases, and belongs to no role', async () => {
    const r = await one(`SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = $1`, [ROLE])
    expect(r).toEqual({ rolcanlogin: false, rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false })
    const member = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $1)`, [ROLE])
    expect(member.n).toBe(0)
  })

  it('uses its own project\'s schema, and not another project\'s; it creates nothing in either', async () => {
    expect(await can('has_schema_privilege', ROLE, A, 'USAGE')).toBe(true)
    expect(await can('has_schema_privilege', ROLE, A, 'CREATE')).toBe(false)
    expect(await can('has_schema_privilege', ROLE, B, 'USAGE')).toBe(false)
  })

  it('reads and writes its project\'s tables as `authenticated` does, never users or a `_` table', async () => {
    for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) expect(await can('has_table_privilege', ROLE, `"${A}".items`, p)).toBe(true)
    expect(await can('has_table_privilege', ROLE, `"${A}".items`, 'TRUNCATE')).toBe(false)
    for (const t of ['users', '_sessions']) {
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) expect(await can('has_table_privilege', ROLE, `"${A}".${t}`, p)).toBe(false)
    }
  })

  it('gets a table created later from the DDL event trigger, but not a later `_` table', async () => {
    await db.query(`CREATE TABLE "${A}".orders (id serial PRIMARY KEY, total int)`)
    await db.query(`CREATE TABLE "${A}"._later (id int)`)
    expect(await can('has_table_privilege', ROLE, `"${A}".orders`, 'SELECT')).toBe(true)
    expect(await can('has_sequence_privilege', ROLE, `"${A}".orders_id_seq`, 'USAGE')).toBe(true)
    expect(await can('has_table_privilege', ROLE, `"${A}"._later`, 'SELECT')).toBe(false)
  })

  it('gets a preview branch\'s schema of its own project too', async () => {
    await db.query(`CREATE SCHEMA "${BRANCH}"`)
    await db.query(`SELECT public.backenly_pgrst_register_schema($1)`, [BRANCH])
    await db.query(`CREATE TABLE "${BRANCH}".items (id serial PRIMARY KEY, v text)`)
    expect(await can('has_schema_privilege', ROLE, BRANCH, 'USAGE')).toBe(true)
    expect(await can('has_table_privilege', ROLE, `"${BRANCH}".items`, 'SELECT')).toBe(true)
  })

  it('reaches nothing in another project\'s schema, even as itself', async () => {
    await db.query(`SET ROLE "${ROLE}"`)
    try {
      expect(await refusal(`SELECT * FROM "${B}".secret`)).toMatch(/permission denied for schema/)
      expect(await refusal(`SELECT * FROM "${A}".items`)).toBe('')
    } finally {
      await db.query('RESET ROLE')
    }
  })

  it('is kept by its schema: ensuring again is a no-op, another name for it is refused, and so is a bad name', async () => {
    expect((await one<{ r: string }>(`SELECT public.backenly_sqlfn_role_ensure($1, $2) AS r`, [A, ROLE])).r).toBe(ROLE)
    expect(await refusal(`SELECT public.backenly_sqlfn_role_ensure($1, $2)`, [A, `bkn_sqlfn_${'0'.repeat(16)}`])).toMatch(/already runs its functions as another role/)
    expect(await refusal(`SELECT public.backenly_sqlfn_role_ensure($1, $2)`, [B, 'bkn_fn_123456789abc'])).toMatch(/not a function role name/)
    expect(await refusal(`SELECT public.backenly_sqlfn_role_ensure($1, $2)`, [BRANCH, ROLE])).toMatch(/not a project schema/)
  })
})

describe('handing a function to the role', () => {
  const definer = (name: string, extra = '') =>
    `CREATE FUNCTION "${A}".${name}() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = "${A}", pg_temp ${extra} AS $$ SELECT 1 $$`

  it('gives it to the role, callable by authenticated and service_role, not by PUBLIC or anon', async () => {
    await db.query(definer('count_items'))
    expect((await one<{ n: number }>(`SELECT public.backenly_sqlfn_adopt($1, 'count_items') AS n`, [A])).n).toBe(1)
    const f = `"${A}".count_items()`
    expect((await one<{ owner: string }>(`SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE oid = $1::regprocedure`, [f])).owner).toBe(ROLE)
    expect(await can('has_function_privilege', 'authenticated', f, 'EXECUTE')).toBe(true)
    expect(await can('has_function_privilege', 'service_role', f, 'EXECUTE')).toBe(true)
    expect(await can('has_function_privilege', 'anon', f, 'EXECUTE')).toBe(false)
    expect(await can('has_schema_privilege', ROLE, A, 'CREATE')).toBe(false)
  })

  it('refuses a function not written as Backenly runs them, and hands over nothing', async () => {
    await db.query(`CREATE FUNCTION "${A}".invoker_fn() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`)
    expect(await refusal(`SELECT public.backenly_sqlfn_adopt($1, 'invoker_fn')`, [A])).toMatch(/not written the way Backenly runs project functions/)
    await db.query(`CREATE FUNCTION "${A}".wide_path() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$ SELECT 1 $$`)
    expect(await refusal(`SELECT public.backenly_sqlfn_adopt($1, 'wide_path')`, [A])).toMatch(/not written the way/)
    const owner = await one<{ owner: string }>(`SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'wide_path'`)
    expect(owner.owner).not.toBe(ROLE)
  })

  it('opens a function to anon only when asked by name, and never to PUBLIC', async () => {
    const f = `"${A}".count_items()`
    await db.query(`SELECT public.backenly_sqlfn_set_execute($1::regprocedure, 'anon', true)`, [f])
    expect(await can('has_function_privilege', 'anon', f, 'EXECUTE')).toBe(true)
    await db.query(`SELECT public.backenly_sqlfn_set_execute($1::regprocedure, 'anon', false)`, [f])
    expect(await can('has_function_privilege', 'anon', f, 'EXECUTE')).toBe(false)
    expect(await refusal(`SELECT public.backenly_sqlfn_set_execute($1::regprocedure, 'public', true)`, [f])).toMatch(/not to PUBLIC/)
    expect(await refusal(`SELECT public.backenly_sqlfn_set_execute($1::regprocedure, 'postgres', true)`, [f])).toMatch(/anon, authenticated or service_role/)
  })

  it('changes who may call only the project\'s own functions', async () => {
    expect(await refusal(`SELECT public.backenly_sqlfn_set_execute('"${A}".invoker_fn()'::regprocedure, 'anon', true)`)).toMatch(/not one of this project's functions/)
  })

  it('adopts after a restore every function the role should own, leaving Backenly\'s own', async () => {
    await db.query(definer('restored_one'))
    await db.query(`CREATE FUNCTION "${A}".backenly_helper() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`)
    await db.query(`DROP FUNCTION "${A}".invoker_fn(); DROP FUNCTION "${A}".wide_path()`)
    expect((await one<{ n: number }>(`SELECT public.backenly_sqlfn_adopt_all($1) AS n`, [A])).n).toBe(1)
    const helper = await one<{ owner: string }>(`SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'backenly_helper'`)
    expect(helper.owner).not.toBe(ROLE)
  })
})

describe('the app side', () => {
  let ownerId: string
  let projectId: string
  let schema: string
  const originalEdition = process.env.BACKENLY_EDITION

  beforeAll(async () => {
    process.env.BACKENLY_EDITION = 'cloud'
    // The project's database is the suite's shared one, which takes the helper
    // the way the installer puts it there.
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION public.backenly_app_role() RETURNS text LANGUAGE sql STABLE AS $f$
      SELECT coalesce(nullif(current_setting('backenly.app_role', true), ''),
        (SELECT rolname::text FROM pg_roles WHERE rolname = 'backenly_app'),
        (SELECT rolname::text FROM pg_roles WHERE rolname = 'backenly_user'), current_user::text) $f$`)
    const client = new Client({ connectionString: base.toString() })
    await client.connect()
    await client.query(sqlFile('sql-functions.sql'))
    await client.end()
    const email = `sqlfn-role-${crypto.randomBytes(6).toString('hex')}@example.test`
    ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'Ada Owner' } })).id
    const project = await createProvisionedProject({ name: 'sqlfn-role', userId: ownerId })
    projectId = project.id
    schema = project.postgresSchema
  }, 120_000)

  afterAll(async () => {
    if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
    const row = projectId ? await prisma.project.findUnique({ where: { id: projectId }, select: { sqlFunctionRole: true } }) : null
    if (row?.sqlFunctionRole) await prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${row.sqlFunctionRole}"`).catch(() => {})
    if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
    if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
    if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
    else process.env.BACKENLY_EDITION = originalEdition
  }, 120_000)

  it('says the database can hold project functions', async () => {
    expect(await sqlFunctionsAvailable(projectId)).toBe(true)
  })

  it('makes one random role per project, keeps it on the project row, and finds it again', async () => {
    const first = await ensureSqlFunctionRole(projectId)
    expect(first).toMatch(/^bkn_sqlfn_[0-9a-f]{16}$/)
    expect(first).not.toContain(projectId.replace(/-/g, '').slice(0, 12))
    expect(await ensureSqlFunctionRole(projectId)).toBe(first)
    const row = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { sqlFunctionRole: true } })
    expect(row.sqlFunctionRole).toBe(first)
    const [usage] = await prisma.$queryRawUnsafe<Array<{ ok: boolean }>>(`SELECT has_schema_privilege($1, $2, 'USAGE') AS ok`, first, schema)
    expect(usage.ok).toBe(true)
  })

  it('drops the role with the project\'s logins', async () => {
    const role = (await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { sqlFunctionRole: true } })).sqlFunctionRole!
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    const retired = await prisma.$transaction((tx) => dropLogins(tx as any, [role]))
    expect(retired).toEqual([])
    const [left] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1`, role)
    expect(left.n).toBe(0)
  })
})

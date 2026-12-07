/**
 * A MIGRATION THAT REPLACES A FUNCTION THE MIGRATION ROLE DOES NOT OWN
 * ===================================================================
 *
 * The runner's ownership preflight asks the catalog, before `migrate deploy`,
 * whether the migration role can alter everything a pending migration may
 * alter. It exists because Prisma writes a FAILED history row the moment a
 * statement is refused, and that row refuses every later deploy until someone
 * resolves it (migration-ownership-recovery.spec.ts rebuilds the 2026-09-24
 * enum incident that taught it).
 *
 * A migration may also replace a function an earlier migration created:
 * 20261203120000_merge_authorship re-issues backend_changes_guard with
 * CREATE OR REPLACE FUNCTION, which needs the function's owner. The preflight
 * read types and relations only, so a guard left with another role passed it,
 * and the deploy then failed with 42501 and wrote that row.
 *
 * This builds the platform's database as releases run it since the app-role
 * cutover: every canonical migration applied by the application role, the
 * migration role, beside a provisioning function the elevated admin owns on
 * purpose. Then one more migration re-issues the ledger guard exactly as the
 * ledger migration wrote it. Real runner entrypoint, real Prisma CLI, real
 * PostgreSQL:
 *
 *   A  the preflight passes while the application role owns the guard, and a
 *      backenly_ function owned by the admin does not refuse it;
 *   B  a guard owned by another role refuses the deploy before Prisma writes
 *      anything, naming the function and its owner, and nothing else;
 *   C  without the preflight, Prisma is refused with 42501 and leaves the
 *      failed row the preflight exists to prevent;
 *   D  with the guard back with the application role, the deploy applies the
 *      replacement.
 *
 * The steps depend on each other in order: this is one release, not four facts.
 */

import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import crypto from 'crypto'
import { Client } from 'pg'

import { assembleMigrationWorkspace, CANONICAL_DIR, type AssembledWorkspace } from '@/tools/managed-db/migration-workspace'

const ROOT = process.cwd()
const LEDGER = '20261018120000_backend_change_ledger'
const EXTRA = '20991231000000_reissue_backend_changes_guard'
const ENTRYPOINT = join(ROOT, 'tools', 'managed-db', 'runner', 'entrypoint.sh').replace(/\\/g, '/')
const CHECKS = join(ROOT, 'tools', 'managed-db', 'runner', 'checks').replace(/\\/g, '/')

const HEX = crypto.randomBytes(4).toString('hex')
const DB_NAME = `backenly_pffn_${HEX}`
const ADMIN_ROLE = `bkn_pffn_admin_${HEX}`
const APP_ROLE = `bkn_pffn_app_${HEX}`
const ADMIN_PW = `admin_pw_${HEX}`
const APP_PW = `app_pw_${HEX}`

let superOnPostgres = ''
let superOnTarget = ''
let adminUrl = ''
let appUrl = ''
let su: Client
let base: AssembledWorkspace
let full: AssembledWorkspace
let scratch = ''
let prismaWrapper = ''

function urlFor(baseUrl: string, db: string, user?: { name: string; password: string }): string {
  const u = new URL(baseUrl)
  u.pathname = `/${db}`
  if (user) {
    u.username = user.name
    u.password = user.password
  }
  return u.toString()
}

async function connect(url: string): Promise<Client> {
  const c = new Client({ connectionString: url })
  c.on('error', () => {})
  await c.connect()
  return c
}

const PRISMA_CLI = require.resolve('prisma/build/index.js')

/** The Prisma CLI directly, as a runner without the preflight would run it. */
function prismaDirect(args: string[], schemaPath: string, url: string): { status: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [PRISMA_CLI, ...args, '--schema', schemaPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
    })
    return { status: 0, output }
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string }
    return { status: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

/** The runner's entrypoint, as the image runs it, connected as the APP role. */
function runner(args: string[]): { status: number; output: string } {
  try {
    const output = execFileSync('sh', [ENTRYPOINT, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DATABASE_URL: appUrl,
        DIRECT_URL: appUrl,
        EXPECT_DATABASE: DB_NAME,
        MIGRATE_PRISMA: prismaWrapper,
        MIGRATE_SCHEMA: full.schemaPath.replace(/\\/g, '/'),
        MIGRATE_CHECKS: CHECKS,
      },
    })
    return { status: 0, output }
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string }
    return { status: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

async function ledger(): Promise<Array<{ finished: boolean; rolledBack: boolean }>> {
  const r = await su.query<{ finished_at: Date | null; rolled_back_at: Date | null }>(
    `SELECT finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name = $1 ORDER BY started_at`,
    [EXTRA],
  )
  return r.rows.map(x => ({ finished: x.finished_at !== null, rolledBack: x.rolled_back_at !== null }))
}

async function guardOwner(): Promise<string> {
  const r = await su.query<{ owner: string }>(
    `SELECT pg_get_userbyid(p.proowner) AS owner FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'backend_changes_guard'`,
  )
  expect(r.rowCount).toBe(1)
  return r.rows[0].owner
}

/** The ledger guard's CREATE OR REPLACE FUNCTION, exactly as the ledger migration wrote it. */
function ledgerGuardStatement(): string {
  const sql = readFileSync(join(ROOT, CANONICAL_DIR, LEDGER, 'migration.sql'), 'utf8')
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION "backend_changes_guard"()')
  const end = sql.indexOf('$$ LANGUAGE plpgsql;', start)
  if (start < 0 || end < 0) throw new Error(`${LEDGER} no longer creates backend_changes_guard as this test expects`)
  return sql.slice(start, end + '$$ LANGUAGE plpgsql;'.length) + '\n'
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  const baseUrl = process.env.TEST_DATABASE_URL
  if (!baseUrl) throw new Error('Refusing: TEST_DATABASE_URL is not set')

  superOnPostgres = urlFor(baseUrl, 'postgres')
  superOnTarget = urlFor(baseUrl, DB_NAME)
  adminUrl = urlFor(baseUrl, DB_NAME, { name: ADMIN_ROLE, password: ADMIN_PW })
  appUrl = urlFor(baseUrl, DB_NAME, { name: APP_ROLE, password: APP_PW })

  const s = await connect(superOnPostgres)
  await s.query(`DROP DATABASE IF EXISTS ${DB_NAME}`)
  await s.query(`DROP ROLE IF EXISTS ${APP_ROLE}`)
  await s.query(`DROP ROLE IF EXISTS ${ADMIN_ROLE}`)
  // The admin is NOT a superuser, like the RDS master: it owns the database and
  // is a member of the application role it hands objects to.
  await s.query(`CREATE ROLE ${ADMIN_ROLE} LOGIN NOSUPERUSER PASSWORD '${ADMIN_PW}'`)
  await s.query(`CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${APP_PW}'`)
  await s.query(`GRANT ${APP_ROLE} TO ${ADMIN_ROLE}`)
  await s.query(`CREATE DATABASE ${DB_NAME} OWNER ${ADMIN_ROLE}`)
  await s.end()

  // `public` as RDS has it: owned by pg_database_owner, no CREATE for PUBLIC.
  const t = await connect(urlFor(baseUrl, DB_NAME))
  await t.query(`ALTER SCHEMA public OWNER TO pg_database_owner`)
  await t.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`)
  await t.end()

  scratch = mkdtempSync(join(tmpdir(), 'pffn-')).replace(/\\/g, '/')
  prismaWrapper = `${scratch}/prisma`
  writeFileSync(
    prismaWrapper,
    `#!/bin/sh\nexec "${process.execPath.replace(/\\/g, '/')}" "${PRISMA_CLI.replace(/\\/g, '/')}" "$@"\n`,
    { mode: 0o755 },
  )

  // Every canonical migration, applied by the admin as the chain began, then
  // the cutover's end state: relations, enums and application functions with
  // the application role, which runs every migration since. A function the
  // application role created after the cutover ends with the same owner.
  const ids = readdirSync(join(ROOT, CANONICAL_DIR), { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
  expect(ids).toContain(LEDGER)
  base = assembleMigrationWorkspace(ROOT)
  full = assembleMigrationWorkspace(ROOT, [{ id: EXTRA, sql: ledgerGuardStatement() }])
  const built = prismaDirect(['migrate', 'deploy'], base.schemaPath, adminUrl)
  if (built.status !== 0) throw new Error(`building the canonical schema failed:\n${built.output}`)

  // As tools/managed-db/sql/app-role-cutover.sql moves them; tables first, so
  // the sequences they own follow them. Provisioning's seam stays with the
  // admin on purpose, as it does on RDS.
  const admin = await connect(adminUrl)
  await admin.query(`
    GRANT USAGE, CREATE ON SCHEMA public TO ${APP_ROLE};
    GRANT CONNECT, TEMPORARY ON DATABASE ${DB_NAME} TO ${APP_ROLE};
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT c.oid::regclass::text AS ident, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.relowner = current_user::regrole
                ORDER BY c.relkind
      LOOP
        IF r.relkind = 'v' THEN EXECUTE format('ALTER VIEW %s OWNER TO ${APP_ROLE}', r.ident);
        ELSIF r.relkind = 'm' THEN EXECUTE format('ALTER MATERIALIZED VIEW %s OWNER TO ${APP_ROLE}', r.ident);
        ELSIF r.relkind = 'f' THEN EXECUTE format('ALTER FOREIGN TABLE %s OWNER TO ${APP_ROLE}', r.ident);
        ELSE EXECUTE format('ALTER TABLE %s OWNER TO ${APP_ROLE}', r.ident);
        END IF;
      END LOOP;
      FOR r IN SELECT c.oid::regclass::text AS ident FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relkind = 'S' AND c.relowner = current_user::regrole
      LOOP EXECUTE format('ALTER SEQUENCE %s OWNER TO ${APP_ROLE}', r.ident); END LOOP;
      -- Enums, domains, ranges (their multiranges follow) and standalone composites: the preflight's type classes.
      FOR r IN SELECT t.oid::regtype::text AS ident FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
                WHERE n.nspname = 'public' AND t.typowner = current_user::regrole
                  AND (t.typtype IN ('e', 'd', 'r')
                       OR (t.typtype = 'c' AND EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c')))
      LOOP EXECUTE format('ALTER TYPE %s OWNER TO ${APP_ROLE}', r.ident); END LOOP;
      FOR r IN SELECT p.oid::regprocedure::text AS ident FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'public' AND p.proowner = current_user::regrole
                  AND p.proname NOT LIKE 'backenly_pgrst%' AND p.proname NOT LIKE 'backenly_direct%'
                  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      LOOP EXECUTE format('ALTER FUNCTION %s OWNER TO ${APP_ROLE}', r.ident); END LOOP;
    END $$;
    CREATE FUNCTION public.backenly_app_role() RETURNS text LANGUAGE sql STABLE AS $f$ SELECT '${APP_ROLE}'::text $f$;
  `)
  await admin.end()

  su = await connect(superOnTarget)
  expect(await guardOwner()).toBe(APP_ROLE)
  // Everything the preflight reads, but provisioning's seam, now with the application role.
  const leftWithAdmin = await su.query<{ ident: string }>(
    `SELECT c.relname AS ident FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relowner = $1::regrole
     UNION ALL
     SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND t.typowner = $1::regrole AND t.typtype IN ('e', 'd', 'r', 'm')
     UNION ALL
     SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proowner = $1::regrole AND p.proname NOT LIKE 'backenly\\_%'`,
    [ADMIN_ROLE],
  )
  expect(leftWithAdmin.rows).toEqual([])
}, 900_000)

afterAll(async () => {
  await su?.end().catch(() => {})
  base?.dispose()
  full?.dispose()
  if (scratch) rmSync(scratch, { recursive: true, force: true })
  const s = await connect(superOnPostgres).catch(() => null)
  if (s) {
    await s.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DB_NAME]).catch(() => {})
    await s.query(`DROP DATABASE IF EXISTS ${DB_NAME}`).catch(() => {})
    await s.query(`DROP ROLE IF EXISTS ${APP_ROLE}`).catch(() => {})
    await s.query(`DROP ROLE IF EXISTS ${ADMIN_ROLE}`).catch(() => {})
    await s.end().catch(() => {})
  }
}, 300_000)

describe('A — the application role owns the guard: the preflight passes', () => {
  it('passes, though a backenly_ function the admin owns is in public', async () => {
    const owner = await su.query<{ owner: string }>(
      `SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'backenly_app_role'`,
    )
    expect(owner.rows.map(r => r.owner)).toEqual([ADMIN_ROLE])
    const r = runner(['preflight'])
    expect(r.output).toMatch(/PREFLIGHT PASSED/)
    expect(r.status).toBe(0)
  }, 180_000)

  // The customer-managed security table scripts/sql/postgrest-schema-registry.sql installs, with the admin on purpose
  // as on RDS: only its definer functions write it. v12.39's staging preflight refused on exactly this table.
  it('passes with the customer-managed security table the admin owns in public', async () => {
    await su.query(
      `CREATE TABLE public.backenly_pgrst_security_mode (schema_name text PRIMARY KEY, mode text NOT NULL, set_at timestamptz NOT NULL DEFAULT now())`,
    )
    await su.query(`ALTER TABLE public.backenly_pgrst_security_mode OWNER TO ${ADMIN_ROLE}`)
    const owner = await su.query<{ owner: string }>(
      `SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = 'public.backenly_pgrst_security_mode'::regclass`,
    )
    expect(owner.rows.map(r => r.owner)).toEqual([ADMIN_ROLE])
    const r = runner(['preflight'])
    expect(r.output).toMatch(/PREFLIGHT PASSED/)
    expect(r.output).not.toContain('backenly_pgrst_security_mode')
    expect(r.status).toBe(0)
  }, 180_000)
})

describe('B — a guard owned by another role refuses the deploy before Prisma writes anything', () => {
  it('names the function and its owner, and nothing else', async () => {
    await su.query(`ALTER FUNCTION public.backend_changes_guard() OWNER TO ${ADMIN_ROLE}`)
    expect(await guardOwner()).toBe(ADMIN_ROLE)
    const r = runner(['deploy'])
    expect(r.status).toBe(3)
    expect(r.output).toMatch(/refusing: ownership preflight failed; nothing was applied and no migration history was written/)
    expect(r.output).toContain(`function public.backend_changes_guard() is owned by ${ADMIN_ROLE}`)
    expect(r.output).not.toContain('backenly_app_role')
    expect(r.output).not.toContain('backenly_pgrst_security_mode')
    expect(r.output).not.toMatch(/Applying migration/)
  }, 180_000)

  it('left no history row behind', async () => {
    expect(await ledger()).toEqual([])
  })
})

describe('C — without the preflight the deploy is refused mid-way and leaves a failed row', () => {
  it('Prisma is refused with 42501 on the replacement', async () => {
    const r = prismaDirect(['migrate', 'deploy'], full.schemaPath, appUrl)
    expect(r.status).not.toBe(0)
    expect(r.output).toMatch(/must be owner of function backend_changes_guard/)
    expect(await ledger()).toEqual([{ finished: false, rolledBack: false }])
  }, 180_000)

  it('the failed row is resolved as rolled back, so the migration is pending again', async () => {
    const r = prismaDirect(['migrate', 'resolve', '--rolled-back', EXTRA], full.schemaPath, appUrl)
    expect(r.status).toBe(0)
    expect(await ledger()).toEqual([{ finished: false, rolledBack: true }])
  }, 180_000)
})

describe('D — with the guard back with the application role, the deploy applies the replacement', () => {
  it('passes the preflight and applies it', async () => {
    await su.query(`ALTER FUNCTION public.backend_changes_guard() OWNER TO ${APP_ROLE}`)
    const r = runner(['deploy'])
    expect(r.output).toMatch(/PREFLIGHT PASSED/)
    expect(r.status).toBe(0)
    expect(await ledger()).toEqual([
      { finished: false, rolledBack: true },
      { finished: true, rolledBack: false },
    ])
    expect(await guardOwner()).toBe(APP_ROLE)
  }, 180_000)
})

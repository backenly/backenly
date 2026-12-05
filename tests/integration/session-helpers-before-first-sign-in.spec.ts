/**
 * A PROJECT'S OWN MIGRATIONS FIND THE SQL HELPERS BEFORE ANYONE SIGNS IN
 * =====================================================================
 * backenly_jwt_claim, backenly_jwt, backenly_auth_time and
 * backenly_session_is_live, which a project's own policies and functions call,
 * were installed only when its first end-user session was made
 * (ensureSessionsTable, lib/auth/end-user-sessions.ts). A developer runs their
 * migrations first, so on a fresh project the first policy naming one failed
 * with 42883 "function backenly_jwt_claim(unknown) does not exist" (production,
 * 2026-12-03). Pinned against a real Postgres:
 *
 *  1. A project has all four from its creation, with no sessions table and no
 *     user yet.
 *  2. The parity gate's fixture migration (scripts/qualify-parity.ts: policies
 *     and SQL functions naming them), run by a role that owns none of them,
 *     succeeds on its first try, and the helpers answer as documented before
 *     any session exists.
 *  3. The grants sync, which issuing a login and allowing schema changes both
 *     run, installs them where they are missing and leaves present ones alone.
 *  4. The hourly pass installs them in every project with a login, says how
 *     many, and keeps going past one it cannot install in.
 *  5. Several installs at the same moment all succeed, and exactly one of
 *     them installs: they wait on one lock per schema. An install another
 *     path started (the claim reader alone) is finished.
 *  6. A creation that fails still drops its new schema: the helpers go in only
 *     once the project exists, because that drop refuses a schema that is not
 *     empty.
 */
import { execFileSync } from 'child_process'
import { randomBytes, randomUUID } from 'crypto'
import { Client } from 'pg'
import { PrismaClient } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { ensureSessionHelpers } from '@/lib/auth/end-user-sessions'
import { jwtClaimFunctionSql } from '@/lib/postgrest/rls-translation'
import { ensureSessionHelpersForLogins, syncDirectAccessGrants } from '@/lib/services/direct-access'

const CONN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || ''
const hex = randomBytes(6).toString('hex')
const developer = `bkn_test_dev_${hex}`
const ORIGINAL_EDITION = process.env.BACKENLY_EDITION
const HELPERS = ['backenly_jwt_claim(text)', 'backenly_jwt()', 'backenly_auth_time()', 'backenly_session_is_live()']

let db: Client
let ownerId = ''
const credentialRoles: string[] = []

const q = async <T = any>(sql: string, params: unknown[] = []): Promise<T[]> => (await db.query(sql, params)).rows as T[]

/** Which of the four helpers a schema has, by signature. */
async function helpersIn(schema: string): Promise<string[]> {
  const present: string[] = []
  for (const signature of HELPERS) {
    const [row] = await q<{ ok: boolean }>(`SELECT to_regprocedure($1) IS NOT NULL AS ok`, [`"${schema}".${signature}`])
    if (row.ok) present.push(signature)
  }
  return present
}

async function dropHelpers(schema: string): Promise<void> {
  for (const signature of HELPERS) await q(`DROP FUNCTION IF EXISTS "${schema}".${signature}`)
  expect(await helpersIn(schema)).toEqual([])
}

async function newProject(label: string): Promise<{ id: string; schema: string }> {
  const created = await createProvisionedProject({ name: `helpers-${label}-${hex}`, userId: ownerId })
  return { id: created.id, schema: created.postgresSchema }
}

/** A login row for a project, as provisioning records one; only its project is read here. */
async function recordLogin(projectId: string): Promise<void> {
  const roleName = `bkn_rw_${randomBytes(6).toString('hex')}`
  credentialRoles.push(roleName)
  await prisma.databaseCredential.create({
    data: { projectId, mode: 'READ_WRITE', roleName, passwordCipher: 'not-a-real-cipher', passwordIv: 'iv', passwordTag: 'tag' },
  })
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  // The sync answers only on a database with the direct-access helpers, as every Cloud database has.
  execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', 'scripts/setup-direct-access.sql', '-d', CONN], { stdio: 'pipe' })
  db = new Client({ connectionString: CONN })
  await db.connect()
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  END $$`)
  await q(`CREATE ROLE ${developer} NOLOGIN`)
  // Project creation is refused on a single-tenant deployment, the default.
  process.env.BACKENLY_EDITION = 'cloud'
  ownerId = (
    await prisma.user.create({
      data: { email: `helpers-${randomUUID()}@example.test`, name: 'session helpers fixture' },
      select: { id: true },
    })
  ).id
}, 120_000)

afterAll(async () => {
  if (ORIGINAL_EDITION === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = ORIGINAL_EDITION
  if (ownerId) {
    const ids = (await prisma.project.findMany({ where: { userId: ownerId }, select: { id: true } })).map((p) => p.id)
    for (const id of ids) await q(`DROP SCHEMA IF EXISTS "workspace_${id}" CASCADE`).catch(() => {})
    await prisma.databaseCredential.deleteMany({ where: { projectId: { in: ids } } }).catch(() => {})
    await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  }
  await q(`DROP OWNED BY ${developer}`).catch(() => {})
  await q(`DROP ROLE IF EXISTS ${developer}`).catch(() => {})
  await db.end()
}, 60_000)

describe('a new project', () => {
  let project: { id: string; schema: string }

  beforeAll(async () => {
    project = await newProject('fresh')
  })

  it('has the four helpers from its creation, before any sign-in', async () => {
    expect(await helpersIn(project.schema)).toEqual(HELPERS)
    const [sessions] = await q<{ present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [`"${project.schema}"._sessions`])
    expect(sessions.present).toBe(false)
  })

  it('runs the parity gate’s fixture migration on the first try, as a role that owns none of the helpers', async () => {
    const s = `"${project.schema}"`
    await q(`GRANT USAGE, CREATE ON SCHEMA ${s} TO ${developer}`)
    const statements = [
      `CREATE TABLE notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner text NOT NULL, body text NOT NULL)`,
      `ALTER TABLE notes ENABLE ROW LEVEL SECURITY`,
      `CREATE POLICY notes_read ON notes FOR SELECT TO authenticated USING (owner = backenly_jwt_claim('sub'))`,
      `CREATE POLICY notes_write ON notes FOR INSERT TO authenticated
         WITH CHECK (owner = backenly_jwt_claim('sub') AND backenly_session_is_live())`,
      `GRANT SELECT, INSERT ON notes TO authenticated`,
      `CREATE FUNCTION whoami() RETURNS json LANGUAGE sql STABLE SECURITY INVOKER AS $$
         SELECT json_build_object('sub', backenly_jwt_claim('sub'), 'session', backenly_jwt()->>'session_id',
                                  'signed_in', backenly_auth_time(), 'live', backenly_session_is_live())
       $$`,
      `REVOKE EXECUTE ON FUNCTION whoami() FROM PUBLIC`,
      `GRANT EXECUTE ON FUNCTION whoami() TO authenticated, ${developer}`,
    ]
    await q('BEGIN')
    try {
      await q(`SET LOCAL ROLE ${developer}`)
      await q(`SET LOCAL search_path TO ${s}`)
      for (const statement of statements) await q(statement)

      // The helpers answer as documented before any session exists: no claims
      // read as none, and a session cannot be live without a sessions table.
      const [anonymous] = await q<{ me: any }>(`SELECT whoami() AS me`)
      expect(anonymous.me).toEqual({ sub: null, session: null, signed_in: null, live: false })
      await q(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: 'user-1', session_id: randomUUID(), auth_time: 1764720000 }),
      ])
      const [signed] = await q<{ me: any }>(`SELECT whoami() AS me`)
      expect(signed.me).toMatchObject({ sub: 'user-1', live: false })
      expect(new Date(signed.me.signed_in).getTime()).toBe(1764720000 * 1000)
      await q('COMMIT')
    } catch (err) {
      await q('ROLLBACK').catch(() => {})
      throw err
    }
    const [policies] = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = $1 AND tablename = 'notes'`,
      [project.schema],
    )
    expect(policies.n).toBe(2)
  })
})

describe('the grants sync', () => {
  it('installs the helpers where they are missing, as issuing a login and allowing schema changes do', async () => {
    const project = await newProject('sync')
    await dropHelpers(project.schema)
    await syncDirectAccessGrants(project.id)
    expect(await helpersIn(project.schema)).toEqual(HELPERS)
  })

  it('leaves helpers that are there alone', async () => {
    const project = await newProject('sync-again')
    const before = await q<{ oid: number }>(
      `SELECT p.oid::int AS oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 ORDER BY 1`,
      [project.schema],
    )
    await syncDirectAccessGrants(project.id)
    const after = await q<{ oid: number }>(
      `SELECT p.oid::int AS oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 ORDER BY 1`,
      [project.schema],
    )
    expect(after).toEqual(before)
  })
})

describe('the hourly pass over projects with a login', () => {
  it('installs the helpers in each such project, says how many, and keeps going past one it cannot install in', async () => {
    const missing = await newProject('pass-missing')
    const present = await newProject('pass-present')
    const gone = await newProject('pass-gone')
    await dropHelpers(missing.schema)
    await q(`DROP SCHEMA "${gone.schema}" CASCADE`)
    for (const p of [missing, present, gone]) await recordLogin(p.id)

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await ensureSessionHelpersForLogins()
      expect(result.installed).toBeGreaterThanOrEqual(1)
      expect(result.failed).toBeGreaterThanOrEqual(1)
      expect(warn.mock.calls.some(([line]) => String(line).includes(gone.id))).toBe(true)
    } finally {
      warn.mockRestore()
    }
    expect(await helpersIn(missing.schema)).toEqual(HELPERS)
    expect(await helpersIn(present.schema)).toEqual(HELPERS)
  })
})

describe('installing', () => {
  it('succeeds for every caller when several install at the same moment, and exactly one installs', async () => {
    const project = await newProject('race')
    // Four processes, as far as the database can tell: a client each, with its
    // own connections, already open, so the installs really overlap.
    const clients = Array.from({ length: 4 }, () => new PrismaClient({ datasources: { db: { url: CONN } } }))
    try {
      await Promise.all(clients.map((c) => c.$queryRawUnsafe('SELECT 1')))
      for (let round = 0; round < 3; round++) {
        await dropHelpers(project.schema)
        const results = await Promise.allSettled(clients.map((c) => ensureSessionHelpers(c, project.schema)))
        expect(results.map((r) => (r.status === 'rejected' ? String(r.reason) : r.status))).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
        // Under the schema's lock the others wait, find them there and install nothing.
        expect(results.filter((r) => r.status === 'fulfilled' && r.value === true)).toHaveLength(1)
        expect(await helpersIn(project.schema)).toEqual(HELPERS)
      }
    } finally {
      await Promise.all(clients.map((c) => c.$disconnect()))
    }
  })

  it('finishes what another path started: the claim reader made elsewhere, the session helpers added', async () => {
    const project = await newProject('partial')
    await dropHelpers(project.schema)
    // As a row-security change installs it, with its policies and without the lock.
    await q(jwtClaimFunctionSql(project.schema))
    expect(await helpersIn(project.schema)).toEqual(['backenly_jwt_claim(text)'])
    expect(await ensureSessionHelpers(prisma, project.schema)).toBe(true)
    expect(await helpersIn(project.schema)).toEqual(HELPERS)
  })
})

describe('a creation that fails', () => {
  it('still drops the schema it made, because the helpers go in only after the project exists', async () => {
    const taken = await createProvisionedProject({ name: `helpers-slug-${hex}`, userId: ownerId, slug: `helpers-slug-${hex}` })
    expect(taken.id).toBeTruthy()
    const schemasNow = async () =>
      (await q<{ n: number }>(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname LIKE 'workspace\\_%'`))[0].n
    const before = await schemasNow()
    await expect(
      createProvisionedProject({ name: `helpers-slug-again-${hex}`, userId: ownerId, slug: `helpers-slug-${hex}` }),
    ).rejects.toThrow()
    expect(await schemasNow()).toBe(before)
  })
})

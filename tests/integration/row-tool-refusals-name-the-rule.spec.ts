/**
 * A ROW TOOL'S REFUSAL NAMES THE RULE, AS PRODUCTION RUNS IT
 * ==========================================================
 * In the Hack Hour rehearsal on production (2026-12-10) db_insert of a
 * duplicate email answered:
 *
 *   { "ok": false, "error": "N/A", "code": "23505", "message": "N/A", … }
 *
 * Through Prisma a duplicate (23505) or a missing value (23502) keeps only
 * PostgreSQL's DETAIL line, and PostgreSQL leaves the DETAIL out when
 * row-level security applies to the role: every workspace table is FORCE ROW
 * LEVEL SECURITY and the application role is NOBYPASSRLS. A foreign key keeps
 * its message, which names the constraint but not the column. The local test
 * role is a superuser, which row-level security exempts, so the rows are
 * written here as production writes them: a NOSUPERUSER role that owns the
 * tables through membership, under FORCE ROW LEVEL SECURITY with the
 * service-role escape Backenly's policies carry. Each answer is the one the
 * MCP route sends (dbErrorBody).
 */
import { describe, test, expect, beforeAll, afterAll } from '@jest/globals'
import { randomBytes, randomUUID } from 'crypto'
import { Pool } from 'pg'
import { prisma } from '@/lib/db/prisma'
import { dbDelete, dbInsert, dbUpdate } from '@/lib/mcp/runtime-db'
import { dbErrorBody } from '@/lib/db/query-errors'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import { jwtClaimFunctionSql, serviceRoleClause } from '@/lib/postgrest/rls-translation'
import { disconnectRegionalClients } from '@/lib/data-plane/regional'
import { closeAllWorkspacePools } from '@/lib/services/workspace-pool'

const SUPER_URL = process.env.DATABASE_URL!
const tag = randomBytes(4).toString('hex')
const OWNER = `refusal_owner_${tag}`
const APP = `refusal_app_${tag}`
const PASSWORD = `pw_${randomBytes(8).toString('hex')}`
const PARENT = randomUUID()

let pool: Pool
let userId = ''
let projectId = ''
let schema = ''

async function readAs(url: string): Promise<void> {
  await closeAllWorkspacePools()
  await disconnectRegionalClients()
  process.env.DATABASE_URL = url
}

function appUrl(): string {
  const u = new URL(SUPER_URL)
  u.username = APP
  u.password = PASSWORD
  return u.toString()
}

/** What the MCP route answers for a row tool's failure, written as the application role. */
async function refusal(run: () => Promise<unknown>, fallback: string): Promise<Record<string, unknown>> {
  await readAs(appUrl())
  try {
    await run()
  } catch (err) {
    return dbErrorBody(err, fallback) as unknown as Record<string, unknown>
  } finally {
    await readAs(SUPER_URL)
  }
  throw new Error('the write was not refused')
}

beforeAll(async () => {
  pool = new Pool({ connectionString: SUPER_URL, max: 2 })
  userId = (await prisma.user.create({ data: { email: `row-refusals-${tag}@example.test`, name: 'row-refusals' }, select: { id: true } })).id
  projectId = (await prisma.project.create({ data: { name: `row-refusals-${tag}`, userId }, select: { id: true } })).id
  schema = `workspace_${projectId}`
  const parents = `"${schema}"."parents"`
  const customers = `"${schema}"."customers"`

  await pool.query(`CREATE ROLE ${OWNER} NOLOGIN`)
  await pool.query(`CREATE ROLE ${APP} LOGIN NOSUPERUSER NOBYPASSRLS INHERIT PASSWORD '${PASSWORD}'`)
  await pool.query(`GRANT ${OWNER} TO ${APP}`)
  await pool.query(`CREATE SCHEMA "${schema}" AUTHORIZATION ${OWNER}`)
  await pool.query(jwtClaimFunctionSql(schema))
  await pool.query(`ALTER FUNCTION "${schema}"."backenly_jwt_claim"(text) OWNER TO ${OWNER}`)
  await pool.query(`CREATE TABLE ${parents} (id uuid PRIMARY KEY, name text)`)
  await pool.query(`CREATE TABLE ${customers} (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL CONSTRAINT customers_email_key UNIQUE,
    phone text CONSTRAINT customers_phone_key UNIQUE,
    full_name text NOT NULL,
    parent_id uuid CONSTRAINT customers_parent_id_fkey REFERENCES ${parents} (id),
    status text NOT NULL DEFAULT 'active' CONSTRAINT customers_status_check CHECK (status IN ('active', 'paused')),
    "createdAt" timestamptz NOT NULL DEFAULT now()
  )`)
  await pool.query(`INSERT INTO ${parents} (id, name) VALUES ($1, 'Head office')`, [PARENT])
  await pool.query(
    `INSERT INTO ${customers} (email, phone, full_name, parent_id) VALUES
       ('taken@example.test', '+1-555-0100', 'Ada', $1),
       ('other@example.test', '+1-555-0101', 'Bo', $1)`,
    [PARENT],
  )
  for (const t of [parents, customers]) {
    await pool.query(`ALTER TABLE ${t} OWNER TO ${OWNER}`)
    await pool.query(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`)
    await pool.query(`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY`)
    await pool.query(`CREATE POLICY backenly_service ON ${t} USING (${serviceRoleClause(schema)}) WITH CHECK (${serviceRoleClause(schema)})`)
  }
  // Backenly's own record of each table, as every project's table has.
  for (const name of ['parents', 'customers']) await prisma.table.create({ data: { projectId, name, schema } })
}, 60_000)

afterAll(async () => {
  await readAs(SUPER_URL)
  await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  for (const role of [APP, OWNER]) await pool?.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {})
  await pool?.end().catch(() => {})
})

describe('a row write refused under row-level security, as the application role', () => {
  test('reaches Backenly with no words from PostgreSQL, as in production', async () => {
    await readAs(appUrl())
    let raw = ''
    try {
      await executeWithUserContext(projectId, '', true,
        `INSERT INTO "${schema}"."customers" (email, full_name) VALUES ('taken@example.test', 'Cy')`)
    } catch (err) {
      raw = err instanceof Error ? err.message : String(err)
    } finally {
      await readAs(SUPER_URL)
    }
    expect(raw).toContain('Code: `23505`. Message: `N/A`')
  }, 60_000)

  test('a duplicate email names its unique rule, the column and the value, in db_insert\'s error shape', async () => {
    const body = await refusal(() => dbInsert(projectId, { table: 'customers', row: { email: 'taken@example.test', full_name: 'Cy' } }), 'DB_INSERT_FAILED')
    expect(body).toMatchObject({
      ok: false,
      code: '23505',
      column: 'email',
      received: '"taken@example.test"',
      details: 'constraint customers_email_key',
      message: 'Column "email" must be unique; the value "taken@example.test" already exists.',
      error: 'Column "email" must be unique; the value "taken@example.test" already exists.',
      hint: 'Use a different value, or update the existing row instead of inserting a new one.',
    })
    expect(JSON.stringify(body)).not.toContain('N/A')
  }, 60_000)

  test('a duplicate phone with a free email names the phone\'s rule', async () => {
    const body = await refusal(
      () => dbInsert(projectId, { table: 'customers', row: { email: 'new@example.test', phone: '+1-555-0101', full_name: 'Cy' } }),
      'DB_INSERT_FAILED',
    )
    expect(body).toMatchObject({ code: '23505', column: 'phone', details: 'constraint customers_phone_key' })
  }, 60_000)

  test('db_update to a value another row has names it too', async () => {
    const body = await refusal(
      () => dbUpdate(projectId, { table: 'customers', filter: { email: 'other@example.test' }, patch: { email: 'taken@example.test' } }),
      'DB_UPDATE_FAILED',
    )
    expect(body).toMatchObject({
      code: '23505',
      column: 'email',
      message: 'Column "email" must be unique; the value "taken@example.test" already exists.',
    })
  }, 60_000)

  test('a required value left out names the column', async () => {
    const body = await refusal(() => dbInsert(projectId, { table: 'customers', row: { email: 'nameless@example.test' } }), 'DB_INSERT_FAILED')
    expect(body).toMatchObject({
      code: '23502',
      column: 'full_name',
      message: 'Column "full_name" is NOT NULL and expected a value, received null.',
    })
  }, 60_000)

  test('a reference to a row that does not exist names the column and the table it refers to', async () => {
    const missing = randomUUID()
    const body = await refusal(
      () => dbInsert(projectId, { table: 'customers', row: { email: 'orphan@example.test', full_name: 'Cy', parent_id: missing } }),
      'DB_INSERT_FAILED',
    )
    expect(body).toMatchObject({
      code: '23503',
      column: 'parent_id',
      details: 'constraint customers_parent_id_fkey',
      message: `Column "parent_id" expected an existing "parents".id, received "${missing}" which does not exist.`,
      hint: 'Insert the "parents" row first, then use its id here.',
    })
  }, 60_000)

  test('deleting a row others still refer to says which table refers to it', async () => {
    const body = await refusal(() => dbDelete(projectId, { table: 'parents', filter: { id: PARENT } }), 'DB_DELETE_FAILED')
    expect(body).toMatchObject({
      code: '23503',
      details: 'constraint customers_parent_id_fkey',
      message: 'Rows in "customers" still refer to this row.',
    })
  }, 60_000)

  test('a value its check does not allow names the check, as it did', async () => {
    const body = await refusal(
      () => dbInsert(projectId, { table: 'customers', row: { email: 'gone@example.test', full_name: 'Cy', status: 'gone' } }),
      'DB_INSERT_FAILED',
    )
    expect(body).toMatchObject({ code: '23514', details: 'constraint customers_status_check' })
    expect(body.message).toContain('violates check constraint "customers_status_check"')
  }, 60_000)
})

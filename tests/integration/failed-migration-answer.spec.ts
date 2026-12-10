/**
 * A UNIQUE INDEX THAT MEETS DUPLICATE ROWS, AS PRODUCTION RUNS IT
 * ===============================================================
 * In the Hack Hour rehearsal on production (2026-12-10) a migration's
 * CREATE UNIQUE INDEX met duplicate phone numbers, and the agent was told:
 *
 *   "Failed to create index: \nInvalid `prisma.$executeRawUnsafe()`
 *    invocation:\n\n\nRaw query failed. Code: `23505`. Message: `Duplicate
 *    keys exist.`"
 *
 * create_index has its own answer for exactly this (DUPLICATE_ROWS, with the
 * query that finds the duplicates), but it tested `error.code === '23505'`,
 * and through Prisma the code is P2010. Nor did the message match: every
 * workspace table is FORCE ROW LEVEL SECURITY and the application role is
 * NOBYPASSRLS, so PostgreSQL leaves the key out ("Duplicate keys exist.") and
 * Prisma keeps only that line. The local test role is a superuser, which
 * row-level security exempts, so the index is built here as production builds
 * it: a NOSUPERUSER role that owns the table through membership, under FORCE
 * ROW LEVEL SECURITY with the service-role escape Backenly's policies carry.
 */
import { describe, test, expect, beforeAll, afterAll } from '@jest/globals'
import { randomBytes } from 'crypto'
import { Pool } from 'pg'
import { prisma } from '@/lib/db/prisma'
import { executeAction } from '@/lib/ai/minimal-executor'
import { getWorkspaceDatabaseNames } from '@/lib/services/databaseProvisioning'
import { jwtClaimFunctionSql, serviceRoleClause } from '@/lib/postgrest/rls-translation'
import { disconnectRegionalClients } from '@/lib/data-plane/regional'
import { closeAllWorkspacePools } from '@/lib/services/workspace-pool'

const SUPER_URL = process.env.DATABASE_URL!
const tag = randomBytes(4).toString('hex')
const OWNER = `dup_owner_${tag}`
const APP = `dup_app_${tag}`
const PASSWORD = `pw_${randomBytes(8).toString('hex')}`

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

beforeAll(async () => {
  pool = new Pool({ connectionString: SUPER_URL, max: 2 })
  userId = (await prisma.user.create({ data: { email: `dup-index-${tag}@example.test`, name: 'dup-index' }, select: { id: true } })).id
  projectId = (await prisma.project.create({ data: { name: `dup-index-${tag}`, userId }, select: { id: true } })).id
  schema = getWorkspaceDatabaseNames(projectId).postgresSchema
  const t = `"${schema}"."customers"`

  await pool.query(`CREATE ROLE ${OWNER} NOLOGIN`)
  await pool.query(`CREATE ROLE ${APP} LOGIN NOSUPERUSER NOBYPASSRLS INHERIT PASSWORD '${PASSWORD}'`)
  await pool.query(`GRANT ${OWNER} TO ${APP}`)
  await pool.query(`CREATE SCHEMA "${schema}" AUTHORIZATION ${OWNER}`)
  await pool.query(jwtClaimFunctionSql(schema))
  await pool.query(`ALTER FUNCTION "${schema}"."backenly_jwt_claim"(text) OWNER TO ${OWNER}`)
  await pool.query(`CREATE TABLE ${t} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, phone text)`)
  // Phones repeat, as the Hack Hour seed's do.
  await pool.query(`INSERT INTO ${t} (email, phone) VALUES ('a@example.test', '+1-555-0101'), ('b@example.test', '+1-555-0101'), ('c@example.test', '+1-555-0102')`)
  await pool.query(`ALTER TABLE ${t} OWNER TO ${OWNER}`)
  await pool.query(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`)
  await pool.query(`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY`)
  await pool.query(`CREATE POLICY backenly_service ON ${t} USING (${serviceRoleClause(schema)}) WITH CHECK (${serviceRoleClause(schema)})`)
  // Backenly's own record of the table, as every project's table has.
  await prisma.table.create({ data: { projectId, name: 'customers', schema } })
}, 60_000)

afterAll(async () => {
  await readAs(SUPER_URL)
  await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  for (const role of [APP, OWNER]) await pool?.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {})
  await pool?.end().catch(() => {})
})

describe('a unique index over rows that already repeat, built as the application role', () => {
  test('says the rows repeat and how to find them, in PostgreSQL\'s words, never in Prisma\'s wrapper', async () => {
    await readAs(appUrl())
    let result: Awaited<ReturnType<typeof executeAction>>
    try {
      result = await executeAction(
        { action: 'CREATE_INDEX', params: { tableName: 'customers', columns: ['phone'], unique: true, indexName: 'customers_phone_key' } } as any,
        projectId, undefined, 0, undefined, false,
      )
    } finally {
      await readAs(SUPER_URL)
    }
    expect(result.success).toBe(false)
    expect(result.code).toBe('DUPLICATE_ROWS')
    expect(result.message).toContain('already contains duplicate rows')
    expect(result.message).toContain('SELECT phone, count(*) FROM customers GROUP BY phone HAVING count(*) > 1')
    // PostgreSQL's own line under row-level security, which is all Prisma keeps.
    expect(result.message).toContain('PostgreSQL: Duplicate keys exist.')
    expect(`${result.message} ${result.error}`).not.toMatch(/prisma|invocation|Raw query failed/i)

    const left = await pool.query(`SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'customers_phone_key'`, [schema])
    expect(left.rowCount).toBe(0)
  }, 60_000)
})

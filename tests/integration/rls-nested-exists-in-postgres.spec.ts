/**
 * A NESTED EXISTS RULE MEANS IN POSTGRESQL WHAT IT SAYS
 * =====================================================
 * A custom rule may nest one EXISTS inside another (lib/db/sql-expression.ts;
 * the grammar is pinned in tests/unit/rls-nested-exists.spec.ts). The validator
 * rewrites the rule, qualifying each table from the project's own schema, and
 * what it emits is what lands in CREATE POLICY. So this takes the emitted text,
 * installs it as a real policy, and asks PostgreSQL who sees which rows:
 *
 *   "an order item is visible to the order's owner or an admin"
 *       (production QA, 2026-11-27: refused; the rule the report names)
 *   "an order item is visible to a member of the team its order belongs to"
 *       (the nested clause reads the row of the clause around it)
 *
 * A real schema, a real policy, a role that row-level security binds.
 */

import crypto from 'crypto'
import { Client } from 'pg'
import { validateBooleanExpression, type ExistsContext } from '@/lib/db/sql-expression'

const suffix = crypto.randomBytes(4).toString('hex')
const schema = `rls_nested_${suffix}`
const reader = `rls_nested_reader_${suffix}`
const SUB = "backenly_jwt_claim('sub')"

const OWNER = crypto.randomUUID()
const TEAMMATE = crypto.randomUUID()
const ADMIN = crypto.randomUUID()
const STRANGER = crypto.randomUUID()
const TEAM = crypto.randomUUID()

let admin: Client

const ctx = (): ExistsContext => ({
  schemaName: schema,
  selfTable: 'order_items',
  tables: new Map([
    ['order_items', new Set(['id', 'order_id', 'label'])],
    ['orders', new Set(['id', 'user_id', 'team_id'])],
    ['admins', new Set(['user_id'])],
    ['team_members', new Set(['team_id', 'user_id'])],
  ]),
})

function emitted(rule: string): string {
  const checked = validateBooleanExpression(rule, { requireColumn: false, exists: ctx() })
  if (checked.kind !== 'ok') throw new Error(`refused: ${checked.reason}`)
  return checked.expression
}

/** The item labels this end user sees, with the rule in force. */
async function visibleTo(userId: string | null): Promise<string[]> {
  await admin.query('BEGIN')
  try {
    await admin.query(`SET LOCAL ROLE "${reader}"`)
    await admin.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(userId ? { sub: userId } : {})])
    const { rows } = await admin.query(`SELECT label FROM "${schema}"."order_items" ORDER BY label`)
    return rows.map((r) => r.label as string)
  } finally {
    await admin.query('ROLLBACK')
  }
}

async function install(rule: string): Promise<string> {
  const using = emitted(rule)
  await admin.query(`DROP POLICY IF EXISTS items_rule ON "${schema}"."order_items"`)
  await admin.query(`CREATE POLICY items_rule ON "${schema}"."order_items" FOR SELECT TO "${reader}" USING (${using})`)
  return using
}

beforeAll(async () => {
  admin = new Client({ connectionString: process.env.DATABASE_URL })
  await admin.connect()
  await admin.query(`CREATE SCHEMA "${schema}"`)
  // A rule is installed with the project's schema on the path, as Backenly installs it,
  // so the claim reader it names resolves there.
  await admin.query(`SET search_path TO "${schema}", public`)
  // The claim reader a rule names the caller with, as every project's schema has it.
  await admin.query(
    `CREATE FUNCTION "${schema}".backenly_jwt_claim(claim text) RETURNS text LANGUAGE sql STABLE AS
     $$ SELECT nullif(current_setting('request.jwt.claims', true), '')::json ->> claim $$`,
  )
  await admin.query(`CREATE TABLE "${schema}"."orders" (id uuid PRIMARY KEY, user_id uuid NOT NULL, team_id uuid)`)
  await admin.query(`CREATE TABLE "${schema}"."order_items" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL, label text NOT NULL)`)
  await admin.query(`CREATE TABLE "${schema}"."admins" (user_id uuid PRIMARY KEY)`)
  await admin.query(`CREATE TABLE "${schema}"."team_members" (team_id uuid NOT NULL, user_id uuid NOT NULL)`)

  const mine = crypto.randomUUID()
  const theirs = crypto.randomUUID()
  await admin.query(`INSERT INTO "${schema}"."orders" (id, user_id, team_id) VALUES ($1, $2, $3), ($4, $5, NULL)`, [mine, OWNER, TEAM, theirs, STRANGER])
  await admin.query(`INSERT INTO "${schema}"."order_items" (order_id, label) VALUES ($1, 'owner-1'), ($1, 'owner-2'), ($2, 'stranger-1')`, [mine, theirs])
  await admin.query(`INSERT INTO "${schema}"."admins" (user_id) VALUES ($1)`, [ADMIN])
  await admin.query(`INSERT INTO "${schema}"."team_members" (team_id, user_id) VALUES ($1, $2)`, [TEAM, TEAMMATE])

  // A role the rule binds: not the tables' owner, and no superuser.
  await admin.query(`CREATE ROLE "${reader}" NOLOGIN`)
  await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${reader}"`)
  await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${schema}" TO "${reader}"`)
  await admin.query(`GRANT EXECUTE ON FUNCTION "${schema}".backenly_jwt_claim(text) TO "${reader}"`)
  await admin.query(`ALTER ROLE "${reader}" SET search_path = "${schema}"`)
  await admin.query(`ALTER TABLE "${schema}"."order_items" ENABLE ROW LEVEL SECURITY`)
}, 120_000)

afterAll(async () => {
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await admin.query(`DROP ROLE IF EXISTS "${reader}"`).catch(() => {})
  await admin.end().catch(() => {})
}, 120_000)

it('with no rule, the role sees no item: the rule is what lets anyone in', async () => {
  expect(await visibleTo(OWNER)).toEqual([])
})

it('the order’s owner or an admin: PostgreSQL takes the rule, and shows each of them what it says', async () => {
  const using = await install(
    `EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND (o.user_id::text = ${SUB} OR ` +
      `EXISTS (SELECT 1 FROM admins a WHERE a.user_id::text = ${SUB})))`,
  )
  expect(using).toContain(`"${schema}"."orders" "o"`)
  expect(using).toContain(`"${schema}"."admins" "a"`)

  expect(await visibleTo(OWNER)).toEqual(['owner-1', 'owner-2'])
  expect(await visibleTo(STRANGER)).toEqual(['stranger-1'])
  // An admin sees every order's items; nobody else gains anything from the nested clause.
  expect(await visibleTo(ADMIN)).toEqual(['owner-1', 'owner-2', 'stranger-1'])
  expect(await visibleTo(TEAMMATE)).toEqual([])
  expect(await visibleTo(null)).toEqual([])
}, 60_000)

it('a member of the order’s team: the nested clause reads the order the outer clause found', async () => {
  await install(
    `EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND ` +
      `EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = o.team_id AND m.user_id::text = ${SUB}))`,
  )
  expect(await visibleTo(TEAMMATE)).toEqual(['owner-1', 'owner-2'])
  // Owning the order is not what this rule asks for, and the other order has no team.
  expect(await visibleTo(OWNER)).toEqual([])
  expect(await visibleTo(STRANGER)).toEqual([])
  expect(await visibleTo(ADMIN)).toEqual([])
}, 60_000)

it('the policy PostgreSQL stored is the one that was emitted', async () => {
  const { rows } = await admin.query(`SELECT qual FROM pg_policies WHERE schemaname = $1 AND tablename = 'order_items' AND policyname = 'items_rule'`, [schema])
  expect(rows).toHaveLength(1)
  expect(rows[0].qual).toMatch(/EXISTS/)
  expect(rows[0].qual).toMatch(/team_members/)
})

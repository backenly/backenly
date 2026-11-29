/**
 * A SECURITY RULE CAN NEST ONE EXISTS INSIDE ANOTHER
 * ==================================================
 * Production QA (2026-11-21, again 2026-11-27): "an order item is visible to
 * the order's owner or an admin" was refused with "the WHERE clause of an
 * EXISTS is not valid: it contains the statement keyword "SELECT"", and the
 * hint told the caller to use set_rls with EXISTS, which is what it had just
 * done.
 *
 * A custom rule's one subquery form, EXISTS (SELECT 1 FROM parent p WHERE …),
 * may now hold another of the same form in its WHERE, three deep
 * (lib/db/sql-expression.ts). Each level is the same closed production: one
 * table of the project, a projection of 1, a WHERE in the ordinary grammar, and
 * every qualified name resolved against the tables in scope. That the emitted
 * rule means what it says in PostgreSQL is pinned in
 * tests/integration/rls-nested-exists-in-postgres.spec.ts.
 */

import { MAX_EXISTS_DEPTH, validateBooleanExpression, type ExistsContext } from '@/lib/db/sql-expression'

const ctx: ExistsContext = {
  schemaName: 'workspace_p1',
  selfTable: 'order_items',
  tables: new Map([
    ['order_items', new Set(['id', 'order_id', 'quantity'])],
    ['orders', new Set(['id', 'user_id', 'team_id'])],
    ['admins', new Set(['user_id'])],
    ['team_members', new Set(['team_id', 'user_id', 'org_id'])],
    ['org_owners', new Set(['org_id', 'user_id'])],
    ['regions', new Set(['id', 'org_id'])],
  ]),
}

const SUB = "backenly_jwt_claim('sub')"
const check = (expr: string) => validateBooleanExpression(expr, { requireColumn: false, exists: ctx })
const accepted = (expr: string): string => {
  const r = check(expr)
  if (r.kind !== 'ok') throw new Error(`refused: ${r.reason}`)
  return r.expression
}
const refused = (expr: string) => {
  const r = check(expr)
  if (r.kind !== 'rejected') throw new Error('accepted')
  return r
}

// The rule from the report, as the agent wrote it.
const OWNER_OR_ADMIN =
  `EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND (o.user_id::text = ${SUB} OR ` +
  `EXISTS (SELECT 1 FROM admins a WHERE a.user_id::text = ${SUB})))`

describe('an EXISTS inside an EXISTS', () => {
  it('is accepted, and both tables are qualified from the project’s own schema', () => {
    expect(accepted(OWNER_OR_ADMIN)).toBe(
      `EXISTS (SELECT 1 FROM "workspace_p1"."orders" "o" WHERE o.id = order_items.order_id AND (o.user_id::text = ${SUB} OR ` +
        `EXISTS (SELECT 1 FROM "workspace_p1"."admins" "a" WHERE a.user_id::text = ${SUB})))`,
    )
  })

  it('may read the row of the EXISTS around it: a rule two tables away', () => {
    // A member of the team the item's order belongs to.
    const emitted = accepted(
      `EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND ` +
        `EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = o.team_id AND m.user_id::text = ${SUB}))`,
    )
    expect(emitted).toContain('"workspace_p1"."orders" "o"')
    expect(emitted).toContain('"workspace_p1"."team_members" "m" WHERE m.team_id = o.team_id')
  })

  it('may read the table being secured from any depth', () => {
    accepted(
      'EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND ' +
        'EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = o.team_id AND order_items.quantity > 0))',
    )
  })

  it(`goes ${MAX_EXISTS_DEPTH} deep, and no deeper`, () => {
    const three =
      'EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND ' +
      'EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = o.team_id AND ' +
      `EXISTS (SELECT 1 FROM org_owners w WHERE w.org_id = m.org_id AND w.user_id::text = ${SUB})))`
    expect(accepted(three)).toContain('"workspace_p1"."org_owners" "w" WHERE w.org_id = m.org_id')

    const four = three.replace(
      `w.user_id::text = ${SUB}`,
      'EXISTS (SELECT 1 FROM regions r WHERE r.org_id = w.org_id)',
    )
    const r = refused(four)
    expect(r.reason).toBe('EXISTS clauses are nested more than 3 deep.')
    expect(r.hint).toContain('side by side')
  })

  it('sits beside others at the same level', () => {
    accepted(
      `EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND (` +
        `EXISTS (SELECT 1 FROM admins a WHERE a.user_id::text = ${SUB}) OR ` +
        `EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = o.team_id AND m.user_id::text = ${SUB})))`,
    )
  })
})

describe('each level is held to the same closed form', () => {
  it('a nested clause reads only a table of the project', () => {
    expect(refused('EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM pg_authid p WHERE p.rolname = o.user_id))').reason)
      .toContain('reads "pg_authid", which is not a table in this project')
  })

  it('a nested clause names only the tables in scope', () => {
    const r = refused('EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM admins a WHERE a.user_id = other.user_id))')
    expect(r.reason).toContain('references "other.user_id"')
    expect(r.reason).toContain('a table of the EXISTS around it ("o")')
  })

  it('the outer clause cannot reach into a nested one', () => {
    // `a` is the nested clause's table; outside it the name means nothing.
    const r = refused('EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND a.user_id = o.user_id AND EXISTS (SELECT 1 FROM admins a WHERE a.user_id = o.user_id))')
    expect(r.reason).toContain('references "a.user_id"')
  })

  it('a column must exist on the table it is read from, at every level', () => {
    expect(refused('EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM admins a WHERE a.user_id = o.owner_id))').reason)
      .toBe('an EXISTS clause references "o.owner_id", which does not exist on "orders".')
    expect(refused('EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM admins a WHERE a.role = o.user_id))').reason)
      .toBe('an EXISTS clause references "a.role", which does not exist on "admins".')
  })

  it('two clauses, one inside the other, cannot call their tables the same', () => {
    const r = refused('EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM admins o WHERE o.user_id = o.user_id))')
    expect(r.reason).toBe('a nested EXISTS clause calls its table "o", the name the EXISTS around it already uses.')
  })

  it.each([
    ['a projection that is not 1', 'EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT user_id FROM admins a WHERE a.user_id = o.user_id))'],
    ['LIMIT', 'EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM admins a WHERE a.user_id = o.user_id LIMIT 1))'],
    ['a JOIN', 'EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM admins a JOIN team_members m ON m.user_id = a.user_id WHERE a.user_id = o.user_id))'],
    ['no WHERE', 'EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM admins a))'],
    ['a function off the list', 'EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM admins a WHERE pg_sleep(5) IS NULL))'],
    ['a second statement', 'EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM admins a WHERE a.user_id = o.user_id; DROP TABLE orders))'],
  ])('a nested clause with %s is refused', (_what, expr) => {
    refused(expr)
  })
})

describe('what is still not a rule, and what the caller is told', () => {
  it('a subquery that is not EXISTS, inside an EXISTS, is refused without being told to use what it used', () => {
    const r = refused('EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND o.user_id IN (SELECT user_id FROM admins))')
    expect(r.reason).toBe('the WHERE clause of an EXISTS is not valid: it contains the statement keyword "SELECT".')
    // It said: "use set_rls, whose predicates accept EXISTS", to a caller already in set_rls with an EXISTS.
    expect(r.hint).not.toContain('use set_rls')
    expect(r.hint).toContain('The only subquery form accepted here is EXISTS (SELECT 1 FROM parent p WHERE')
    expect(r.hint).toContain('may itself hold another EXISTS')
  })

  it('a nested clause is still refused where the caller did not opt in to EXISTS at all', () => {
    expect(validateBooleanExpression(OWNER_OR_ADMIN, { requireColumn: false }).kind).toBe('rejected')
  })
})

describe('a rule with no nesting', () => {
  it('is emitted exactly as before', () => {
    expect(accepted(`EXISTS (SELECT 1 FROM orders parent WHERE parent.id = order_items.order_id AND parent.user_id::text = ${SUB}) AND quantity > 0`)).toBe(
      `EXISTS (SELECT 1 FROM "workspace_p1"."orders" "parent" WHERE parent.id = order_items.order_id AND parent.user_id::text = ${SUB}) AND quantity > 0`,
    )
    expect(accepted('EXISTS (SELECT 1 FROM orders WHERE orders.id = order_items.order_id)')).toBe(
      'EXISTS (SELECT 1 FROM "workspace_p1"."orders" WHERE orders.id = order_items.order_id)',
    )
  })
})

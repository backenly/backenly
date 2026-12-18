/**
 * Which read policies let a branch's data copy see every row: the policy text
 * as PostgreSQL's pg_get_expr writes it (lib/branches/copy-visibility.ts). The
 * strings below are the forms PostgreSQL 16 printed for Backenly's own
 * templates (lib/services/workspace-rls.ts, lib/postgrest/rls-translation.ts).
 */

import { admitsServiceRole, topLevelOrBranches } from '@/lib/branches/copy-visibility'

const S = 'workspace_cm1x2y3z'
const claim = (schema = S) => `${schema}.backenly_jwt_claim('role'::text) = 'service_role'::text`

describe('topLevelOrBranches', () => {
  it('splits only at the top level, past the parentheses pg_get_expr wraps around it', () => {
    expect(topLevelOrBranches(`((${claim()}) OR ((user_id)::text = ${S}.backenly_jwt_claim('sub'::text)))`)).toEqual([
      claim(),
      `(user_id)::text = ${S}.backenly_jwt_claim('sub'::text)`,
    ])
  })

  it('leaves an OR inside a subquery, a string or a quoted name alone', () => {
    expect(topLevelOrBranches(`(EXISTS ( SELECT 1 FROM t WHERE (a OR b)))`)).toEqual(['EXISTS ( SELECT 1 FROM t WHERE (a OR b))'])
    expect(topLevelOrBranches(`(note = 'x OR y'::text)`)).toEqual([`note = 'x OR y'::text`])
    expect(topLevelOrBranches(`("a OR b" = 'it''s'::text)`)).toEqual([`"a OR b" = 'it''s'::text`])
  })

  it('does not take (a) OR (b) for one parenthesised expression', () => {
    expect(topLevelOrBranches('(a) OR (b)')).toEqual(['a', 'b'])
  })
})

describe('admitsServiceRole', () => {
  it('admits Backenly\'s service-role test, alone or as one branch of an OR', () => {
    expect(admitsServiceRole(`(${claim()})`, S)).toBe(true)
    expect(admitsServiceRole(`((${claim()}) OR ((user_id)::text = ${S}.backenly_jwt_claim('sub'::text)))`, S)).toBe(true)
    expect(admitsServiceRole(
      `((${claim()}) OR (EXISTS ( SELECT 1\n   FROM ${S}.orders parent\n  WHERE ((parent.id)::text = (order_items.order_id)::text))))`,
      S,
    )).toBe(true)
  })

  it('admits `true`, the legacy setting and a schema whose name needs quotes', () => {
    expect(admitsServiceRole('true', S)).toBe(true)
    expect(admitsServiceRole(`((current_setting('app.is_service_role'::text, true) = 'true'::text) OR (user_id IS NULL))`, S)).toBe(true)
    expect(admitsServiceRole(`("workspace_a-b".backenly_jwt_claim('role'::text) = 'service_role'::text)`, 'workspace_a-b')).toBe(true)
  })

  it('does not admit a policy without it, or with it inside an AND', () => {
    expect(admitsServiceRole(null, S)).toBe(false)
    expect(admitsServiceRole(`((owner_id)::text = ${S}.backenly_jwt_claim('sub'::text))`, S)).toBe(false)
    expect(admitsServiceRole(`((${claim()}) AND (region = 'eu'::text))`, S)).toBe(false)
    expect(admitsServiceRole(`(region = 'eu'::text)`, S)).toBe(false)
  })

  it('does not admit a claim reader of another schema or of none, or the test inside a string', () => {
    expect(admitsServiceRole(`(${claim('someone_else')})`, S)).toBe(false)
    // With the search path pinned to pg_catalog every other schema's function is named with it.
    expect(admitsServiceRole(`(backenly_jwt_claim('role'::text) = 'service_role'::text)`, S)).toBe(false)
    expect(admitsServiceRole(`(note = '${claim().replace(/'/g, "''")}'::text)`, S)).toBe(false)
  })
})

/**
 * A RULE FOR A TABLE STILL ON A BRANCH SAYS SO
 * ============================================
 * Production QA (2026-11-30): in both fresh builds the agent set its rules
 * before the merge, and set_rls answered
 *
 *   an EXISTS clause reads "admins", which is not a table in this project.
 *   Tables available: .
 *
 * The table was on the branch waiting to merge, and production had no tables
 * yet. A rule without a branchId is set on production's tables, so the refusal
 * now names the branch and says what to do: send set_rls again with that
 * branch's id, which stages it there for the merge (field report P3), or merge
 * first where no one branch can carry it. The catalog side is pinned against a
 * real branch in tests/integration/branch-migrations.spec.ts; this pins the
 * parts that need no database.
 */

import { mergeFirstRefusal, rulePredicates, tablesReadByExists } from '@/lib/branches/unmerged-tables'
import { validateBooleanExpression, type ExistsContext } from '@/lib/db/sql-expression'

const SUB = "backenly_jwt_claim('sub')"

describe('the tables a rule reads through EXISTS', () => {
  it('are read from every command, string or using/check', () => {
    const args = {
      tableName: 'reviews',
      select: 'true',
      insert: { check: `EXISTS (SELECT 1 FROM admins a WHERE a.user_id::text = ${SUB})` },
      update: {
        using: `EXISTS (SELECT 1 FROM "Teams" t WHERE t.id = reviews.team_id AND EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = t.id))`,
      },
      delete: `exists ( select 1 from admins a2 where a2.user_id::text = ${SUB})`,
    }
    expect(tablesReadByExists(rulePredicates(args))).toEqual(['admins', 'Teams', 'team_members'])
  })

  it("are read from add_rls's commands, using and withCheck as well", () => {
    const args = {
      tableName: 'reviews',
      policy: 'custom',
      commands: { select: `EXISTS (SELECT 1 FROM admins a WHERE a.user_id::text = ${SUB})` },
      using: 'EXISTS (SELECT 1 FROM shops s WHERE s.id = reviews.shop_id)',
      withCheck: 'EXISTS (SELECT 1 FROM shops s WHERE s.id = reviews.shop_id)',
    }
    expect(tablesReadByExists(rulePredicates(args))).toEqual(['admins', 'shops'])
  })

  it('never reads a table out of a quoted value', () => {
    expect(tablesReadByExists(["note = 'EXISTS (SELECT 1 FROM admins'"])).toEqual([])
  })

  it('finds none in a rule without EXISTS', () => {
    expect(tablesReadByExists(rulePredicates({ select: `user_id::text = ${SUB}`, insert: { check: 'true' } }))).toEqual([])
  })
})

describe('the refusal', () => {
  it('names the branch and its id, and the same set_rls with that branchId, which stages the rule there', () => {
    const text = mergeFirstRefusal('set_rls', 'reviews', new Map([
      ['reviews', { branchId: 'b-1', branchName: 'add-reviews' }],
      ['admins', { branchId: 'b-1', branchName: 'add-reviews' }],
    ]))
    expect(text).toBe(
      'No policy was applied to "reviews". "reviews" and "admins" are only on branch "add-reviews" (branchId b-1), ' +
        'not on production yet, and a rule without a branchId is set on production\'s tables. Send this set_rls call ' +
        'again with "branchId": "b-1": the rule is staged on that branch, where its preview endpoint enforces it, and ' +
        'the branch\'s merge brings it to production with the tables. Or merge the branch first, then send this call ' +
        'again unchanged.',
    )
  })

  it('tells add_rls, which has no branch form, to merge first', () => {
    const text = mergeFirstRefusal('add_rls', 'reviews', new Map([['reviews', { branchId: 'b-1', branchName: 'add-reviews' }]]))
    expect(text).toBe(
      'No policy was applied to "reviews". "reviews" is only on branch "add-reviews" (branchId b-1), not on ' +
        'production yet, and a rule is set on production\'s tables. Merge the branch first: if its merge is not ' +
        'requested yet, branch { action: "merge", branchId: "b-1" } asks a person to approve it. Once check_approval ' +
        'says the merge executed, send this add_rls call again unchanged.',
    )
    expect(text).not.toContain('"branchId": "b-1"')
  })

  it('names each branch when the tables are on more than one', () => {
    const text = mergeFirstRefusal('set_rls', 'reviews', new Map([
      ['reviews', { branchId: 'b-1', branchName: 'add-reviews' }],
      ['admins', { branchId: 'b-2', branchName: 'add-admins' }],
    ]))
    expect(text).toContain('"reviews" is only on branch "add-reviews" (branchId b-1), and "admins" is only on branch "add-admins" (branchId b-2)')
    expect(text).toContain('branch { action: "merge", branchId: "b-1" } and branch { action: "merge", branchId: "b-2" } ask a person to approve them')
    expect(text).toContain('Merge those branches first')
  })

  it('fits well inside what a tool result keeps (800 characters)', () => {
    const id = '0f8e2c71-6a4b-4f0e-9d7a-2b9c5e1f3a40'
    const text = mergeFirstRefusal('set_rls', 'order_items', new Map([
      ['order_items', { branchId: id, branchName: 'a'.repeat(31) }],
      ['orders', { branchId: id, branchName: 'a'.repeat(31) }],
    ]))
    expect(text.length).toBeLessThan(600)
  })
})

describe('the grammar, where it is the one to refuse', () => {
  const empty: ExistsContext = { schemaName: 'workspace_p1', selfTable: 'reviews', tables: new Map() }

  it('says no table was found instead of listing none', () => {
    const r = validateBooleanExpression(`EXISTS (SELECT 1 FROM admins a WHERE a.user_id::text = ${SUB})`, { requireColumn: false, exists: empty })
    expect(r.kind).toBe('rejected')
    if (r.kind !== 'rejected') return
    expect(r.reason).toContain('reads "admins", which is not a table in this project')
    expect(r.hint).toContain('No table was found in this project to check it against.')
    expect(r.hint).not.toContain('Tables available: .')
    expect(r.hint).toContain('a table made on a branch is one only once the branch is merged')
  })
})

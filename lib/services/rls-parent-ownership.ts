/**
 * ROWS UNDER ANOTHER USER'S PARENT ROW
 * ===================================
 * Backenly gives a new table whose rows a user owns its default rules,
 * backenly_own_rows_* (lib/services/workspace-rls.ts): a signed-in user may
 * write a row whose owner column is their own id. On a child table that is
 * not always enough. item_blackout_dates(item_id → items, owner_id) let any
 * signed-in user add a blackout date to an item someone else owns: the row
 * was theirs, the item was not (production, 2026-12-01). The readiness check
 * still passed, because every table carried a policy.
 *
 * Whether that is wrong depends on what the table is for, which no default
 * can know: a booking (item_id → items, renter_id) MUST be writable by a user
 * who does not own the item. So the default rules are not changed. Instead,
 * each such table is found and said where a person decides: when a migration
 * creates it, on the card of the merge that brings it to production, and in
 * readiness. Each one carries the set_rls call that also requires the
 * parent's owner, written in set_rls's own grammar (a closed EXISTS on the
 * parent, lib/db/sql-expression.ts), for the case where only that owner
 * should write.
 *
 * A table is reported when all of these hold:
 *   - its INSERT rule is still Backenly's default (backenly_own_rows_insert),
 *     and that rule reads the owner column ownership inference gives it, so a
 *     rule someone set with set_rls is never second-guessed;
 *   - it has a foreign key, other than its owner column, to another table;
 *   - that table's rows are owned the same way (its own default rules, on an
 *     owner column).
 */

import { workspaceRawClient } from '@/lib/data-plane/regional'
import { workspaceSchemaName } from '@/lib/security/workspace-schema'
import { inferRlsPlanFromCatalog, loadOwnershipCatalog } from './rls-ownership'

export interface ParentOwnershipGap {
  /** The child table. */
  table: string
  /** Its owner column, the one its default rules check. */
  ownerColumn: string
  /** Its column that references the parent row. */
  referenceColumn: string
  parent: string
  /** The parent column referenced (usually id). */
  parentKey: string
  /** The parent's owner column. */
  parentOwnerColumn: string
  /** set_rls's arguments for "and the parent row must be the caller's too". */
  setRls: {
    tableName: string
    insert: { check: string }
    update: { using: string; check: string }
  }
}

/** A Backenly default own-rows rule, by the name workspace-rls.ts installs it under. */
const DEFAULT_OWN_ROWS = /^backenly_own_rows_(select|insert|update|delete)$/
const DEFAULT_INSERT = 'backenly_own_rows_insert'

/** An identifier as set_rls reads it: bare when it can be, quoted otherwise. */
const ident = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`)

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The set_rls arguments that also require the parent row's owner. */
export function parentOwnerRule(gap: Omit<ParentOwnershipGap, 'setRls'>): ParentOwnershipGap['setRls'] {
  const caller = "backenly_jwt_claim('sub')"
  const own = `${ident(gap.ownerColumn)}::text = ${caller}`
  const parentOwned =
    `EXISTS (SELECT 1 FROM ${ident(gap.parent)} p WHERE p.${ident(gap.parentKey)} = ` +
    `${ident(gap.table)}.${ident(gap.referenceColumn)} AND p.${ident(gap.parentOwnerColumn)}::text = ${caller})`
  const check = `${own} AND ${parentOwned}`
  return { tableName: gap.table, insert: { check }, update: { using: own, check } }
}

/**
 * The tables, in `schemaName` (the project's own by default, or a preview
 * branch's), whose default rules let a user write a row under another user's
 * parent row. `tables` limits it to those (the ones a migration just made).
 */
export async function parentOwnershipGaps(
  projectId: string,
  opts: { schemaName?: string; tables?: readonly string[] } = {},
): Promise<ParentOwnershipGap[]> {
  const schemaName = opts.schemaName ?? workspaceSchemaName(projectId)
  const catalog = await loadOwnershipCatalog(projectId, schemaName)
  const db = await workspaceRawClient(projectId)
  const rows = await db.$queryRawUnsafe<Array<{ tablename: string; policyname: string; with_check: string | null }>>(
    `SELECT tablename, policyname, with_check FROM pg_policies WHERE schemaname = $1`,
    schemaName,
  )
  const policies = new Map<string, Array<{ name: string; check: string | null }>>()
  for (const r of rows) policies.set(r.tablename, [...(policies.get(r.tablename) ?? []), { name: r.policyname, check: r.with_check }])
  const ownsByDefault = (table: string) => (policies.get(table) ?? []).some((p) => DEFAULT_OWN_ROWS.test(p.name))
  const ownerOf = (table: string): string | null => {
    const plan = inferRlsPlanFromCatalog(catalog, table)
    return plan.kind === 'own_rows' ? plan.userIdColumn : null
  }

  const gaps: ParentOwnershipGap[] = []
  for (const table of opts.tables ?? [...catalog.columns.keys()]) {
    const insert = (policies.get(table) ?? []).find((p) => p.name === DEFAULT_INSERT)
    if (!insert) continue
    const owner = ownerOf(table)
    // The default rule must read the column inferred for it: a schema that
    // moved since, or a rule written some other way, is not guessed at.
    if (!owner || !new RegExp(`\\b${escapeRegExp(owner)}\\b`).test(insert.check ?? '')) continue

    for (const fk of catalog.foreignKeys) {
      if (fk.childTable !== table || fk.parentTable === table || fk.childColumn === owner) continue
      if (!ownsByDefault(fk.parentTable)) continue
      const parentOwner = ownerOf(fk.parentTable)
      if (!parentOwner) continue
      const gap = {
        table,
        ownerColumn: owner,
        referenceColumn: fk.childColumn,
        parent: fk.parentTable,
        parentKey: fk.parentColumn,
        parentOwnerColumn: parentOwner,
      }
      gaps.push({ ...gap, setRls: parentOwnerRule(gap) })
    }
  }
  return gaps
}

/** One gap, said where a person decides: what any signed-in user can do, and the call that narrows it. */
export function parentOwnershipNote(gap: ParentOwnershipGap): string {
  return (
    `${gap.table}: any signed-in user can add a row under another user's ${gap.parent} row (${gap.referenceColumn}), ` +
    `because its default rule checks only the row's own ${gap.ownerColumn}. If only the ${gap.parent} row's owner ` +
    `should, set_rls ${JSON.stringify(gap.setRls)}. If anyone may (as a booking may be made on someone else's item), leave it.`
  )
}

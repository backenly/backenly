/**
 * Schema diff — the pure core of preview branches.
 *
 * Compares two workspace-schema snapshots (main vs branch, both in the
 * lib/typegen schema-reader shape) and classifies every difference by what
 * merging it back would require:
 *
 *   • additive   — new tables / new columns: safe to bring to main
 *   • destructive — dropped tables / dropped columns: only via approval
 *   • altered    — type changes: manual review (a type change on live data
 *                  is a migration, not a merge)
 *
 * Pure function — unit-tested in scripts/verify-branch-diff.ts.
 */

import { createHash } from 'crypto'
import type { WorkspaceSchema, TableSchema } from '@/lib/typegen/schema-reader'

export interface ColumnDiff {
  name: string
  dataType: string
  isNullable: boolean
}

export interface TableAlteration {
  table: string
  addedColumns: ColumnDiff[]
  droppedColumns: string[]
  typeChanged: Array<{ column: string; from: string; to: string }>
  /**
   * Columns renamed, read from the branch's statements (lib/branches/renames.ts):
   * a comparison of names alone cannot see one. `readded` when a new column
   * then took the old name.
   */
  renamedColumns?: Array<{ from: string; to: string; readded: boolean }>
}

export interface SchemaDiff {
  addedTables: TableSchema[]
  droppedTables: string[]
  altered: TableAlteration[]
  identical: boolean
}

export function computeSchemaDiff(main: WorkspaceSchema, branch: WorkspaceSchema): SchemaDiff {
  const mainTables = new Map(main.tables.map((t) => [t.tableName, t]))
  const branchTables = new Map(branch.tables.map((t) => [t.tableName, t]))

  const addedTables: TableSchema[] = []
  const droppedTables: string[] = []
  const altered: TableAlteration[] = []

  for (const [name, bt] of branchTables) {
    const mt = mainTables.get(name)
    if (!mt) {
      addedTables.push(bt)
      continue
    }
    const mainCols = new Map(mt.columns.map((c) => [c.columnName, c]))
    const branchCols = new Map(bt.columns.map((c) => [c.columnName, c]))

    const addedColumns: ColumnDiff[] = []
    const droppedColumns: string[] = []
    const typeChanged: TableAlteration['typeChanged'] = []

    for (const [cn, bc] of branchCols) {
      const mc = mainCols.get(cn)
      if (!mc) {
        addedColumns.push({ name: cn, dataType: bc.dataType, isNullable: bc.isNullable })
      } else if (mc.dataType !== bc.dataType) {
        typeChanged.push({ column: cn, from: mc.dataType, to: bc.dataType })
      }
    }
    for (const cn of mainCols.keys()) {
      if (!branchCols.has(cn)) droppedColumns.push(cn)
    }

    if (addedColumns.length || droppedColumns.length || typeChanged.length) {
      altered.push({ table: name, addedColumns, droppedColumns, typeChanged })
    }
  }

  for (const name of mainTables.keys()) {
    if (!branchTables.has(name)) droppedTables.push(name)
  }

  return {
    addedTables,
    droppedTables: droppedTables.sort(),
    altered,
    identical: addedTables.length === 0 && droppedTables.length === 0 && altered.length === 0,
  }
}

/** The longest branch name accepted. Git's own limit is the filesystem's; this one is for people. */
export const BRANCH_NAME_MAX = 100

/**
 * Branch names as git names branches: `feature/owner-availability-blocks`.
 *
 * A name is lowercased and becomes part of no identifier as written unless it
 * fits one (branchSchemaName), so it may use what git branch names use. It
 * used to be 2-31 characters of letters, numbers, `_` and `-`, so a team's
 * `feature/owner-availability-blocks` was refused and renamed by hand
 * (production, 2026-12-01). Git's own refusals are kept: `//`, `..`, `/.`, a
 * name ending in `/`, `.` or `.lock`, and `@{`.
 */
export function validateBranchName(name: string): string | null {
  const slug = name.trim().toLowerCase()
  if (slug.length < 2 || slug.length > BRANCH_NAME_MAX) {
    return `Branch names are 2 to ${BRANCH_NAME_MAX} characters.`
  }
  if (!/^[a-z0-9][a-z0-9._/-]*$/.test(slug)) {
    return (
      'Branch names start with a letter or number and use letters, numbers, -, _, . and /, ' +
      'as git branch names do: feature/owner-availability-blocks.'
    )
  }
  if (/\/\/|\.\.|\/\.|\/$|\.$|\.lock$|@\{/.test(slug)) {
    return "Branch names cannot contain //, .. or /., or end in /, . or .lock: git's own rules for branch names."
  }
  return null
}

export function branchSchemaName(projectId: string, name: string): string {
  const slug = name.trim().toLowerCase()
  const prefix = `workspace_${projectId}_br_`
  const legacy = `${prefix}${slug.replace(/-/g, '_')}`
  // PostgreSQL truncates identifiers above 63 bytes. A canonical UUID leaves
  // only 13 ASCII characters for the branch suffix. Keep every existing name
  // that fits; stored schemaName is still authoritative for branches that
  // already exist. A name with a character no identifier is written with
  // (`/`, `.`) is never written into one: it is hashed below, so
  // `feature/x` and `feature-x` can never share a schema.
  if (/^[a-z0-9_-]+$/.test(slug) && legacy.length <= 63) return legacy

  // Hash the original slug so long names differing after the first 13 chars,
  // or by '-' versus '_', do not collapse to the same truncated identifier.
  // CREATE SCHEMA refuses any collision, including with a legacy short name.
  const hash = createHash('sha256').update('backenly-preview-branch:').update(slug).digest('hex').slice(0, 12)
  return `${prefix}b${hash}`
}

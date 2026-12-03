/**
 * WHERE THE TABLES A CALL NAMES ARE: PRODUCTION, AN OPEN BRANCH, OR NOWHERE
 * =========================================================================
 * A security rule sent without a branchId is set on production's tables
 * (apply_migration refuses CREATE POLICY). An agent building on a branch set
 * its rules before the merge, on tables only its branch had, and was told
 *
 *   an EXISTS clause reads "admins", which is not a table in this project.
 *   Tables available: .
 *
 * with production still empty. The table did exist, on the branch waiting to
 * merge, and the agent recovered only by guessing (production QA, 2026-11-30).
 *
 * This says where each name is, so a refusal can name the branch a table is on
 * and say what to do: send set_rls again with that branch's id, which stages
 * the rule on the branch for its merge (lib/branches/staged-steps.ts), or,
 * when no one branch has every table, merge first. Production and its
 * branches are schemas of the same database, the one holding the project's
 * data in its region, so one catalog read answers for all of them.
 *
 * Null when the catalog could not be read: a failed read is not evidence that
 * a table is missing, and the caller then decides as it would have without it.
 */

import { prisma } from '@/lib/db/prisma'

export interface BranchHolding {
  branchId: string
  branchName: string
}

export interface TablePlaces {
  /** Names production has. */
  onProduction: Set<string>
  /** Names production does not have, each with the oldest open branch that does. */
  onBranch: Map<string, BranchHolding>
  /** Names neither production nor any open branch has. */
  nowhere: string[]
}

/** A table name as PostgreSQL could hold it: what the catalog is asked about. */
function plausibleName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && Buffer.byteLength(name, 'utf8') <= 63
}

export async function whereTablesAre(projectId: string, names: string[]): Promise<TablePlaces | null> {
  const wanted = [...new Set(names.filter(plausibleName))]
  const places: TablePlaces = { onProduction: new Set(), onBranch: new Map(), nowhere: [] }
  if (wanted.length === 0) return places

  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { workspaceRawClient } = await import('@/lib/data-plane/regional')
    const production = getWorkspaceDatabaseNames(projectId).postgresSchema
    const branches = await prisma.workspaceBranch.findMany({
      where: { projectId, status: 'active' },
      select: { id: true, name: true, schemaName: true },
      orderBy: { createdAt: 'asc' },
    })
    const db = await workspaceRawClient(projectId)
    const rows = await db.$queryRaw<Array<{ schema: string; name: string }>>`
      SELECT table_schema AS schema, table_name AS name
        FROM information_schema.tables
       WHERE table_schema = ANY(${[production, ...branches.map((b) => b.schemaName)]})
         AND table_name = ANY(${wanted})`

    for (const r of rows) if (r.schema === production) places.onProduction.add(r.name)
    for (const name of wanted) {
      if (places.onProduction.has(name)) continue
      const holder = branches.find((b) => rows.some((r) => r.schema === b.schemaName && r.name === name))
      if (holder) places.onBranch.set(name, { branchId: holder.id, branchName: holder.name })
      else places.nowhere.push(name)
    }
    return places
  } catch {
    return null
  }
}

/**
 * The tables a rule's EXISTS clauses read, as written: `EXISTS (SELECT 1 FROM
 * admins a WHERE …)` reads admins. Only the form the predicate grammar takes
 * (lib/db/sql-expression.ts), with string literals blanked first so a quoted
 * value is never read as a table. A name this misses is still checked by the
 * grammar itself; this only lets a refusal say where the table is.
 */
export function tablesReadByExists(predicates: Iterable<string>): string[] {
  const found: string[] = []
  const clause = /\bexists\s*\(\s*select\s+1\s+from\s+("?)([A-Za-z_][A-Za-z0-9_$]*)\1/gi
  for (const predicate of predicates) {
    const bare = predicate.replace(/'(?:[^']|'')*'/g, "''")
    for (const m of bare.matchAll(clause)) found.push(m[2])
  }
  return [...new Set(found)]
}

/**
 * Every predicate a rule call carries: set_rls's commands (each a string, or
 * its using and check), and add_rls's `commands`, `using` and `withCheck`.
 */
export function rulePredicates(args: Record<string, unknown>): string[] {
  const out: string[] = []
  const commandsOf = (holder: Record<string, unknown>) => {
    for (const command of ['select', 'insert', 'update', 'delete'] as const) {
      const value = holder[command]
      if (typeof value === 'string') out.push(value)
      else if (value && typeof value === 'object') {
        for (const part of ['using', 'check'] as const) {
          const p = (value as Record<string, unknown>)[part]
          if (typeof p === 'string') out.push(p)
        }
      }
    }
  }
  commandsOf(args)
  if (args.commands && typeof args.commands === 'object' && !Array.isArray(args.commands)) {
    commandsOf(args.commands as Record<string, unknown>)
  }
  for (const key of ['using', 'withCheck'] as const) {
    if (typeof args[key] === 'string') out.push(args[key] as string)
  }
  return out
}

/**
 * The refusal for a rule naming tables production does not have yet: which
 * branch holds each, and the calls that get the rule on, in order. A set_rls
 * whose tables are all on one branch is staged there by sending it again with
 * that branch's id, and the merge brings the rule with the tables; otherwise
 * (add_rls, which has no branch form, or tables on several branches) the
 * branches are merged first.
 */
export function mergeFirstRefusal(tool: string, table: string, onBranch: Map<string, BranchHolding>): string {
  const byBranch = new Map<string, { name: string; tables: string[] }>()
  for (const [name, holder] of onBranch) {
    const group = byBranch.get(holder.branchId) ?? { name: holder.branchName, tables: [] }
    group.tables.push(name)
    byBranch.set(holder.branchId, group)
  }
  const where = [...byBranch]
    .map(([id, g]) =>
      `${g.tables.map((t) => `"${t}"`).join(' and ')} ${g.tables.length === 1 ? 'is' : 'are'} only on branch "${g.name}" (branchId ${id})`)
    .join(', and ')
  const merges = [...byBranch.keys()].map((id) => `branch { action: "merge", branchId: "${id}" }`).join(' and ')
  const one = byBranch.size === 1
  if (one && tool === 'set_rls') {
    const [id] = [...byBranch.keys()]
    return (
      `No policy was applied to "${table}". ${where}, not on production yet, and a rule without a branchId is set on ` +
      `production's tables. Send this set_rls call again with "branchId": "${id}": the rule is staged on that branch, ` +
      `where its preview endpoint enforces it, and the branch's merge brings it to production with the ` +
      `${onBranch.size === 1 ? 'table' : 'tables'}. Or merge the branch first, then send this call again unchanged.`
    )
  }
  return (
    `No policy was applied to "${table}". ${where}, not on production yet, and a rule is set on production's tables. ` +
    `Merge ${one ? 'the branch' : 'those branches'} first: if ${one ? 'its merge is' : 'their merges are'} not requested yet, ` +
    `${merges} ${one ? 'asks' : 'ask'} a person to approve ${one ? 'it' : 'them'}. Once check_approval says ` +
    `${one ? 'the merge' : 'each merge'} executed, ` +
    `send this ${tool} call again unchanged.`
  )
}

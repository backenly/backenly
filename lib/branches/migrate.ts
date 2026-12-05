/**
 * Schema changes ON a preview branch, and their replay onto main at merge.
 *
 * ── Applying to a branch ────────────────────────────────────────────────────
 *
 * apply_migration { sql, branchId } runs the same parser and the same
 * table-existence check as a migration on main (lib/mcp/apply-migration.ts),
 * then hands each typed action to the kernel's own handler in branch mode
 * (executeBranchSchemaAction). The handler issues the DDL main would get, into
 * the branch schema, and writes nothing keyed by the project, so a branch's
 * tables come out exactly the shape production's will after the merge, and
 * production is untouched until then.
 *
 * A table created on the branch then gets the row-level security production
 * would give it, inferred from the BRANCH's catalog. Without that, a preview
 * test of who-can-read-what would pass against an unprotected table that
 * production then protects.
 *
 * Every statement that fully applied is logged (WorkspaceBranchMigration),
 * with who applied it: the person on whose authority, and the agent's key when
 * an agent did. That log is what a merge replays, and who the merge's change
 * names as its authors (lib/changes/authorship.ts).
 *
 * ── Replaying onto main ─────────────────────────────────────────────────────
 *
 * A merge replays the logged statements, in order, through apply_migration's
 * main path: the governed kernel, its intent ledger, metadata, auto-RLS and
 * rollback, exactly as if the agent had applied them to main directly. It is
 * refused when main has changed since the branch was cut on a table the log
 * touches, because replaying onto a schema that moved could do something
 * nobody tested.
 */

import { prisma } from '@/lib/db/prisma'
import type { PlannedAction } from '@/lib/mcp/migration-parser'
import {
  applyMigrationToMain,
  checkPlan,
  createdTableReviewNotes,
  existingColumns,
  existingTables,
  fullyAppliedStatements,
  planMigration,
  refusedDrop,
  refusedExtension,
  refusedSqlFunctionSteps,
  runPlan,
  tablesNamed,
  type MigrationOutcome,
  type MigrationRefusal,
  type MigrationSuccess,
} from '@/lib/mcp/apply-migration'

export interface BranchRef {
  id: string
  name: string
  schemaName: string
}

async function activeBranch(projectId: string, branchId: string): Promise<BranchRef | null> {
  return prisma.workspaceBranch.findFirst({
    where: { id: branchId, projectId, status: 'active' },
    select: { id: true, name: true, schemaName: true },
  })
}

/**
 * apply_migration { sql, branchId }: the migration on the branch only.
 *
 * `userId` is the person on whose authority it runs, an agent key's owner, and
 * `apiKeyId` the agent's key: both are logged with what it applied, and the
 * merge names them as its authors. Without `apiKeyId`, the key the request was
 * authenticated with is logged (lib/changes/attribution.ts); null logs that no
 * agent applied it.
 */
export async function applyBranchMigration(
  projectId: string,
  branchId: string,
  sql: string,
  userId: string,
  apiKeyId?: string | null,
): Promise<MigrationOutcome & { branch?: string; recorded?: string[] }> {
  const branch = await activeBranch(projectId, branchId)
  if (!branch) {
    return {
      ok: false,
      code: 'BRANCH_NOT_FOUND',
      error: 'No active preview branch with that id on this project.',
      hint: 'branch { "action": "list" } shows the active branches and their ids.',
      applied: [],
    }
  }

  const plan = planMigration(sql)
  if (!plan.ok) return plan as MigrationRefusal
  const planned = (plan as { ok: true; planned: PlannedAction[] }).planned
  const named = tablesNamed(planned)
  const existing = await existingTables(projectId, branch.schemaName, named)
  const checked = checkPlan(planned, existing, `on branch "${branch.name}"`, await existingColumns(projectId, branch.schemaName, named))
  if (!checked.ok) return checked as MigrationRefusal
  const { workspaceSchemaName } = await import('@/lib/security/workspace-schema')
  const refused =
    (await refusedDrop(projectId, workspaceSchemaName(projectId), planned)) ??
    (await refusedExtension(projectId, planned)) ??
    (await refusedSqlFunctionSteps(projectId, planned))
  if (refused) return refused
  const ok = checked as Extract<typeof checked, { ok: true }>

  const { executeBranchSchemaAction } = await import('@/lib/ai/minimal-executor')
  const { TOOL_TO_ACTION } = await import('@/lib/ai/brain/tools')
  const created: string[] = []

  const outcome = await runPlan(ok.planned, ok.notes, async (step) => {
    // An extension has no branch of its own: it is installed for the whole
    // database, production included, exactly as on main, and said so. The
    // merge replays the statement, which then finds it installed.
    if (step.tool === 'install_extension') {
      const { installForMigration } = await import('@/lib/services/extensions')
      const r = await installForMigration(projectId, step.args, userId)
      return {
        ok: r.ok,
        summary: r.ok
          ? `${r.summary} A branch cannot hold an extension of its own, so production can use it now too.`
          : r.summary,
      }
    }
    const toAction = TOOL_TO_ACTION[step.tool]
    if (!toAction) return { ok: false, summary: `${step.tool} cannot be applied to a branch.` }
    const result = await executeBranchSchemaAction(toAction(step.args), projectId, branch.schemaName)
    if (result.success && step.tool === 'create_table') created.push(String(step.args.tableName))
    return { ok: result.success, summary: result.message }
  })

  // Row security for what was created, as production would install it.
  const rlsNotes: string[] = []
  if (created.length > 0) {
    const { autoApplyRlsIfNeeded } = await import('@/lib/services/workspace-rls')
    for (const table of created) {
      try {
        const outcome = await autoApplyRlsIfNeeded(projectId, table, [], { schemaName: branch.schemaName }, { closeWhenUndecidable: true })
        if (outcome.notice) rlsNotes.push(outcome.notice)
      } catch (err) {
        rlsNotes.push(`Row security for ${table} could not be applied on the branch: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  // Log what fully applied, success or not: a partial run still changed the
  // branch, and the merge must replay exactly what the branch holds.
  const recorded = fullyAppliedStatements(ok.planned, outcome.applied)
  if (recorded.length > 0) {
    const { currentAttribution } = await import('@/lib/changes/attribution')
    const key = apiKeyId === undefined ? currentAttribution()?.apiKeyId ?? null : apiKeyId
    await recordMigration(branch.id, recorded, { userId, apiKeyId: key })
  }

  if (!outcome.ok) return { ...outcome, branch: branch.name, recorded }
  const success = outcome as MigrationSuccess
  // A new table whose default rules let a user write under another user's
  // parent row, said now, while the branch is still the place to change it.
  const reviewNotes = await createdTableReviewNotes(
    projectId,
    ok.planned.filter((p) => p.tool !== 'create_table' || created.includes(String(p.args.tableName))),
    branch.schemaName,
  )
  return {
    ...success,
    summary: `On branch "${branch.name}": ${success.summary}` + (rlsNotes.length ? ` ${rlsNotes.join(' ')}` : ''),
    notes: [...success.notes, ...rlsNotes, ...reviewNotes],
    branch: branch.name,
    recorded,
  }
}

async function recordMigration(
  branchId: string,
  statements: string[],
  who: { userId: string; apiKeyId: string | null },
): Promise<void> {
  // seq is assigned under the unique (branchId, seq) index; a concurrent call
  // that loses the race retries once with the next number.
  for (let attempt = 0; attempt < 3; attempt++) {
    const last = await prisma.workspaceBranchMigration.findFirst({
      where: { branchId },
      orderBy: { seq: 'desc' },
      select: { seq: true },
    })
    try {
      await prisma.workspaceBranchMigration.create({
        data: {
          branchId,
          seq: (last?.seq ?? 0) + 1,
          statements,
          appliedBy: who.userId,
          apiKeyId: who.apiKeyId,
          // So a null key says no agent applied it. A row from before keys were
          // recorded says nothing either way, and is read as such.
          keyRecorded: true,
        },
      })
      return
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err
    }
  }
  throw new Error('Could not record the branch migration after three attempts.')
}

/** One logged migration: its statements, and who applied them. */
export interface BranchLogEntry {
  statements: string[]
  /** The person on whose authority it was applied. */
  appliedBy: string
  /** The agent's key it was applied with; null when the person applied it, or when keyRecorded is false. */
  apiKeyId: string | null
  /** False for a row logged before Backenly recorded keys: whether an agent applied it is not known. */
  keyRecorded: boolean
  appliedAt: Date
}

/** A branch's migration log, in the order it was applied. */
export async function branchLog(branchId: string): Promise<BranchLogEntry[]> {
  const rows = await prisma.workspaceBranchMigration.findMany({
    where: { branchId },
    orderBy: { seq: 'asc' },
    select: { statements: true, appliedBy: true, apiKeyId: true, keyRecorded: true, appliedAt: true },
  })
  return rows.map((r) => ({
    statements: Array.isArray(r.statements) ? (r.statements as unknown[]).map(String) : [],
    appliedBy: r.appliedBy,
    apiKeyId: r.apiKeyId ?? null,
    keyRecorded: r.keyRecorded === true,
    appliedAt: r.appliedAt,
  }))
}

/** Every statement logged on a branch, in the order it was applied. */
export async function branchStatements(branchId: string): Promise<string[]> {
  return (await branchLog(branchId)).flatMap((r) => r.statements)
}

/** The tables a list of statements touches, from the parser itself. */
export function tablesTouched(statements: string[]): string[] {
  const plan = planMigration(statements.join(';\n'))
  if (!plan.ok) return []
  return tablesNamed((plan as { ok: true; planned: PlannedAction[] }).planned)
}

/** The tables a list of statements creates, in the order it creates them. */
export function tablesCreated(statements: string[]): string[] {
  const plan = planMigration(statements.join(';\n'))
  if (!plan.ok) return []
  return tablesNamed((plan as { ok: true; planned: PlannedAction[] }).planned.filter((p) => p.tool === 'create_table'))
}

/**
 * The reason a replayed statement failed, without the statement again: the
 * merge already names it (`failedAt`), and "Migration stopped at: <it>" in front
 * of the reason read the statement twice in the merge's error, its change's
 * history and its recovery. A step of the statement (`→ UNIQUE (…)`) is kept.
 */
function whyItStopped(stmt: string, fail: MigrationRefusal | { error: string; detail: string }): string {
  if (!('detail' in fail)) return fail.error
  const at = fail.error.replace(/^Migration stopped at: /, '')
  if (at === stmt) return fail.detail
  if (at.startsWith(`${stmt} → `)) return `${at.slice(stmt.length + 3)}: ${fail.detail}`
  return `${fail.error}: ${fail.detail}`
}

/**
 * Replay a branch's logged statements onto main.
 *
 * Statement by statement through the main path, stopping at the first failure
 * with what applied and what remains, the same contract apply_migration gives
 * an agent. No agent flag: this runs because a human approved the merge, so the
 * protected-production gate does not apply to it.
 */
export async function replayOntoMain(
  projectId: string,
  userId: string,
  statements: string[],
  /**
   * The endpoints a person approved for each table the statements create, by
   * table (lib/services/domain-endpoints.ts endpointPinsByTable): each
   * CREATE TABLE registers exactly those, or fails and the merge stops.
   */
  opts: { approvedEndpoints?: Record<string, string[]> } = {},
): Promise<{ ok: true; applied: string[] } | { ok: false; applied: string[]; failedAt: string; detail: string; remaining: string[] }> {
  const { workspaceSchemaName } = await import('@/lib/security/workspace-schema')
  const workspaceSchema = workspaceSchemaName(projectId)
  const applied: string[] = []
  for (let i = 0; i < statements.length; i++) {
    const stmt = statements[i]
    const outcome = await applyMigrationToMain(projectId, userId, stmt, {
      agentSurface: false,
      workspaceSchema,
      ...(opts.approvedEndpoints ? { approvedEndpoints: opts.approvedEndpoints } : {}),
    })
    if (!outcome.ok) {
      // This tsconfig does not narrow on a boolean discriminant, so the failure
      // arms are named explicitly.
      const fail = outcome as MigrationRefusal | { error: string; detail: string }
      return { ok: false, applied, failedAt: stmt, detail: whyItStopped(stmt, fail), remaining: statements.slice(i + 1) }
    }
    applied.push(stmt)
  }
  return { ok: true, applied }
}

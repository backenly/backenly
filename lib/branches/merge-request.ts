/**
 * A merge as a person is asked to approve it, whichever door asked: MCP's
 * `branch { action: "merge" }` (app/api/mcp/tool/route.ts) and backend_chat's
 * merge_branch, which its approval gate parks (lib/mcp/approvals.ts).
 *
 * A merge that would fail on production's rows is refused before anyone is
 * asked (./merge-preflight.ts). The request pins the statements its card lists (`approvedMigrations`), so
 * approval replays exactly those or refuses with MERGE_STALE
 * (lib/branches/engine.ts, mergeBranch). backend_chat's merges used to be
 * parked with the branch id alone, so they replayed whatever the branch held
 * at approval, read or not. The card says what the merge does to rows already
 * in production and what Backenly adds to the new tables (./merge-impact.ts).
 *
 * The row security and functions staged on the branch (./staged-steps.ts) are
 * listed after the statements, in the order the merge replays them: every
 * rule with its USING and WITH CHECK as the agent sent it, and every
 * function with its trigger, the sha256 of its code and its size. They are
 * pinned the same way (`approvedSteps`, each step's digest), so what executes
 * is exactly what the person read.
 *
 * The card is data as well as text (lib/mcp/approval-card.ts): Backenly's
 * sentences and the lines the merge applies, one entry per statement, rule or
 * function, so the Review Queue never finds the lines by parsing the text.
 *
 * An approval of a merge that carries staged steps marks its statements with
 * MERGE_CARRIES_STEPS. A server from before steps could be staged replays the
 * statements alone and closes the branch: it reads the mark as a statement
 * the branch never ran and refuses the merge as stale (MERGE_STALE, nothing
 * applied), instead of dropping the rules and functions a person approved,
 * should an old task run the approval while a release rolls out.
 */

import { prisma } from '@/lib/db/prisma'
import type { ApprovalCard } from '@/lib/mcp/approval-card'
import { impactText, mergeImpact } from './merge-impact'
import { pinnedDigests, stepEntries, stepLines, stepView, type StagedStepView } from './staged-steps'

/**
 * The first of a merge's approved statements when it also carries staged
 * steps: never a statement a branch can log (not SQL), so a server that does
 * not know steps refuses the approval as stale, and lib/branches/engine.ts
 * mergeBranch sets it aside. Kept exactly as written: approvals carry it.
 */
export const MERGE_CARRIES_STEPS = '[backenly] this merge also carries staged row security and functions (merge v2)'

export type MergeRequest =
  | {
      kind: 'ok'
      branch: string
      target: string
      message: string
      migrations: string[]
      /** The row security and functions the merge replays after the statements, in that order. */
      staged: StagedStepView[]
      toolArgs: { branchId: string; approvedMigrations: string[]; approvedSteps: string[] }
      /** The card as data: Backenly's sentences and the lines the merge applies, one entry each. */
      card: ApprovalCard
    }
  | { kind: 'refused'; status: number; code: string; error: string; hint?: string }

/** `requestedBy` opens the card's text: "Requested by an agent over MCP". */
export async function mergeRequest(projectId: string, branchId: string, requestedBy: string): Promise<MergeRequest> {
  if (!branchId) {
    return { kind: 'refused', status: 400, code: 'BAD_BODY', error: 'A merge needs a branchId.', hint: 'branch { "action": "list" } shows the ids.' }
  }
  const { diffBranch } = await import('./engine')
  const diff = await diffBranch(projectId, branchId).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }))
  if (!diff.ok) return { kind: 'refused', status: 404, code: 'BRANCH_NOT_FOUND', error: (diff as { error: string }).error }
  const d = diff as Extract<typeof diff, { ok: true }>
  if (d.conflicts.length > 0) {
    return {
      kind: 'refused',
      status: 409,
      code: 'MERGE_CONFLICT',
      error:
        `Main has changed ${d.conflicts.join(', ')} since branch "${d.branch}" was cut, and its ` +
        `${d.staged.length ? 'changes' : 'migrations'} touch ${d.conflicts.length === 1 ? 'it' : 'them'}. Nothing was requested.`,
      hint: 'Create a new branch from main as it is now and apply the change there.',
    }
  }
  // A branch from before merges were recorded cannot carry what is staged on
  // it (lib/branches/engine.ts mergeBranch refuses it): not put to a person.
  if (!d.recorded && d.staged.length > 0) {
    return {
      kind: 'refused',
      status: 409,
      code: 'BRANCH_TOO_OLD',
      error:
        `Preview branch "${d.branch}" was cut before Backenly recorded what a branch changes, so its merge cannot carry ` +
        `the ${d.staged.length} row-security or function step(s) staged on it. Nothing was requested.`,
      hint: 'Create a new branch with branch { "action": "create" }, and apply and stage the change there.',
    }
  }

  // A merge that would fail on production's rows is not put to a person: a
  // branch has none of them, so it cannot tell (./merge-preflight.ts).
  const { mergeWouldFail } = await import('./merge-preflight')
  const wouldFail = await mergeWouldFail(projectId, d.migrations).catch(() => [] as string[])
  if (wouldFail.length > 0) {
    return {
      kind: 'refused',
      status: 409,
      code: 'MERGE_WOULD_FAIL',
      error:
        `Merging branch "${d.branch}" would fail on production's rows as they are now: ${wouldFail.join('; ')}. ` +
        `Nothing was requested.`,
      hint:
        'A branch is cut without production\'s rows, so these held there. Fix the rows on production first ' +
        '(db_update, or a data migration a person approves), or apply a migration that accounts for them on a new ' +
        'branch, then ask again.',
    }
  }

  const row = await prisma.workspaceBranch.findFirst({ where: { id: branchId, projectId }, select: { schemaName: true } })
  const impact = row
    ? await mergeImpact(projectId, row.schemaName, d.migrations).catch(() => ({ existingRows: [], added: [] }))
    : { existingRows: [], added: [] }
  const what = impactText(impact)
  const target = `Merge preview branch "${d.branch}" into production`
  const staged = d.staged.map(stepView)
  const approvedSteps = pinnedDigests(d.staged)
  const toolArgs = {
    branchId,
    approvedMigrations: approvedSteps.length ? [MERGE_CARRIES_STEPS, ...d.migrations] : d.migrations,
    approvedSteps,
  }

  if (staged.length === 0) {
    const statements = d.migrations.length
      ? d.migrations.map((s) => `  ${s}`).join('\n')
      : '  (no schema changes: the merge only closes the branch)'
    return {
      kind: 'ok',
      branch: d.branch,
      target,
      // The statements come last: the card sets every line after "in order:" as code.
      message: `${requestedBy}: ${target}.${what ? `\n${what}\n` : ' '}These statements will be applied to production, in order:\n${statements}`,
      migrations: d.migrations,
      staged,
      toolArgs,
      card: {
        v: 1,
        prose: d.migrations.length ? what : [what, 'No schema changes: the merge only closes the branch.'].filter(Boolean).join('\n'),
        ...(d.migrations.length ? { linesTitle: 'These statements will be applied to production, in order:' } : {}),
        lines: [...d.migrations],
      },
    }
  }

  // The statements, then the row security, then the functions: the order the
  // merge runs them in, as one governed change.
  const rls = d.staged.filter((s) => s.kind === 'rls').length
  const functions = d.staged.length - rls
  const parts = [
    d.migrations.length ? `${d.migrations.length} schema statement${d.migrations.length === 1 ? '' : 's'}` : '',
    rls ? `${rls} row-security step${rls === 1 ? '' : 's'}` : '',
    functions ? `${functions} function${functions === 1 ? '' : 's'}, deployed last` : '',
  ].filter(Boolean)
  const lines = [...d.migrations, ...d.staged.flatMap((s) => stepLines(s))].map((l) => `  ${l}`).join('\n')
  const sentence =
    `As one change, production receives ${parts.join(', then ')}. Each rule is listed with its predicates as the ` +
    `agent sent them, or as its template installed them on the branch, and each function's code is the code with ` +
    `that sha256 and size, staged on the branch.`
  return {
    kind: 'ok',
    branch: d.branch,
    target,
    message:
      `${requestedBy}: ${target}.${what ? `\n${what}\n` : ' '}` +
      `${sentence} These will be applied to production, in order:\n${lines}`,
    migrations: d.migrations,
    staged,
    toolArgs,
    card: {
      v: 1,
      prose: [what, sentence].filter(Boolean).join('\n'),
      linesTitle: 'These will be applied to production, in order:',
      lines: [...d.migrations, ...d.staged.flatMap((s) => stepEntries(s))],
    },
  }
}

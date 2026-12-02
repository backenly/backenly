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
 *
 * Creating a table on production registers, as functions, the endpoints
 * Backenly generates for it (lib/services/domain-endpoints.ts); the branch
 * never had them. Each is listed after the statement that creates its table,
 * with the sha256 and size of its code, which the Review Queue shows. On a
 * protected production the approval is pinned to them (`approvedEndpoints`):
 * each replayed CREATE TABLE registers exactly those, or the merge stops and
 * is restored. Elsewhere they register as generated when the merge runs, as
 * before merges listed them, and the card says so (mergePlan).
 */

import { prisma } from '@/lib/db/prisma'
import type { ApprovalCard } from '@/lib/mcp/approval-card'
import { impactText, mergeImpact } from './merge-impact'
import { pinnedDigests, stepEntries, stepLines, stepView, type StagedStepView } from './staged-steps'
import { MERGE_CARRIES_STEPS, mergePin, type MergePin } from './merge-mark'
import type { SchemaDiff } from './diff'
import {
  endpointLine,
  mergeEndpointPins,
  planEndpointsForNewTables,
  type MergeEndpoint,
} from '@/lib/services/domain-endpoints'

/**
 * The first of a merge's approved statements when it also carries staged
 * steps (./merge-mark.ts): a server that does not know steps refuses the
 * approval as stale, and lib/branches/engine.ts mergeBranch sets it aside.
 */
export { MERGE_CARRIES_STEPS }

export type MergeRequest =
  | {
      kind: 'ok'
      branch: string
      target: string
      message: string
      migrations: string[]
      /** The row security and functions the merge replays after the statements, in that order. */
      staged: StagedStepView[]
      /** The endpoints Backenly generates for the tables the merge creates, which creating them registers. */
      endpoints: MergeEndpoint[]
      toolArgs: { branchId: string; approvedMigrations: string[]; approvedSteps: string[]; approvedEndpoints?: string[] }
      /** The card as data: Backenly's sentences and the lines the merge applies, one entry each. */
      card: ApprovalCard
    }
  | { kind: 'refused'; status: number; code: string; error: string; hint?: string }

const registers = (p: MergeEndpoint) => p.effect === 'create' || p.effect === 'refresh'

/**
 * Each statement as a card lists it, followed by the endpoints creating its
 * table registers, in the order the merge runs them: a CREATE TABLE replayed
 * on production registers the endpoints Backenly generates for the table as
 * part of that statement. An endpoint whose table no single statement names
 * comes after the statements.
 */
export async function statementEntries(statements: string[], endpoints: MergeEndpoint[]): Promise<string[]> {
  const { tablesCreated } = await import('./migrate')
  const registered = endpoints.filter(registers)
  const listed = new Set<string>()
  const out: string[] = []
  for (const stmt of statements) {
    out.push(stmt)
    for (const t of tablesCreated([stmt]).map((x) => x.toLowerCase().trim())) {
      if (listed.has(t)) continue
      listed.add(t)
      out.push(...registered.filter((p) => p.table === t).map((p) => endpointLine(p, p.table)))
    }
  }
  out.push(...registered.filter((p) => !listed.has(p.table)).map((p) => endpointLine(p, p.table)))
  return out
}

/**
 * The endpoints a merge registers and the pin its approval or the dashboard's
 * confirm sends back, as every door builds them (this module's mergeRequest,
 * app/api/projects/[id]/branches/[branchId]/route.ts). The endpoints are
 * pinned only on a protected production (lib/branches/engine.ts mergeBranch):
 * elsewhere they register as generated when the merge runs, as before merges
 * listed them.
 */
export async function mergePlan(
  projectId: string,
  d: { recorded: boolean; migrations: string[]; diff: SchemaDiff; staged: Parameters<typeof pinnedDigests>[0] },
): Promise<{ endpoints: MergeEndpoint[]; endpointsPinned: boolean; pin: MergePin }> {
  const { tablesTheMergeCreates } = await import('./engine')
  const endpoints = await planEndpointsForNewTables(projectId, await tablesTheMergeCreates(d))
  const { isProductionProtected } = await import('./protection')
  const endpointsPinned = await isProductionProtected(projectId)
  return {
    endpoints,
    endpointsPinned,
    pin: mergePin(d.migrations, pinnedDigests(d.staged), endpointsPinned ? mergeEndpointPins(endpoints) : []),
  }
}

/**
 * What a card says of the endpoints a merge registers, or '' when it registers
 * none. `pinned`: the merge registers exactly these or nothing (a protected
 * production); otherwise it registers what is generated when it runs.
 */
export function endpointsSentence(endpoints: MergeEndpoint[], pinned = true): string {
  const registered = endpoints.filter(registers)
  if (registered.length === 0) return ''
  const tables = [...new Set(registered.map((p) => p.table))]
  const refreshed = registered.filter((p) => p.effect === 'refresh').map((p) => p.name)
  const taken = [...new Set(endpoints.filter((p) => p.effect === 'taken').map((p) => p.name))]
  return (
    `Creating ${tables.join(', ')} on production registers the endpoints Backenly generates for ` +
    `${tables.length === 1 ? 'it' : 'them'}: ${registered.length} function${registered.length === 1 ? '' : 's'} served at ` +
    `/fn/<name>, each listed after the table it is generated for, with its code's sha256 and size; the Review Queue ` +
    `shows the code. The branch never ran them.` +
    (refreshed.length
      ? ` ${refreshed.join(', ')} ${refreshed.length === 1 ? 'exists' : 'exist'} with the name and route Backenly ` +
        `generates, and ${refreshed.length === 1 ? 'its code is' : 'their code is'} replaced: the code it replaces is shown too.`
      : '') +
    (taken.length
      ? ` ${taken.join(', ')} ${taken.length === 1 ? 'is a function' : 'are functions'} of the project's own and ` +
        `${taken.length === 1 ? 'keeps its' : 'keep their'} code.`
      : '') +
    (pinned
      ? ` If the code Backenly would generate then differs, nothing is registered, and the merge stops and is restored.`
      : ` They are generated as the project is when the merge runs, so a table or function added to production ` +
        `before then can change them.`)
  )
}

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
  // Nor, on a protected production, one whose merge would create tables with
  // the row security Backenly infers for them, which no card can list
  // (lib/branches/engine.ts legacyRefused).
  if (!d.recorded && d.diff.addedTables.length > 0) {
    const { isProductionProtected } = await import('./protection')
    if (await isProductionProtected(projectId)) {
      const { legacyRefused } = await import('./engine')
      return {
        kind: 'refused',
        status: 409,
        code: 'BRANCH_TOO_OLD',
        error: legacyRefused(d).error.replace('Nothing was applied.', 'Nothing was requested.'),
        hint: 'Create a new branch with branch { "action": "create" }, and create the tables there with apply_migration.',
      }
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
  // The endpoints Backenly generates for the tables the merge creates: the
  // branch never had them (a branch's CREATE TABLE stops before them), and
  // production registers them as functions when the merge creates each table.
  // The pin every door sends with its approval (./merge-mark.ts): the
  // statements, marked when steps are staged, the steps, and, on a protected
  // production, the endpoints when there are any.
  const { endpoints, endpointsPinned, pin } = await mergePlan(projectId, d)
  const toolArgs = { branchId, ...pin }

  if (!d.recorded) return legacyMergeRequest(d, requestedBy, target, staged, endpoints, toolArgs, endpointsPinned)

  if (staged.length === 0 && !endpoints.some(registers)) {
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
      endpoints,
      toolArgs,
      card: {
        v: 1,
        prose: d.migrations.length ? what : [what, 'No schema changes: the merge only closes the branch.'].filter(Boolean).join('\n'),
        ...(d.migrations.length ? { linesTitle: 'These statements will be applied to production, in order:' } : {}),
        lines: [...d.migrations],
      },
    }
  }

  // The statements (each CREATE TABLE followed by the endpoints it
  // registers), then the row security, then the functions: the order the
  // merge runs them in, as one governed change.
  const rls = d.staged.filter((s) => s.kind === 'rls').length
  const functions = d.staged.length - rls
  const parts = [
    d.migrations.length ? `${d.migrations.length} schema statement${d.migrations.length === 1 ? '' : 's'}` : '',
    rls ? `${rls} row-security step${rls === 1 ? '' : 's'}` : '',
    functions ? `${functions} function${functions === 1 ? '' : 's'}, deployed last` : '',
  ].filter(Boolean)
  const statementLines = await statementEntries(d.migrations, endpoints)
  const lines = [...statementLines, ...d.staged.flatMap((s) => stepLines(s))].map((l) => `  ${l}`).join('\n')
  const sentence = [
    `As one change, production receives ${parts.join(', then ')}.` +
      (staged.length
        ? ` Each rule is listed with its predicates as the agent sent them, or as its template installed them on the ` +
          `branch, and each function's code is the code with that sha256 and size, staged on the branch.`
        : ''),
    endpointsSentence(endpoints, endpointsPinned),
  ].filter(Boolean).join(' ')
  return {
    kind: 'ok',
    branch: d.branch,
    target,
    message:
      `${requestedBy}: ${target}.${what ? `\n${what}\n` : ' '}` +
      `${sentence} These will be applied to production, in order:\n${lines}`,
    migrations: d.migrations,
    staged,
    endpoints,
    toolArgs,
    card: {
      v: 1,
      prose: [what, sentence].filter(Boolean).join('\n'),
      linesTitle: 'These will be applied to production, in order:',
      lines: [...statementLines, ...d.staged.flatMap((s) => stepEntries(s))],
    },
  }
}

/** What the merge of a branch from before Backenly recorded its changes leaves undone: each a governed change of its own. */
export function legacyLeftUndone(diff: SchemaDiff): string[] {
  const review: string[] = []
  for (const a of diff.altered) {
    for (const c of a.addedColumns) review.push(`column ${a.table}.${c.name} added on the branch`)
    for (const c of a.droppedColumns) review.push(`column ${a.table}.${c} dropped on the branch`)
    for (const tc of a.typeChanged) review.push(`${a.table}.${tc.column} retyped from ${tc.from} to ${tc.to} on the branch`)
  }
  for (const t of diff.droppedTables) review.push(`table ${t} dropped on the branch`)
  return review
}

/**
 * The lines the merge of a branch from before Backenly recorded its changes
 * applies: each table it creates, then the endpoints creating it registers.
 */
export async function legacyLines(diff: SchemaDiff, endpoints: MergeEndpoint[]): Promise<string[]> {
  const { legacyTableColumns } = await import('./engine')
  const registered = endpoints.filter(registers)
  const lines: string[] = []
  for (const t of diff.addedTables) {
    const columns = legacyTableColumns(t)
    lines.push(
      `create table ${t.tableName} (${columns.map((c) => `${c.name} ${c.type}`).join(', ') || 'no columns of its own'}) ` +
        `with Backenly's create_table`,
    )
    lines.push(...registered.filter((p) => p.table === t.tableName.toLowerCase().trim()).map((p) => endpointLine(p, p.table)))
  }
  return lines
}

/**
 * The card of a merge of a branch cut before Backenly recorded what a branch
 * changes (lib/branches/engine.ts legacyAdditiveMerge). It replays no
 * statement: it creates each table the branch added with Backenly's
 * create_table, one governed change per table, and leaves every other change
 * for a governed change of its own. Its card used to say "No schema changes:
 * the merge only closes the branch" while the merge created tables, with the
 * row security Backenly infers and the endpoints it generates.
 */
async function legacyMergeRequest(
  d: { branch: string; diff: SchemaDiff },
  requestedBy: string,
  target: string,
  staged: StagedStepView[],
  endpoints: MergeEndpoint[],
  toolArgs: Extract<MergeRequest, { kind: 'ok' }>['toolArgs'],
  /** Whether the merge registers exactly the listed endpoints or nothing (mergePlan). */
  endpointsPinned: boolean,
): Promise<MergeRequest> {
  const lines = await legacyLines(d.diff, endpoints)
  const review = legacyLeftUndone(d.diff)
  const cut = `Preview branch "${d.branch}" was cut before Backenly recorded what a branch changes, so its merge replays no statement.`
  const more = endpointsSentence(endpoints, endpointsPinned)
  const creates = d.diff.addedTables.length
    ? ` It creates each table the branch added with Backenly's create_table, as one change per table: each gets ` +
      `Backenly's own columns (id, createdAt, updatedAt) and indexes, the row security Backenly infers from its ` +
      `columns (the owner's rows when it can tell the owner, otherwise closed to all but the service role), and the ` +
      `endpoints Backenly generates for it.${more ? ` ${more}` : ''}`
    : ''
  const left = review.length
    ? ` Not applied by this merge, each needing a governed change of its own, and the branch stays open while any ` +
      `remains: ${review.join('; ')}.`
    : ''
  const prose = d.diff.addedTables.length
    ? `${cut}${creates}${left}`
    : review.length
      ? `${cut} It creates no table, so nothing is applied.${left}`
      : `${cut} No schema changes: the merge only closes the branch.`
  const linesTitle = lines.length ? 'These will be applied to production, in order:' : undefined
  return {
    kind: 'ok',
    branch: d.branch,
    target,
    message: `${requestedBy}: ${target}. ${prose}${lines.length ? ` ${linesTitle}\n${lines.map((l) => `  ${l}`).join('\n')}` : ''}`,
    migrations: [],
    staged,
    endpoints,
    toolArgs,
    card: { v: 1, prose, ...(linesTitle ? { linesTitle } : {}), lines },
  }
}

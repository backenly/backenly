/**
 * A change to production's access rules or function code that an agent asked
 * for on a protected production, as a person is asked to approve it.
 *
 * set_rls, add_rls, deploy_code and generate_function used to change a
 * protected production directly: only the schema waited for a person (field
 * report P3). create_cron_job (functions schedule) writes function code the
 * same way generate_function does; toggle_ai_function turns code on or off
 * (one a person switched off ran again); generate_api writes and rewrites the
 * endpoints Backenly generates for a table, as functions; and sync_column
 * installs a trigger that writes a parent's column past its row security. An
 * agent's call to one of them without a branch now waits
 * (./protection.ts liveChangeWaits), whichever door it came through: the MCP
 * tool route's typed call and the brain's dispatcher park it here, and
 * backend_chat's loop hands it to the approval queue as a stopped call
 * (lib/mcp/chat-turn.ts), which builds the same card and makes the same
 * checks (lib/mcp/approvals.ts).
 *
 * The request pins the exact call, and its card is built from that call, not
 * from anything an agent wrote: every rule with its USING and WITH CHECK as
 * sent, the rules a named template installs on the table as it is now (row
 * security turned off, for all_access), the code's sha256 and size, or the
 * description Backenly's model writes code from, whole. The card is data
 * (lib/mcp/approval-card.ts): what the agent wrote is never inside Backenly's
 * words. Where the card was built against production as it was (the code a
 * deploy replaces, what a template resolves to, the endpoints generate_api
 * writes), the call carries Backenly's pin of it, and the approved call
 * refuses, changing nothing, when production no longer matches. Approving runs
 * that call verbatim (runApprovedCall), as one governed change under the
 * person's name. Rules for a table production does not have or that the
 * installer would refuse, and code the runtime would refuse, are refused now,
 * before anyone is asked (checkLiveChange).
 */

import type { PreparedDeploy } from '@/lib/services/ai-functions/agent-actions'
import type { ApprovalCard, ApprovalCardGiven } from '@/lib/mcp/approval-card'
import type { StepShown } from './staged-steps'

/** Backenly's words for one parked change: its title, why it waits, and the lines it applies. */
export interface LiveChangeCard {
  target: string
  prose: string
  /** What approving applies, in order, one entry each; empty when there is nothing to list. */
  lines: string[]
  /** Text the call carries that Backenly acts on without having written it, shown whole: a description its model writes code from. */
  given?: ApprovalCardGiven[]
  /**
   * Backenly's pins on the exact call: what the card was built against. Set
   * into the parked call over any the call carried (withoutPins), and checked
   * again when the approved call runs.
   */
  pins?: Record<string, unknown>
}

/**
 * The arguments only Backenly sets on a parked call: the code a deploy
 * replaces (replacesSha256, lib/services/ai-functions/agent-actions.ts), the
 * plan a named template resolves to (approvedPolicyPlan,
 * lib/services/workspace-rls.ts) and the endpoints generate_api writes
 * (approvedEndpoints, lib/services/domain-endpoints.ts).
 */
export const PIN_KEYS: readonly string[] = ['replacesSha256', 'approvedPolicyPlan', 'approvedEndpoints']

/** A call without any pin it carried: only Backenly's own, set when it is parked, ever reach the request. */
export function withoutPins(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([k]) => !PIN_KEYS.includes(k)))
}

const WHY =
  'This project\'s production is protected, so a change to who can read and write its rows, or to the code its ' +
  'functions run, waits for a person.'

/** What introduces a card's lines. */
const LINES_TITLE = 'These will be applied to production, in order:'

const str = (args: Record<string, unknown>, key: string) =>
  typeof args[key] === 'string' && (args[key] as string).trim() ? (args[key] as string).trim() : null

interface AddRlsParams {
  template: string
  using?: string
  withCheck?: string
  commands?: Record<string, unknown>
}

/** add_rls as the executor receives it: the template its policy name maps to, and any custom predicates. */
async function addRlsParams(args: Record<string, unknown>): Promise<AddRlsParams> {
  const { TOOL_TO_ACTION } = await import('@/lib/ai/brain/tools')
  return TOOL_TO_ACTION.add_rls(args).params as AddRlsParams
}

/** The templates SET_PERMISSION installs (lib/ai/minimal-executor.ts executeSetPermission); any other is refused there. */
const TEMPLATES = new Set([
  'auto', 'own_rows', 'own_rows_read', 'party_rows', 'related_rows', 'public_read', 'admin_only',
  'all_access', 'org_members', 'admin_read_all', 'role_based', 'moderator_access', 'teams', 'custom',
])

/**
 * What a named template installs on production's table now, from the config
 * the approved call itself installs (setPermissionConfig, resolveTemplatePlan),
 * or why it would be refused.
 */
async function templatePlanFor(
  projectId: string,
  args: Record<string, unknown>,
): Promise<{ ok: true; plan: import('@/lib/services/workspace-rls').TemplatePlan } | { ok: false; reason: string }> {
  const { setPermissionConfig } = await import('@/lib/ai/minimal-executor')
  const prepared = await setPermissionConfig(await addRlsParams(withoutPins(args)), projectId)
  if (!prepared.ok) return { ok: false, reason: (prepared as { refused: { message: string } }).refused.message }
  const { resolveTemplatePlan } = await import('@/lib/services/workspace-rls')
  const resolved = await resolveTemplatePlan(projectId, (prepared as { config: import('@/lib/services/workspace-rls').PolicyConfig }).config)
  if (!resolved.ok) return { ok: false, reason: (resolved as { message: string }).message }
  return { ok: true, plan: (resolved as { plan: import('@/lib/services/workspace-rls').TemplatePlan }).plan }
}

/**
 * The card for `tool` called with `args` on production. `deploy` is a
 * deploy_code call its caller has just checked (checkLiveChange); left out, it
 * is checked here, as `userId`.
 */
export async function liveChangeRequest(
  projectId: string,
  tool: string,
  args: Record<string, unknown>,
  opts: { userId?: string; deploy?: PreparedDeploy } = {},
): Promise<LiveChangeCard> {
  const { stepLines, ruleRole } = await import('./staged-steps')
  const table = str(args, 'tableName') ?? 'a table'

  if (tool === 'set_rls') {
    const { commandClauses } = await import('@/lib/services/workspace-rls')
    const commands = (['select', 'insert', 'update', 'delete'] as const).filter((c) => args[c] !== undefined && args[c] !== null)
    const role = ruleRole(args.role)
    const shown: StepShown = {
      kind: 'rls',
      table,
      rules: commands.map((c) => ({ command: c.toUpperCase(), ...commandClauses(c, args[c] as Parameters<typeof commandClauses>[1]) })),
      ...(role ? { role } : {}),
    }
    return {
      target: `Set row security on ${table} in production (${commands.map((c) => c.toUpperCase()).join(', ') || 'no command named'})`,
      prose:
        `${WHY} The commands it does not name keep their rules. Staged on a preview branch instead ` +
        `(set_rls with a branchId), it could be tested there first and reach production with the branch's merge.`,
      lines: stepLines({ shown }),
    }
  }

  if (tool === 'add_rls') {
    const params = await addRlsParams(args)
    // The custom template carries its own predicates: every rule it installs
    // is listed, resolved as the installer resolves it (a `using` for every
    // command, `withCheck` on the writes), never left for the approval to
    // discover. A card that listed none let `commands: { select: "true" }`
    // through as "rules from the table's columns".
    if (params.template === 'custom') {
      const { checkCustomRules } = await import('@/lib/services/workspace-rls')
      const check = await checkCustomRules(projectId, {
        tableName: str(args, 'tableName') ?? '',
        using: params.using,
        withCheck: params.withCheck,
        commands: params.commands as Parameters<typeof checkCustomRules>[1]['commands'],
      })
      const ok = check.ok ? (check as Extract<typeof check, { ok: true }>) : null
      const shown: StepShown = {
        kind: 'rls',
        table,
        rules: (ok?.rules ?? []).map((r) => ({ command: r.command.toUpperCase(), using: r.using, check: r.check })),
      }
      return {
        target: `Set row security on ${table} in production (${shown.rules.map((r) => r.command).join(', ') || 'no command named'})`,
        prose:
          `${WHY} ${ok?.scoped === false ? 'It replaces every rule on the table.' : 'The commands it does not name keep their rules.'} ` +
          `Written out with set_rls and a branchId, the same rules could be tested on a preview branch first and ` +
          `reach production with the branch's merge.`,
        lines: stepLines({ shown }),
      }
    }
    // A named template: Backenly writes its rules from the table. What it
    // installs on the table as it is now is listed, rule by rule (row security
    // turned off, for all_access), and the call is pinned to it: approving
    // installs exactly that, or, when the table resolves to anything else by
    // then, nothing.
    const policy = str(args, 'policy') ?? 'auto'
    const resolved = await templatePlanFor(projectId, args)
    if (!resolved.ok) {
      // checkLiveChange refuses such a call before a card is asked for; said
      // plainly should one be built anyway.
      return {
        target: `Set row security on ${table} in production from the ${policy} template`,
        prose: `${WHY} The ${policy} template cannot be installed on ${table} as it is now: ${(resolved as { reason: string }).reason}`,
        lines: [],
      }
    }
    const { describeTemplatePlan, templatePlanDigest } = await import('@/lib/services/workspace-rls')
    const plan = (resolved as { plan: import('@/lib/services/workspace-rls').TemplatePlan }).plan
    const d = describeTemplatePlan(plan)
    // Said when the template that installs is not the one asked for: `auto`
    // read off the table, own_rows on a table with several parties, or any
    // template on one of the teams tables.
    const why = plan.upgradedFromOwnRows ? ', which has more than one end-user party' : plan.teamsInsteadOf ? ', one of the teams tables' : ''
    const resolvedTo = plan.template !== plan.requested ? ` resolves to ${plan.template} on ${table} as it is now${why}` : ''
    return {
      target: `Set row security on ${table} in production from the ${plan.template} template`,
      prose:
        `${WHY} The ${policy} template${resolvedTo}. What it installs: ${d.summary.replace(/\.$/, '')}. ` +
        (d.rlsOff
          ? `It turns row security off on ${table}: every rule on it stops applying, and the rows are open to every ` +
            `caller the table's grants admit. `
          : `It replaces the rules Backenly set on ${table}, and any other rule that would let rows past them; every ` +
            `rule also lets the service role through. `) +
        `Approving installs exactly these. If ${table} resolves to other rules by then (an owner column, a foreign ` +
        `key or the teams tables changed), nothing is installed and the request fails, to be asked for again.`,
      lines: d.rlsOff
        ? [`row security on ${table}: turned OFF (${d.rules[0]})`]
        : d.rules.map((r) => `row security on ${table}, ${r}`),
      pins: { approvedPolicyPlan: templatePlanDigest(plan) },
    }
  }

  if (tool === 'deploy_function_code') {
    const { codeDigest } = await import('./staged-steps')
    const code = typeof args.code === 'string' ? args.code : ''
    let d: PreparedDeploy | null = opts.deploy ?? null
    if (!d) {
      const { prepareFunctionDeploy } = await import('@/lib/services/ai-functions/agent-actions')
      const prepared = await prepareFunctionDeploy({ userId: opts.userId, projectId }, withoutPins(args)).catch(() => null)
      d = prepared?.ok ? (prepared as Extract<typeof prepared, { ok: true }>).deploy : null
    }
    const name = d?.deployedName ?? str(args, 'name') ?? 'a function'
    const shown: StepShown = {
      kind: 'function',
      name,
      trigger: d?.trigger ?? str(args, 'trigger') ?? 'unknown',
      table: d?.table ?? str(args, 'table'),
      method: d?.method ?? null,
      columns: d?.columns ?? null,
      codeSha256: codeDigest(code),
      codeBytes: Buffer.byteLength(code, 'utf8'),
      replaces: !!d?.existing,
    }
    return {
      target: `Deploy function ${name} to production`,
      prose:
        `${WHY} Approving deploys exactly the code the agent sent, kept with this request` +
        `${shown.replaces ? `; it replaces the code production's ${name} runs now, which History keeps` : ''}. ` +
        `If production's ${name} ${shown.replaces ? 'runs other code' : 'exists'} by then, nothing is deployed and ` +
        `the request fails, to be asked for again. ` +
        `Staged on a preview branch instead (deploy_code with a branchId), it would reach production with the branch's merge.`,
      lines: stepLines({ shown }),
      // The code production's function ran when this card was built: the
      // approved deploy refuses when it runs other code by then.
      pins: { replacesSha256: d?.existing ? codeDigest(d.existing.generatedCode ?? '') : null },
    }
  }

  if (tool === 'toggle_ai_function') {
    const fn = await functionNamed(projectId, args)
    const name = fn?.name ?? str(args, 'name') ?? str(args, 'functionId') ?? 'a function'
    const on = args.active === true || args.active === 'true'
    return {
      target: `Turn ${on ? 'on' : 'off'} function ${name} in production`,
      prose:
        `${WHY} ` +
        (on
          ? `Turned on, ${name} runs its code again whenever its trigger fires${fn && fn.status !== 'active' ? ', as it has not since it was switched off' : ''}.`
          : `Turned off, ${name} stops running at once, and the runs queued for it from row changes are dropped.`),
      lines: [`function ${name}: turn ${on ? 'on' : 'off'}${fn ? ` (${fn.status === 'active' ? 'on' : 'off'} now)` : ''}`],
    }
  }

  if (tool === 'sync_column') {
    const source = str(args, 'sourceTable') ?? 'a table'
    const target = str(args, 'targetTable') ?? 'a table'
    const column = str(args, 'targetColumn') ?? 'a column'
    const via = str(args, 'via') ?? 'a column'
    const compute = str(args, 'compute') ?? 'latest'
    const of = str(args, 'sourceColumn')
    const value = compute === 'count'
      ? `the number of ${source} rows`
      : compute === 'latest'
        ? `the newest ${source}.${of ?? '?'}`
        : `the ${compute} of ${source}.${of ?? '?'}`
    return {
      target: `Keep ${target}.${column} in step with ${source} in production`,
      prose:
        `${WHY} Backenly installs a trigger on ${source} that sets each ${target} row's ${column} to ${value} whose ` +
        `${via} names it, on every insert, update and delete of ${source}, and fills it in now for every row. The ` +
        `trigger writes as the service role, past ${target}'s row security: whoever may insert, update or delete ` +
        `${source} rows changes ${target}.${column}, whatever ${target}'s rules let them write.`,
      lines: [
        `trigger on ${source} (after insert, update, delete), as the service role: ` +
          `${target}.${column} = ${value} where ${source}.${via} = ${target}.id`,
      ],
    }
  }

  if (tool === 'generate_api') {
    const { endpointPins, planDomainEndpoints } = await import('@/lib/services/domain-endpoints')
    const planned = await planDomainEndpoints(projectId, str(args, 'tableName') ?? '')
    const changes = planned.filter((p) => p.effect === 'create' || p.effect === 'refresh')
    const taken = planned.filter((p) => p.effect === 'taken')
    return {
      target: `Register the endpoints Backenly generates for ${table} in production`,
      prose:
        `${WHY} These are functions Backenly writes for a ${table} table, served at /fn/<name>; approving registers ` +
        `exactly the code listed, which the Review Queue shows. ` +
        (taken.length
          ? `${taken.map((t) => t.name).join(', ')} ${taken.length === 1 ? 'is a function' : 'are functions'} of the project's own and ` +
            `${taken.length === 1 ? 'keeps its' : 'keep their'} code. `
          : '') +
        `If the code generated for ${table} differs by then, nothing is registered and the request fails, to be asked for again.`,
      lines: changes.map((p) =>
        `function ${p.name} (http ${p.method}, ${p.effect === 'create' ? 'new' : 'replaces the code Backenly generated before'}): ` +
        `code sha256 ${p.sha256}, ${p.bytes} bytes`),
      pins: { approvedEndpoints: endpointPins(planned) },
    }
  }

  // generate_function and create_cron_job: the code does not exist yet, and
  // Backenly's model writes it from the agent's description. Every argument
  // that reaches the model is on the card, the description whole: a person
  // approves what the model is given, not the first part of it.
  const description = typeof args.description === 'string' ? args.description : ''
  const given: ApprovalCardGiven[] = [{
    label: 'The description Backenly\'s model writes the code from, exactly as the agent sent it',
    text: description,
  }]
  if (tool === 'create_cron_job') {
    const schedule = str(args, 'schedule') ?? 'a schedule'
    return {
      target: `Schedule a job in production (${schedule}), its code written by Backenly's model`,
      prose:
        `${WHY} The code is not written yet, so it cannot be shown: approving has Backenly's model write it from the ` +
        `agent's description, shown whole below, which draws AI credits, and schedules it.`,
      lines: [`scheduled job, ${schedule}: code written by Backenly's model from the description below`],
      given,
    }
  }

  // generate_function.
  const name = str(args, 'name') ?? 'a function'
  const trigger = str(args, 'trigger') ?? 'http'
  const on = str(args, 'table')
  const method = trigger === 'http' ? (str(args, 'method') ?? 'POST').toUpperCase() : null
  return {
    target: `Create function ${name} in production (${trigger}${on ? ` on ${on}` : ''}), its code written by Backenly's model`,
    prose:
      `${WHY} The code is not written yet, so it cannot be shown: approving has Backenly's model write it from the ` +
      `agent's description, shown whole below, which draws AI credits, and creates the function with it. Code an ` +
      `agent writes itself can be read before it runs: deploy_code with a branchId stages it for a branch's merge.`,
    lines: [
      `function ${name} (${method ? `http ${method}` : trigger}${on && !method ? ` on ${on}` : ''}, new): code written by ` +
        `Backenly's model from the description below`,
    ],
    given,
  }
}

/** The function a toggle names, by id or by name, or null when there is no one such function. */
async function functionNamed(
  projectId: string,
  args: Record<string, unknown>,
): Promise<{ id: string; name: string; status: string } | null> {
  const { prisma } = await import('@/lib/db/prisma')
  if (typeof args.functionId === 'string' && args.functionId) {
    return prisma.aiFunction.findFirst({ where: { id: args.functionId, projectId }, select: { id: true, name: true, status: true } })
  }
  const name = str(args, 'name')
  if (!name) return null
  const { resolveFunctionByName } = await import('@/lib/services/ai-functions/names')
  const found = await resolveFunctionByName(projectId, name)
  return found && 'fn' in found ? { id: found.fn.id, name: found.fn.name, status: found.fn.status } : null
}

/**
 * The card's text, for every surface that has only text: Backenly's words, the
 * lines it applies, then what the call carries that Backenly acts on, whole.
 * The agent's own words are never in it: they are kept apart, on the card as
 * data (liveChangeApprovalCard).
 */
export function liveChangeMessage(card: LiveChangeCard): string {
  const lines = card.lines.length ? ` ${LINES_TITLE}\n${card.lines.map((l) => `  ${l}`).join('\n')}` : ''
  const given = (card.given ?? []).map((g) => `\n${g.label}:\n${g.text}`).join('')
  return `Requested by an agent: ${card.target}. ${card.prose}${lines}${given}`
}

/** The card as data: Backenly's words, the lines approving applies, what the call carries, and the agent's own words, apart. */
export function liveChangeApprovalCard(card: LiveChangeCard, agentWrote?: string): ApprovalCard {
  return {
    v: 1,
    prose: card.prose,
    ...(card.lines.length ? { linesTitle: LINES_TITLE } : {}),
    lines: card.lines,
    ...(card.given?.length ? { given: card.given } : {}),
    ...(agentWrote ? { agentWrote } : {}),
  }
}

/**
 * Why row security for production would be refused when a person approved
 * it, if it would: no such table, or rules the installer refuses. Checked
 * against production's table as it is now; the installer checks again when
 * it runs.
 */
async function refusedRules(projectId: string, tool: string, args: Record<string, unknown>): Promise<{ code: string; summary: string } | null> {
  const table = str(args, 'tableName')
  if (!table) return { code: 'INVALID_ARGUMENT', summary: `${tool} needs tableName.` }
  if (!(await productionHasTable(projectId, table))) {
    return {
      code: 'TABLE_NOT_FOUND',
      summary:
        `There is no table "${table}" in production, so its row security cannot be set there. A table only a preview ` +
        `branch has takes its rules on that branch: set_rls with its branchId, and the merge brings both.`,
    }
  }
  const { checkCustomRules } = await import('@/lib/services/workspace-rls')
  if (tool === 'add_rls') {
    // The same checks set_rls gets, for the custom template's predicates; a
    // template the installer does not have, or one it could not install on the
    // table as it is (an `auto` that cannot tell who owns a row, an owner
    // template with no owner column, a teams rule someone chose), would be
    // refused when approved, so it is refused now.
    const params = await addRlsParams(args)
    if (!TEMPLATES.has(params.template)) {
      return { code: 'UNKNOWN_TEMPLATE', summary: `There is no row-security template "${params.template}".` }
    }
    if (params.template === 'custom') {
      const check = await checkCustomRules(projectId, {
        tableName: table,
        using: params.using,
        withCheck: params.withCheck,
        commands: params.commands as Parameters<typeof checkCustomRules>[1]['commands'],
      })
      return check.ok ? null : { code: 'RLS_NOT_APPLIED', summary: `These rules for "${table}" would be refused: ${(check as { reason: string }).reason}` }
    }
    const resolved = await templatePlanFor(projectId, args)
    if (!resolved.ok) {
      return { code: 'RLS_NOT_APPLIED', summary: `The ${params.template} template cannot be installed on "${table}": ${(resolved as { reason: string }).reason}` }
    }
    return null
  }
  if (tool !== 'set_rls') return null
  const { TOOL_TO_ACTION } = await import('@/lib/ai/brain/tools')
  const params = TOOL_TO_ACTION.set_rls(args).params as { commands?: Record<string, unknown>; role?: string }
  const writes = Object.keys(params.commands ?? {}).filter((c) => c !== 'select')
  const { ruleRole } = await import('./staged-steps')
  if (ruleRole(params.role) && writes.length > 0) {
    return {
      code: 'SIGNED_OUT_CANNOT_WRITE',
      summary: `A rule for signed-out callers covers select only: ${writes.join(', ')} cannot be opened to them.`,
    }
  }
  const commands = params.commands as Parameters<typeof checkCustomRules>[1]['commands']
  const check = await checkCustomRules(projectId, { tableName: table, commands })
  return check.ok ? null : { code: 'RLS_NOT_APPLIED', summary: `These rules for "${table}" would be refused: ${(check as { reason: string }).reason}` }
}

/** Whether production has this table, in the database holding the project's data. */
export async function productionHasTable(projectId: string, table: string): Promise<boolean> {
  const { workspaceRawClient } = await import('@/lib/data-plane/regional')
  const { workspaceSchemaName } = await import('@/lib/security/workspace-schema')
  const db = await workspaceRawClient(projectId)
  const there = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM information_schema.tables
     WHERE table_schema = ${workspaceSchemaName(projectId)} AND table_name = ${table} AND table_type = 'BASE TABLE'`
  return (there[0]?.n ?? 0) > 0
}

/** Whether a parked change could happen, checked before anyone is asked. */
export type LiveChangeCheck =
  | { ok: true; deploy?: PreparedDeploy }
  | { ok: false; code: string; summary: string; data?: unknown }

/**
 * Refuse now what a person could not usefully approve: rules for a table
 * production does not have or that the installer refuses, code the runtime
 * refuses (with deploy_code's checked deploy, for its card), a function that
 * is not there to turn on or off, or already is, and a sync or endpoints for
 * a table production does not have. A call whose code Backenly's model writes
 * later is not checked here: it is checked as it always is when it runs.
 */
export async function checkLiveChange(
  projectId: string,
  tool: string,
  args: Record<string, unknown>,
  userId?: string,
): Promise<LiveChangeCheck> {
  const call = withoutPins(args)
  if (tool === 'set_rls' || tool === 'add_rls') {
    const refused = await refusedRules(projectId, tool, call)
    return refused ? { ok: false, ...refused } : { ok: true }
  }
  if (tool === 'deploy_function_code') {
    const { prepareFunctionDeploy } = await import('@/lib/services/ai-functions/agent-actions')
    const prepared = await prepareFunctionDeploy({ userId, projectId }, call)
    if (!prepared.ok) {
      const refused = (prepared as Extract<typeof prepared, { ok: false }>).refused
      return { ok: false, code: refused.code ?? 'INVALID_ARGUMENT', summary: refused.summary, ...(refused.data ? { data: refused.data } : {}) }
    }
    return { ok: true, deploy: (prepared as Extract<typeof prepared, { ok: true }>).deploy }
  }
  if (tool === 'toggle_ai_function') {
    if (typeof call.active !== 'boolean' && call.active !== 'true' && call.active !== 'false') {
      return { ok: false, code: 'INVALID_ARGUMENT', summary: 'active must be true or false: set_active switches a function on or off.' }
    }
    const fn = await functionNamed(projectId, call)
    if (!fn) return { ok: false, code: 'NOT_FOUND', summary: `There is no function "${String(call.functionId ?? call.name ?? '')}" in production.` }
    const on = call.active === true || call.active === 'true'
    if ((fn.status === 'active') === on) {
      return { ok: false, code: 'NOTHING_TO_CHANGE', summary: `Function ${fn.name} is already ${on ? 'on' : 'off'}.` }
    }
    return { ok: true }
  }
  if (tool === 'sync_column' || tool === 'generate_api') {
    const tables = tool === 'sync_column' ? [str(call, 'sourceTable'), str(call, 'targetTable')] : [str(call, 'tableName')]
    for (const t of tables) {
      if (!t) return { ok: false, code: 'INVALID_ARGUMENT', summary: `${tool} needs ${tool === 'sync_column' ? 'sourceTable and targetTable' : 'tableName'}.` }
      if (!(await productionHasTable(projectId, t))) {
        return { ok: false, code: 'TABLE_NOT_FOUND', summary: `There is no table "${t}" in production.` }
      }
    }
    return { ok: true }
  }
  return { ok: true }
}

export interface ParkedLiveChange {
  ok: boolean
  summary: string
  code?: string
  needsUser?: boolean
  data?: unknown
}

/** What an agent can do instead of waiting: the branch form of the same change, where there is one. */
function branchAlternative(tool: string): string | null {
  switch (tool) {
    case 'set_rls': return 'set_rls with the same arguments and a "branchId" stages the rules on a preview branch instead'
    case 'add_rls': return 'set_rls with the rules written out and a "branchId" stages them on a preview branch instead'
    case 'deploy_function_code':
      return 'functions { "action": "deploy_code" } with the same arguments and a "branchId" stages the code on a preview branch instead'
    case 'generate_function':
      return 'writing the code and sending functions { "action": "deploy_code", …, "branchId" } stages it on a preview branch instead'
    default: return null
  }
}

/**
 * Park one such call for a person, with its exact arguments, and answer the
 * agent: what waits, the request to poll, and the branch that would carry it
 * instead. Nothing on production changes.
 */
export async function parkLiveChange(
  ctx: { projectId: string; userId?: string; apiKeyId?: string | null },
  tool: string,
  args: Record<string, unknown>,
): Promise<ParkedLiveChange> {
  const call = withoutPins(args)
  // A person should not be asked to approve what cannot happen.
  const checked = await checkLiveChange(ctx.projectId, tool, call, ctx.userId)
  if (!checked.ok) {
    const refused = checked as Extract<LiveChangeCheck, { ok: false }>
    return {
      ok: false,
      code: refused.code,
      summary: `${refused.summary} Nothing was queued for approval.`,
      ...(refused.data ? { data: refused.data } : {}),
    }
  }
  const deploy = (checked as Extract<LiveChangeCheck, { ok: true }>).deploy
  const card = await liveChangeRequest(ctx.projectId, tool, call, { userId: ctx.userId, deploy })
  const { AWAITING_APPROVAL } = await import('./protection')
  try {
    const { createApprovalRequest } = await import('@/lib/mcp/approvals')
    const row = await createApprovalRequest({
      projectId: ctx.projectId,
      userId: ctx.userId ?? '',
      ...(ctx.apiKeyId ? { apiKeyId: ctx.apiKeyId } : {}),
      message: '',
      // Approving it runs one governed change, which the change history can restore.
      danger: { tool, target: card.target, rowCount: null, reversible: true },
      toolArgs: { ...call },
      liveChange: card,
    })
    const alternative = branchAlternative(tool)
    return {
      ok: true,
      needsUser: true,
      code: AWAITING_APPROVAL,
      summary:
        `${card.target} waits for a person: this project's production is protected. It is in the approval queue on ` +
        `the project's Autonomy page as request "${row.id}", exactly as sent, and nothing has changed yet. Tell your ` +
        `human it is waiting, then poll check_approval with { "id": "${row.id}" } every 15-30s until it is executed, ` +
        `rejected, failed or expired (24h).` +
        (alternative
          ? ` To test it before production: ${alternative}, and the branch's merge, which a person approves, brings ` +
            `it to production with the schema.`
          : ''),
      data: {
        awaitingApproval: true,
        approval: { id: row.id, status: 'pending', poll: `check_approval with { "id": "${row.id}" }` },
        ...(alternative ? { branchAlternative: alternative } : {}),
      },
    }
  } catch (err) {
    const { RequestRefusedError } = await import('@/lib/mcp/approvals')
    if (err instanceof RequestRefusedError) return { ok: false, code: err.code, summary: `${err.message} Nothing was queued and nothing changed.` }
    return {
      ok: false,
      code: 'APPROVAL_FAILED',
      summary: `${err instanceof Error ? err.message : 'Could not create the approval request.'} Nothing was changed and nothing waits; send the call again.`,
    }
  }
}

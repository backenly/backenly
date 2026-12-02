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
import { scheduleToCron } from '@/lib/services/cron-expression'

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

// ── The arguments a card is built from, as the call that runs reads them ─────
//
// A card used to read an argument only when it was a string, while the
// executor turned any value into one: `functions create` with
// `trigger: ["on_signup"]` showed "(http)" on its card and, approved, created
// an on_signup function. Nothing checks a call's argument types on the way in,
// so every argument a parked call's card or run reads is checked here, on
// every door that parks one (checkLiveChange), and a call carrying any other
// kind is refused, before anyone is asked. Where the executor normalises a
// value (a function's name, a trigger's case, a sync's compute), the card shows
// it as normalised, and a value the executor would refuse or quietly replace
// is refused here too.

/** What kind each argument a parked call's card or run reads must be: absent or null, or this. */
type ArgumentKind = 'text' | 'rule' | 'rules' | 'texts' | 'switch'

const ARGUMENT_KINDS: Record<string, Record<string, ArgumentKind>> = {
  set_rls: { tableName: 'text', select: 'rule', insert: 'rule', update: 'rule', delete: 'rule', role: 'text', branchId: 'text' },
  add_rls: {
    tableName: 'text', policy: 'text', using: 'text', withCheck: 'text', commands: 'rules', partyColumns: 'texts', via: 'text',
    branchId: 'text',
  },
  deploy_function_code: { name: 'text', trigger: 'text', table: 'text', method: 'text', code: 'text', columns: 'texts', branchId: 'text' },
  generate_function: { name: 'text', description: 'text', trigger: 'text', table: 'text', method: 'text', branchId: 'text' },
  create_cron_job: { description: 'text', schedule: 'text', branchId: 'text' },
  toggle_ai_function: { functionId: 'text', name: 'text', active: 'switch' },
  sync_column: { sourceTable: 'text', targetTable: 'text', targetColumn: 'text', via: 'text', compute: 'text', sourceColumn: 'text' },
  generate_api: { tableName: 'text' },
  // Not parked by checkLiveChange: a delete waits as a destructive call does,
  // and its request names the function it deletes (functionToDelete).
  delete_ai_function: { functionId: 'text', name: 'text' },
  delete_cron_job: { jobId: 'text', name: 'text' },
}

function kindOf(v: unknown): string {
  if (Array.isArray(v)) return 'a list'
  if (typeof v === 'object') return 'an object'
  return `a ${typeof v}`
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Why one argument is not of its kind, or null when it is (or is absent). */
function wrongKind(key: string, v: unknown, kind: ArgumentKind): string | null {
  if (v === undefined || v === null) return null
  switch (kind) {
    case 'text':
      return typeof v === 'string' ? null : `${key} must be a string, not ${kindOf(v)}`
    case 'switch':
      return typeof v === 'boolean' || v === 'true' || v === 'false' ? null : `${key} must be true or false, not ${kindOf(v)}`
    case 'texts':
      return Array.isArray(v) && v.every((x) => typeof x === 'string') ? null : `${key} must be a list of strings`
    case 'rule': {
      if (typeof v === 'string') return null
      if (!isPlainObject(v)) return `${key} must be a predicate string or { using, check }, not ${kindOf(v)}`
      for (const clause of ['using', 'check'] as const) {
        const c = v[clause]
        if (c !== undefined && c !== null && typeof c !== 'string') return `${key}.${clause} must be a string, not ${kindOf(c)}`
      }
      return null
    }
    case 'rules': {
      if (!isPlainObject(v)) return `${key} must be an object of rules by command, not ${kindOf(v)}`
      for (const [command, rule] of Object.entries(v)) {
        const wrong = wrongKind(`${key}.${command}`, rule, 'rule')
        if (wrong) return wrong
      }
      return null
    }
  }
  return null
}

/**
 * Why a parked call's arguments are not of the kinds its card and its run
 * both read them as, or null when they are. Refused as INVALID_ARGUMENT.
 */
export function refusedArgumentKinds(tool: string, args: Record<string, unknown>): string | null {
  const kinds = ARGUMENT_KINDS[tool]
  if (!kinds) return null
  for (const [key, kind] of Object.entries(kinds)) {
    const wrong = wrongKind(key, args[key], kind)
    if (wrong) return `${wrong}: the card a person approves and the call that runs must read it the same way.`
  }
  return null
}

/** The triggers generate_function maps (lib/ai/brain/tools.ts TOOL_TO_ACTION.generate_function). */
const FUNCTION_TRIGGERS = ['on_signup', 'on_insert', 'on_update', 'on_delete', 'http', 'manual']
const ROW_TRIGGERS = new Set(['on_insert', 'on_update', 'on_delete'])
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
/** Names lib/ai/function-generator.ts replaces with one made from the description. */
const PROMPT_LIKE_NAMES = [/^describe[_-]ai[_-]function/i, /[_-]trigger[_-]type$/i, /^generate[_-]function[_-]/i, /^ai[_-]function[_-]prompt/i]
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/** A functions create as it runs: the name, trigger, table and method the executor uses. */
export type FunctionCreateAsRun =
  | { ok: true; name: string; trigger: string; table: string | null; method: string | null; description: string }
  | { ok: false; summary: string }

/**
 * generate_function's arguments as the call that runs uses them, or why it
 * would be refused or would run as something else. The mapper lower-cases the
 * trigger as sent and maps anything it does not know to manual; an http
 * function's name becomes kebab-case (lib/ai/function-generator.ts) and any
 * other's snake-case (lib/ai/minimal-executor.ts executeCreateAiFunction).
 */
export function functionCreateAsRun(args: Record<string, unknown>): FunctionCreateAsRun {
  const rawTrigger = typeof args.trigger === 'string' && args.trigger !== '' ? args.trigger : 'http'
  const trigger = rawTrigger.toLowerCase()
  if (!FUNCTION_TRIGGERS.includes(trigger)) {
    return { ok: false, summary: `trigger "${rawTrigger}" is not one of ${FUNCTION_TRIGGERS.join(', ')}.` }
  }
  const description = typeof args.description === 'string' ? args.description : ''
  if (description.trim().length < 12) {
    return { ok: false, summary: 'description must say, in at least 12 characters, what the function does and the tables it touches.' }
  }
  const rawName = typeof args.name === 'string' ? args.name : ''
  if (!rawName.trim()) return { ok: false, summary: 'name is required: the name the function is created with, such as "send-welcome-email".' }
  let name: string
  let method: string | null = null
  if (trigger === 'http') {
    if (PROMPT_LIKE_NAMES.some((p) => p.test(rawName))) {
      return { ok: false, summary: `name "${rawName}" reads as an instruction, so the function would be named from its description instead. Send the name it should have.` }
    }
    name = rawName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    const rawMethod = typeof args.method === 'string' && args.method !== '' ? args.method : 'POST'
    method = rawMethod.toUpperCase()
    if (!HTTP_METHODS.includes(method)) return { ok: false, summary: `method "${rawMethod}" is not one of ${HTTP_METHODS.join(', ')}.` }
  } else {
    name = rawName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/__+/g, '_').replace(/^[_-]|[_-]$/g, '').slice(0, 50)
  }
  if (!name) return { ok: false, summary: `name "${rawName}" has no letters or digits to name a function with.` }
  let table: string | null = null
  if (ROW_TRIGGERS.has(trigger)) {
    table = typeof args.table === 'string' ? args.table : ''
    if (!IDENTIFIER.test(table)) {
      return {
        ok: false,
        summary: `trigger "${trigger}" needs table: the name of the table whose rows fire it, exactly as it is named${table ? `, not "${table}"` : ''}.`,
      }
    }
  }
  return { ok: true, name, trigger, table, method, description }
}

/** A functions schedule's schedule as it runs: what was sent, and the cron expression Backenly runs it on. */
export function scheduleAsRun(args: Record<string, unknown>): { ok: true; schedule: string; cron: string } | { ok: false; summary: string } {
  const schedule = typeof args.schedule === 'string' ? args.schedule : ''
  if (!schedule.trim()) return { ok: false, summary: 'schedule is required: "every 15 minutes", "every day at 9am" or a five-field cron expression.' }
  const cron = scheduleToCron(schedule)
  if (!cron) {
    return {
      ok: false,
      summary:
        `schedule "${schedule}" is not one Backenly understands, so approving it would create nothing. Send a five-field ` +
        'cron expression ("0 2 * * *" for 02:00 UTC daily) or a phrase like "every 10 minutes" or "every weekday at 8am".',
    }
  }
  return { ok: true, schedule, cron }
}

/** A sync_column as it runs (lib/ai/minimal-executor.ts executeSyncColumn): each name trimmed, the compute lower-cased. */
export function syncAsRun(args: Record<string, unknown>) {
  const t = (k: string) => (typeof args[k] === 'string' ? (args[k] as string).trim() : '')
  return {
    sourceTable: t('sourceTable'),
    targetTable: t('targetTable'),
    targetColumn: t('targetColumn'),
    via: t('via'),
    compute: t('compute').toLowerCase(),
    sourceColumn: t('sourceColumn') || undefined,
  }
}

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
    // As the executor reads them: checkLiveChange refused any it would not take.
    const sync = syncAsRun(args)
    const source = sync.sourceTable || 'a table'
    const target = sync.targetTable || 'a table'
    const column = sync.targetColumn || 'a column'
    const via = sync.via || 'a column'
    const compute = sync.compute || 'latest'
    const of = sync.sourceColumn ?? null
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
    const { endpointLine, endpointPins, planDomainEndpoints, registryHasTable } = await import('@/lib/services/domain-endpoints')
    const planned = await planDomainEndpoints(projectId, str(args, 'tableName') ?? '')
    // A table production has that Backenly's list of the project's tables does
    // not (the end-user users table, one made in SQL) is added to the list
    // first, and nothing else about it changes (lib/ai/minimal-executor.ts
    // executeGenerateAPI): it is not created again, and gets no rule or trigger.
    const unlisted = !(await registryHasTable(projectId, str(args, 'tableName') ?? ''))
    const changes = planned.filter((p) => p.effect === 'create' || p.effect === 'refresh')
    const taken = planned.filter((p) => p.effect === 'taken')
    const refreshed = changes.filter((p) => p.effect === 'refresh')
    return {
      target: `Register the endpoints Backenly generates for ${table} in production`,
      prose:
        `${WHY} These are functions Backenly writes for a ${table} table, served at /fn/<name>; approving registers ` +
        `exactly the code listed, which the Review Queue shows. ` +
        // A function Backenly's model wrote for an agent's functions create is
        // stored as a generated endpoint is, so a rewrite is said as a rewrite
        // of whatever runs now, with that code shown too.
        (refreshed.length
          ? `${refreshed.map((p) => p.name).join(', ')} ${refreshed.length === 1 ? 'exists' : 'exist'} with the name and ` +
            `route Backenly generates, and ${refreshed.length === 1 ? 'its code is' : 'their code is'} replaced: the code ` +
            `${refreshed.length === 1 ? 'it runs' : 'they run'} now is shown beside the new code, since Backenly cannot ` +
            `tell an endpoint it generated from a function its model wrote under the same name and route. `
          : '') +
        (taken.length
          ? `${taken.map((t) => t.name).join(', ')} ${taken.length === 1 ? 'is a function' : 'are functions'} of the project's own and ` +
            `${taken.length === 1 ? 'keeps its' : 'keep their'} code. `
          : '') +
        `If the code generated for ${table}, or the code it replaces, differs by then, nothing is registered and the ` +
        `request fails, to be asked for again.` +
        (unlisted
          ? ` ${table} is not yet in Backenly's list of this project's tables: approving adds it there, and changes ` +
            `nothing else about the table (no rule, trigger or column).`
          : ''),
      lines: changes.map((p) => endpointLine(p)),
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
    // The schedule as sent and the cron expression it runs on: a phrase
    // Backenly does not understand was refused before this card (checkLiveChange).
    const run = scheduleAsRun(args)
    const schedule = run.ok
      ? `${(run as { schedule: string }).schedule}, cron "${(run as { cron: string }).cron}" UTC`
      : str(args, 'schedule') ?? 'a schedule'
    return {
      target: `Schedule a job in production (${schedule}), its code written by Backenly's model`,
      prose:
        `${WHY} The code is not written yet, so it cannot be shown: approving has Backenly's model write it from the ` +
        `agent's description, shown whole below, which draws AI credits, and schedules it.`,
      lines: [`scheduled job, ${schedule}: code written by Backenly's model from the description below`],
      given,
    }
  }

  // generate_function, as it runs: the name the executor gives the function,
  // the trigger the mapper maps, the table only for a row trigger, and the
  // method only for http. A call that would be refused or would run as
  // something else was refused before this card (checkLiveChange).
  const run = functionCreateAsRun(args)
  const asRun = run.ok ? (run as Extract<FunctionCreateAsRun, { ok: true }>) : null
  const name = asRun?.name ?? str(args, 'name') ?? 'a function'
  const trigger = asRun?.trigger ?? str(args, 'trigger') ?? 'http'
  const on = asRun ? asRun.table : str(args, 'table')
  const method = asRun ? asRun.method : trigger === 'http' ? (str(args, 'method') ?? 'POST').toUpperCase() : null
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

/** The function or scheduled job a delete removes, as the executor finds it, or why the call is refused. */
export type FunctionDeleteTarget =
  | { ok: true; id: string; name: string; idKey: 'functionId' | 'jobId' }
  | { ok: false; code: string; summary: string }

/**
 * The function a delete_ai_function, or the scheduled job a delete_cron_job,
 * removes: found as the executor finds it (lib/ai/minimal-executor.ts
 * findAiFunctionForAction), by its id first and only then by its name. The
 * card used to name a function by `name`, never by `functionId`, while the
 * executor deleted by `functionId`: a call naming one function by id and
 * another by name showed the second and deleted the first, and a delete by id
 * alone showed `unknown`. A call whose id and name name different functions,
 * one that names neither, and one with an argument of another kind are
 * refused, as is one naming a function that is not there or a name more than
 * one function answers to.
 */
export async function functionToDelete(
  projectId: string,
  tool: 'delete_ai_function' | 'delete_cron_job',
  args: Record<string, unknown>,
): Promise<FunctionDeleteTarget> {
  const wrong = refusedArgumentKinds(tool, args)
  if (wrong) return { ok: false, code: 'INVALID_ARGUMENT', summary: wrong }
  const idKey = tool === 'delete_cron_job' ? 'jobId' as const : 'functionId' as const
  const what = tool === 'delete_cron_job' ? 'scheduled job' : 'function'
  const where = tool === 'delete_cron_job' ? { triggerType: 'cron' } : {}
  const id = typeof args[idKey] === 'string' && args[idKey] ? (args[idKey] as string) : null
  const name = typeof args.name === 'string' && args.name.trim() ? args.name : null
  const { prisma } = await import('@/lib/db/prisma')
  const { resolveFunctionByName } = await import('@/lib/services/ai-functions/names')
  if (id) {
    const byId = await prisma.aiFunction.findFirst({ where: { ...where, id, projectId }, select: { id: true, name: true } })
    if (!byId) return { ok: false, code: 'NOT_FOUND', summary: `There is no ${what} with ${idKey} "${id}" in this project.` }
    if (name) {
      const byName = await resolveFunctionByName(projectId, name, where)
      if (!byName || !('fn' in byName) || byName.fn.id !== byId.id) {
        const named = !byName
          ? `names no ${what}`
          : 'ambiguous' in byName
            ? `answers to more than one ${what} (${byName.ambiguous.join(', ')})`
            : `is the ${what} ${byName.fn.name}`
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          summary:
            `${idKey} "${id}" is the ${what} ${byId.name}, but name "${name}" ${named}. The delete removes the ${what} ` +
            `its ${idKey} names, so a card naming it by its name would not be what runs. Send one of them.`,
        }
      }
    }
    return { ok: true, id: byId.id, name: byId.name, idKey }
  }
  if (!name) return { ok: false, code: 'INVALID_ARGUMENT', summary: `Name the ${what} to delete, by ${idKey} or by name.` }
  const byName = await resolveFunctionByName(projectId, name, where)
  if (!byName) return { ok: false, code: 'NOT_FOUND', summary: `There is no ${what} named "${name}" in this project.` }
  if ('ambiguous' in byName) {
    return {
      ok: false,
      code: 'AMBIGUOUS_NAME',
      summary: `More than one ${what} answers to "${name}" (${byName.ambiguous.join(', ')}). Name it by ${idKey}.`,
    }
  }
  return { ok: true, id: byName.fn.id, name: byName.fn.name, idKey }
}

/** What a delete's card names: the function or scheduled job it removes. */
export function functionDeleteTarget(tool: 'delete_ai_function' | 'delete_cron_job', found: Extract<FunctionDeleteTarget, { ok: true }>): string {
  return `${tool === 'delete_cron_job' ? 'the scheduled job' : 'the function'} \`${found.name}\``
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
  // Every argument its card or its run reads, of the kind both read it as.
  const wrong = refusedArgumentKinds(tool, call)
  if (wrong) return { ok: false, code: 'INVALID_ARGUMENT', summary: wrong }
  if (tool === 'generate_function') return checkFunctionCreate(projectId, call)
  if (tool === 'create_cron_job') {
    const run = scheduleAsRun(call)
    if (!run.ok) return { ok: false, code: 'INVALID_ARGUMENT', summary: (run as { summary: string }).summary }
    const description = typeof call.description === 'string' ? call.description : ''
    const { isPlaceholderDescription } = await import('@/lib/ai/function-validation')
    if (!description.trim() || isPlaceholderDescription(description)) {
      return { ok: false, code: 'INVALID_ARGUMENT', summary: "description must say what the job does: Backenly's model writes its code from it." }
    }
    return { ok: true }
  }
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
    if (tool === 'sync_column') {
      // Every name a column of its table, a compute Backenly has, a
      // sourceColumn exactly when the compute takes one: what the trigger is
      // built from, checked as the executor checks it before any DDL.
      const { checkDerivedColumn } = await import('@/lib/services/derived-columns')
      const sync = syncAsRun(call)
      const checked = await checkDerivedColumn(projectId, { ...sync, compute: sync.compute as import('@/lib/services/derived-columns').DerivedCompute })
      if (!checked.ok) return { ok: false, code: 'INVALID_ARGUMENT', summary: (checked as { message: string }).message }
    }
    return { ok: true }
  }
  return { ok: true }
}

/**
 * Refuse now a functions create that approving would refuse, or run as
 * something its card did not say: an unknown trigger or method, a name with
 * nothing to name a function with or one that reads as an instruction, a row
 * trigger's table production does not have, a description too thin to write
 * code from, or a name a function already has (an agent's create never
 * replaces one).
 */
async function checkFunctionCreate(projectId: string, call: Record<string, unknown>): Promise<LiveChangeCheck> {
  const run = functionCreateAsRun(call)
  if (!run.ok) return { ok: false, code: 'INVALID_ARGUMENT', summary: (run as { summary: string }).summary }
  const asRun = run as Extract<FunctionCreateAsRun, { ok: true }>
  const { isPlaceholderDescription } = await import('@/lib/ai/function-validation')
  if (isPlaceholderDescription(asRun.description)) {
    return { ok: false, code: 'INVALID_ARGUMENT', summary: 'description is a placeholder: say what the function does and the tables it touches.' }
  }
  if (asRun.table && !(await productionHasTable(projectId, asRun.table))) {
    return {
      ok: false,
      code: 'TABLE_NOT_FOUND',
      summary: `There is no table "${asRun.table}" in production, so a ${asRun.trigger} function on it would never run.`,
    }
  }
  const { resolveFunctionByName } = await import('@/lib/services/ai-functions/names')
  const taken = await resolveFunctionByName(projectId, asRun.name)
  if (taken) {
    return {
      ok: false,
      code: 'ALREADY_EXISTS',
      summary:
        `A function named ${'fn' in taken ? taken.fn.name : asRun.name} already exists, and an agent's create never replaces ` +
        'one. Pick another name, or replace its code with functions { "action": "deploy_code" }.',
    }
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

/**
 * A change to production's access rules or function code that an agent asked
 * for on a protected production, as a person is asked to approve it.
 *
 * set_rls, add_rls, deploy_code and generate_function used to change a
 * protected production directly: only the schema waited for a person (field
 * report P3). create_cron_job (functions schedule) writes function code the
 * same way generate_function does. An agent's call to one of them without a
 * branch now waits (./protection.ts liveChangeWaits), whichever door it came
 * through: the MCP tool route's typed call and the brain's dispatcher park it
 * here, and backend_chat's loop hands it to the approval queue as a stopped
 * call (lib/mcp/chat-turn.ts), which builds the same card and makes the same
 * checks (lib/mcp/approvals.ts).
 *
 * The request pins the exact call, and its card is built from that call, not
 * from anything an agent wrote: every rule with its USING and WITH CHECK as
 * sent, or the code's sha256 and size. Approving runs that call verbatim
 * (runApprovedCall), as one governed change under the person's name. Rules for
 * a table production does not have or that the installer would refuse, and
 * code the runtime would refuse, are refused now, before anyone is asked
 * (checkLiveChange).
 */

import type { PreparedDeploy } from '@/lib/services/ai-functions/agent-actions'
import type { StepShown } from './staged-steps'

/** Backenly's words for one parked change: its title, why it waits, and the lines it applies. */
export interface LiveChangeCard {
  target: string
  prose: string
  /** Set as code on the card, in order; empty when there is nothing to list. */
  lines: string[]
}

const WHY =
  'This project\'s production is protected, so a change to who can read and write its rows, or to the code its ' +
  'functions run, waits for a person.'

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
    // A named template: Backenly writes its rules from the table when it runs.
    // What the table implies now is said, and it is said that it is read again.
    const policy = str(args, 'policy') ?? 'auto'
    const via = str(args, 'via')
    const parties = Array.isArray(args.partyColumns) ? (args.partyColumns as unknown[]).map(String) : []
    let now = ''
    if (params.template === 'auto') {
      const { inferRlsPlan } = await import('@/lib/services/rls-ownership')
      const plan = await inferRlsPlan(projectId, str(args, 'tableName') ?? '').catch(() => null)
      if (plan && plan.kind !== 'undecidable') now = ` On ${table} as it is now, auto is the ${plan.template} template: ${plan.reason}`
    }
    return {
      target: `Set row security on ${table} in production from the ${policy} template`,
      prose:
        `${WHY} Backenly writes the ${policy} template's rules for production's ${table} when this is approved, from ` +
        `the table's columns and keys then${via ? `, owned through ${via}` : ''}${parties.length ? `, shared by ${parties.join(', ')}` : ''}.` +
        now,
      lines: [],
    }
  }

  if (tool === 'deploy_function_code') {
    const { codeDigest } = await import('./staged-steps')
    const code = typeof args.code === 'string' ? args.code : ''
    let d: PreparedDeploy | null = opts.deploy ?? null
    if (!d) {
      const { prepareFunctionDeploy } = await import('@/lib/services/ai-functions/agent-actions')
      const prepared = await prepareFunctionDeploy({ userId: opts.userId, projectId }, args).catch(() => null)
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
        `Staged on a preview branch instead (deploy_code with a branchId), it would reach production with the branch's merge.`,
      lines: stepLines({ shown }),
    }
  }

  const description = `“${(str(args, 'description') ?? '').slice(0, 600)}”`
  if (tool === 'create_cron_job') {
    const schedule = str(args, 'schedule') ?? 'a schedule'
    return {
      target: `Schedule a job in production (${schedule}), its code written by Backenly's model`,
      prose:
        `${WHY} The code is not written yet, so it cannot be shown: approving has Backenly's model write it from the ` +
        `agent's description, which draws AI credits, and schedules it. The description: ${description}.`,
      lines: [],
    }
  }

  // generate_function: the code does not exist yet.
  const name = str(args, 'name') ?? 'a function'
  const trigger = str(args, 'trigger') ?? 'http'
  const on = str(args, 'table')
  return {
    target: `Create function ${name} in production (${trigger}${on ? ` on ${on}` : ''}), its code written by Backenly's model`,
    prose:
      `${WHY} The code is not written yet, so it cannot be shown: approving has Backenly's model write it from the ` +
      `agent's description, which draws AI credits, and creates the function with it. The description: ` +
      `${description}. Code an agent writes itself can be read before it runs: ` +
      `deploy_code with a branchId stages it for a branch's merge.`,
    lines: [],
  }
}

/** The card's text: Backenly's words, any words of the agent's, then the lines it applies. */
export function liveChangeMessage(card: LiveChangeCard, agentWrote?: string): string {
  const quoted = agentWrote && agentWrote.trim() ? ` The agent wrote: “${agentWrote.trim().slice(0, 600)}”.` : ''
  const lines = card.lines.length
    ? ` These will be applied to production, in order:\n${card.lines.map((l) => `  ${l}`).join('\n')}`
    : ''
  return `Requested by an agent: ${card.target}. ${card.prose}${quoted}${lines}`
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
  const { workspaceRawClient } = await import('@/lib/data-plane/regional')
  const { workspaceSchemaName } = await import('@/lib/security/workspace-schema')
  const db = await workspaceRawClient(projectId)
  const there = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM information_schema.tables
     WHERE table_schema = ${workspaceSchemaName(projectId)} AND table_name = ${table} AND table_type = 'BASE TABLE'`
  if (!there[0]?.n) {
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
    // template the installer does not have, or an `auto` that cannot tell who
    // owns a row, would be refused when approved, so they are refused now.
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
    if (params.template === 'auto') {
      const { inferRlsPlan } = await import('@/lib/services/rls-ownership')
      const plan = await inferRlsPlan(projectId, table)
      if (plan.kind === 'undecidable') return { code: 'RLS_NOT_APPLIED', summary: `Backenly cannot tell who owns a row of "${table}": ${plan.reason}` }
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

/** Whether a parked change could happen, checked before anyone is asked. */
export type LiveChangeCheck =
  | { ok: true; deploy?: PreparedDeploy }
  | { ok: false; code: string; summary: string; data?: unknown }

/**
 * Refuse now what a person could not usefully approve: rules for a table
 * production does not have or that the installer refuses, and code the
 * runtime refuses (with deploy_code's checked deploy, for its card). A call
 * whose code Backenly's model writes later is not checked here: it is checked
 * as it always is when it runs.
 */
export async function checkLiveChange(
  projectId: string,
  tool: string,
  args: Record<string, unknown>,
  userId?: string,
): Promise<LiveChangeCheck> {
  if (tool === 'set_rls' || tool === 'add_rls') {
    const refused = await refusedRules(projectId, tool, args)
    return refused ? { ok: false, ...refused } : { ok: true }
  }
  if (tool === 'deploy_function_code') {
    const { prepareFunctionDeploy } = await import('@/lib/services/ai-functions/agent-actions')
    const prepared = await prepareFunctionDeploy({ userId, projectId }, args)
    if (!prepared.ok) {
      const refused = (prepared as Extract<typeof prepared, { ok: false }>).refused
      return { ok: false, code: refused.code ?? 'INVALID_ARGUMENT', summary: refused.summary, ...(refused.data ? { data: refused.data } : {}) }
    }
    return { ok: true, deploy: (prepared as Extract<typeof prepared, { ok: true }>).deploy }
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
  // A person should not be asked to approve what cannot happen.
  const checked = await checkLiveChange(ctx.projectId, tool, args, ctx.userId)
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
  const card = await liveChangeRequest(ctx.projectId, tool, args, { userId: ctx.userId, deploy })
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
      toolArgs: { ...args },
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

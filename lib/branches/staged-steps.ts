/**
 * Row security and function code staged on a preview branch, and their replay
 * when the branch merges.
 *
 * A branch held schema only (./migrate.ts). set_rls and deploy_code had no
 * branch form, so on a protected production the two things that decide who
 * can do what changed production directly, while the schema waited for a
 * person, and a merge could bring a new table live with its default rules
 * while the agent's own rules and functions could not ride along (field
 * report P3). Both stage here now:
 *
 *   set_rls { …, branchId }   installed on the BRANCH's table by the installer
 *       production uses (lib/services/workspace-rls.ts), through the executor's
 *       own validation (executeBranchSchemaAction), read back from the branch's
 *       pg_policies, and logged. The branch's preview endpoint enforces it, so
 *       who can read what is tested before the merge. backend_chat's set_rls
 *       and add_rls on a protected production stage on its turn's branch the
 *       same way (./build-branch.ts).
 *   functions { action: "deploy_code", …, branchId }   checked exactly as a
 *       deploy to production is (prepareFunctionDeploy: the runtime that will
 *       run the code, its size, credentials written into it, the trigger's
 *       table, which may exist only on the branch so far), and logged. It is
 *       not deployed: functions do not run on a branch, and /fn with a branch
 *       key stays BRANCH_SURFACE_UNAVAILABLE (./key-scope.ts).
 *
 * Each step keeps the exact call the merge replays, what the merge's approval
 * card lists for it, the digest an approved merge is pinned to, and who staged
 * it: the person on whose authority, and the agent's key when an agent did.
 *
 * A step also keeps what production had when it was staged: the code
 * production's function of that name ran, and the rules production's table
 * had (sha256 of its policies and whether row security was on). A merge is
 * refused while either has changed since (functionConflicts, rlsConflicts): a
 * person who tightened production's rules after an agent staged looser ones
 * would otherwise have them reverted by the merge, unread. A named template
 * keeps the plan it resolved to on the branch (templatePlanDigest), and the
 * merge installs it on production only if production's table resolves to the
 * same plan: what runs is what the card listed, or the merge fails before
 * installing anything of it.
 *
 * ── The merge ───────────────────────────────────────────────────────────────
 *
 * replayStepsOntoMain runs inside the merge's one governed change, after the
 * branch's schema statements: row security first, then functions, each in the
 * order staged, stopping at the first that fails. Both go through the
 * dispatcher without the agent flag, the path an approved call takes, so the
 * protected-production gate does not apply to them (./protection.ts). The
 * change's checkpoint covers both: policies are in the catalog it reads, and
 * function code is one of the resources it records
 * (lib/changes/resources/functions.ts), so a merge that stops part-way or
 * fails verification is recovered as one change, functions included.
 */

import { createHash } from 'crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import type { LivePolicyRow } from '@/lib/services/workspace-rls'

export type StepKind = 'rls' | 'function'

/** The tools a branch stages, and the kind of step each one is. */
export const STAGED_TOOLS: Readonly<Record<string, StepKind>> = {
  set_rls: 'rls',
  add_rls: 'rls',
  deploy_function_code: 'function',
}

/** The kind of step `tool` stages as, or null when it has no branch form. Own keys only: never "toString". */
export function stepKindOf(tool: string): StepKind | null {
  return Object.prototype.hasOwnProperty.call(STAGED_TOOLS, tool) ? STAGED_TOOLS[tool] : null
}

/** SET_PERMISSION's names for a rule written for signed-out callers (lib/ai/minimal-executor.ts). */
const SIGNED_OUT_ROLES = new Set(['anon', 'anonymous', 'public'])

/**
 * Who a set_rls rule is written for, as a card says it: "anon" for every name
 * SET_PERMISSION takes for signed-out callers, nothing for the default.
 */
export function ruleRole(role: unknown): 'anon' | undefined {
  return typeof role === 'string' && SIGNED_OUT_ROLES.has(role.trim().toLowerCase()) ? 'anon' : undefined
}

/** The four commands, in the order a card lists them. */
const COMMANDS = ['select', 'insert', 'update', 'delete'] as const

/** What the merge's card lists for a row-security step. */
export interface RlsShown {
  kind: 'rls'
  table: string
  /** add_rls: the template, resolved against production's table when the merge replays it. */
  template?: string
  /**
   * set_rls: each command it names, its USING and WITH CHECK exactly as sent.
   * add_rls: each policy as the template installed it on the branch.
   */
  rules: Array<{ command: string; using: string | null; check: string | null }>
  /** set_rls `anon`: the rule is written for signed-out callers. */
  role?: string
  /** add_rls: the template turned row security off on the branch's table (all_access). */
  rlsOff?: boolean
  /**
   * add_rls: the digest of the plan the template resolved to on the branch
   * (lib/services/workspace-rls.ts templatePlanDigest). The merge installs the
   * template on production pinned to it, so production's table must resolve
   * to the same plan, or nothing of it is installed.
   */
  planSha256?: string
  /**
   * sha256 of production's rules on the table when the step was staged: its
   * policies, and whether row security was on and forced. A merge is refused
   * while they differ (rlsConflicts).
   */
  productionRulesSha256?: string
}

/** What the merge's card lists for a function step. Never the code itself. */
export interface FunctionShown {
  kind: 'function'
  name: string
  trigger: string
  table: string | null
  method: string | null
  columns: string[] | null
  codeSha256: string
  codeBytes: number
  /** Production had a function of this name when it was staged: the merge replaces its code. */
  replaces: boolean
  /**
   * sha256 of the code production's function of this name ran when the step
   * was staged, null when it had none. A merge is refused while production's
   * function is not that code any more (functionConflicts): the staged code
   * was written against it, and the card said what it replaces.
   */
  productionSha256?: string | null
}

export type StepShown = RlsShown | FunctionShown

export interface StagedStep {
  id: string
  seq: number
  kind: StepKind
  tool: string
  /** The exact call the merge replays. */
  args: Record<string, unknown>
  shown: StepShown
  digest: string
  stagedBy: string
  apiKeyId: string | null
  stagedAt: Date
}

/** A staged step as people and agents read it: everything but the exact call (a function's code). */
export interface StagedStepView {
  seq: number
  kind: StepKind
  tool: string
  shown: StepShown
  digest: string
  stagedBy: string
  apiKeyId: string | null
  stagedAt: string
  /** One short line: "row security on orders (SELECT, UPDATE)". */
  label: string
  /** The card's lines for it, one per rule or per function. */
  lines: string[]
}

export interface StageOutcome {
  ok: boolean
  summary: string
  code?: string
  data?: Record<string, unknown>
}

/** Who staged a step. */
export interface StagedBy {
  userId: string
  apiKeyId?: string | null
}

// ── Digests ─────────────────────────────────────────────────────────────────

/** JSON with its keys sorted, so equal calls digest equal however they were built. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/**
 * sha256 of a step's tool and exact arguments: what an approved merge is
 * pinned to. Computed again from the stored call when a merge runs, so a call
 * that differs from the one approved is refused, however it came to differ.
 */
export function stepDigest(tool: string, args: Record<string, unknown>): string {
  return createHash('sha256').update(canonical({ tool, args })).digest('hex')
}

/** sha256 of a function's code, as the deploy answer reports it (codeSha256). */
export function codeDigest(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex')
}

/**
 * sha256 of a table's rules on production now: its policies (name, command,
 * whether permissive, roles, USING and WITH CHECK as PostgreSQL holds them)
 * and whether row security is on and forced; for a table production does not
 * have, the digest of that. Not the policy the grants sync keeps for the
 * project's owner role (DIRECT_OWNER_POLICY): it decides nothing the branch's
 * rules do, and arriving on a table after a step was staged it refused the
 * merge. Read in the database holding the project's data.
 * Throws when the catalog cannot be read: an unreadable catalog is not "no
 * rules", so it never reads as unchanged.
 */
export async function productionRulesSha(projectId: string, table: string): Promise<string> {
  const { workspaceRawClient } = await import('@/lib/data-plane/regional')
  const { workspaceSchemaName } = await import('@/lib/security/workspace-schema')
  const db = await workspaceRawClient(projectId)
  const schema = workspaceSchemaName(projectId)
  const rel = await db.$queryRawUnsafe<Array<{ rls_on: boolean; rls_forced: boolean }>>(
    `SELECT c.relrowsecurity AS rls_on, c.relforcerowsecurity AS rls_forced
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
    schema,
    table,
  )
  const policies = await db.$queryRawUnsafe<Array<{
    name: string; cmd: string; permissive: string; roles: string[] | string | null; qual: string | null; with_check: string | null
  }>>(
    `SELECT policyname::text AS name, cmd::text AS cmd, permissive::text AS permissive, roles::text[] AS roles, qual, with_check
       FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY policyname`,
    schema,
    table,
  )
  const { isDirectOwnerPolicy } = await import('@/lib/changes/catalog')
  const state = {
    table: rel[0] ? { on: rel[0].rls_on, forced: rel[0].rls_forced } : null,
    policies: policies.filter((p) => !isDirectOwnerPolicy(p)).map((p) => ({
      name: p.name,
      cmd: p.cmd,
      permissive: p.permissive,
      roles: Array.isArray(p.roles) ? [...p.roles].sort() : String(p.roles ?? '').replace(/^\{|\}$/g, '').split(',').filter(Boolean).sort(),
      using: p.qual,
      check: p.with_check,
    })),
  }
  return createHash('sha256').update(canonical(state)).digest('hex')
}

/** The branch a call names to stage on, if any. */
export function branchIdOf(args: Record<string, unknown>): string | null {
  return typeof args.branchId === 'string' && args.branchId.trim() ? args.branchId.trim() : null
}

/**
 * The call a merge replays: the arguments as sent, without the branch they
 * were staged on and without the keys a host fills with null.
 */
function exactCall(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(([k, v]) => k !== 'branchId' && k !== 'projectId' && v !== null && v !== undefined),
  )
}

// ── Staging ─────────────────────────────────────────────────────────────────

/**
 * Stage `tool` with `args` on the active branch `branchId` of `projectId`:
 * apply it to the branch (row security) or check it (function code) exactly
 * as production would, and log it for the merge. Production is not touched.
 */
export async function stageOnBranch(
  projectId: string,
  branchId: string,
  tool: string,
  args: Record<string, unknown>,
  who: StagedBy,
): Promise<StageOutcome> {
  const kind = stepKindOf(tool)
  if (!kind) return { ok: false, code: 'NOT_STAGEABLE', summary: `${tool} has no preview-branch form. Nothing was staged.` }
  const branch = await prisma.workspaceBranch.findFirst({
    where: { id: branchId, projectId, status: 'active' },
    select: { id: true, name: true, schemaName: true, baseSnapshot: true },
  })
  if (!branch) {
    return {
      ok: false,
      code: 'BRANCH_NOT_FOUND',
      summary: 'No active preview branch with that id on this project. Nothing was staged. branch { "action": "list" } shows the active branches and their ids.',
    }
  }
  // A branch cut before Backenly recorded what a branch changes merges the
  // older additive way (lib/branches/engine.ts), which replays nothing logged.
  if (branch.baseSnapshot === null) {
    return {
      ok: false,
      code: 'BRANCH_TOO_OLD',
      summary:
        `Preview branch "${branch.name}" was cut before Backenly recorded what a branch changes, so its merge cannot ` +
        `carry row security or functions. Nothing was staged. Create a new branch with branch { "action": "create" } and stage it there.`,
    }
  }
  // A branch put to a person is not changed under them: its merge runs what
  // they approved and no more, so a step staged now would never run, or would
  // only make the approved merge stale (as backend_chat never builds on such a
  // branch, ./build-branch.ts).
  const { mergeAwaited } = await import('./build-branch')
  const awaited = await mergeAwaited(projectId, branch.id)
  if (awaited) {
    return {
      ok: false,
      code: 'MERGE_REQUESTED',
      summary:
        `Preview branch "${branch.name}" has a merge waiting for a person (request "${awaited.id}"), pinned to what it ` +
        `held when it was asked for, so nothing more is staged on it. Nothing was staged. Once that request is ` +
        `decided, stage this on a new branch, or ask for this branch's merge again if it was rejected.`,
    }
  }
  const call = exactCall(args)
  const ref = { id: branch.id, name: branch.name, schemaName: branch.schemaName }
  return kind === 'rls' ? stageRls(projectId, ref, tool, call, who) : stageFunction(projectId, ref, call, who)
}

interface BranchRef {
  id: string
  name: string
  schemaName: string
}

async function stageRls(
  projectId: string,
  branch: BranchRef,
  tool: string,
  call: Record<string, unknown>,
  who: StagedBy,
): Promise<StageOutcome> {
  const table = typeof call.tableName === 'string' ? call.tableName.trim() : ''
  if (!table) return { ok: false, code: 'INVALID_ARGUMENT', summary: `${tool} needs tableName. Nothing was staged.` }

  // The branch's own catalog, in the database holding the project's data.
  const { workspaceRawClient } = await import('@/lib/data-plane/regional')
  const db = await workspaceRawClient(projectId)
  const there = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM information_schema.tables
     WHERE table_schema = ${branch.schemaName} AND table_name = ${table} AND table_type = 'BASE TABLE'`
  if (!there[0]?.n) {
    return {
      ok: false,
      code: 'TABLE_NOT_FOUND',
      summary:
        `There is no table "${table}" on preview branch "${branch.name}", so nothing was staged. A table production ` +
        `created after the branch was cut is not on it: create the table on the branch with apply_migration { sql, branchId }, ` +
        `or cut a new branch.`,
    }
  }

  // Production's rules on the table now, which the merge requires unchanged.
  const productionRulesSha256 = await productionRulesSha(projectId, table)

  // A named template resolves against the table: the plan it resolves to on
  // the branch is recorded and the branch's install is pinned to it, so what
  // the card lists is what the template installed, and the merge installs on
  // production only that plan (replayStepsOntoMain).
  const { TOOL_TO_ACTION } = await import('@/lib/ai/brain/tools')
  const { executeBranchSchemaAction, setPermissionConfig } = await import('@/lib/ai/minimal-executor')
  let planSha256: string | undefined
  const mapped = TOOL_TO_ACTION[tool](call)
  if (tool === 'add_rls' && (mapped.params as { template?: string }).template !== 'custom') {
    const prepared = await setPermissionConfig(mapped.params, projectId, branch.schemaName)
    if (prepared.ok) {
      const { resolveTemplatePlan, templatePlanDigest } = await import('@/lib/services/workspace-rls')
      const config = (prepared as { config: import('@/lib/services/workspace-rls').PolicyConfig }).config
      const resolved = await resolveTemplatePlan(projectId, config, { schemaName: branch.schemaName })
      if (resolved.ok) planSha256 = templatePlanDigest((resolved as { plan: import('@/lib/services/workspace-rls').TemplatePlan }).plan)
    }
  }

  // The executor's validation and installer, into the branch's schema: what a
  // set_rls on production runs, read back from the branch's pg_policies.
  const result = await executeBranchSchemaAction(
    planSha256 ? TOOL_TO_ACTION[tool]({ ...call, approvedPolicyPlan: planSha256 }) : mapped,
    projectId,
    branch.schemaName,
  )
  if (!result.success) {
    return {
      ok: false,
      code: (result as { code?: string }).code ?? 'RLS_NOT_APPLIED',
      summary: `On preview branch "${branch.name}": ${result.message} Nothing was staged, and production is unchanged.`,
    }
  }

  const { readLivePolicies } = await import('@/lib/services/workspace-rls')
  const live = await readLivePolicies(projectId, branch.schemaName, table)
  const shown: RlsShown = {
    ...(await rlsShown(tool, call, table, live)),
    ...(tool === 'add_rls' && !(await rowSecurityOn(projectId, branch.schemaName, table)) ? { rlsOff: true } : {}),
    ...(planSha256 ? { planSha256 } : {}),
    productionRulesSha256,
  }
  const step = await recordStep(branch.id, { kind: 'rls', tool, call, shown, who })
  return {
    ok: true,
    summary:
      `On preview branch "${branch.name}": ${result.message}\n\n` +
      `Staged for the merge as step ${step.seq}: ${stepLabel(step)}. Production's rules are unchanged. A person's ` +
      `approval of the branch's merge (branch { "action": "merge", "branchId": "${branch.id}" }) replays exactly this ` +
      `on production. Test it now through the branch's preview endpoint, with an end user signed in on the branch.`,
    data: {
      onBranch: true,
      branch: { id: branch.id, name: branch.name },
      staged: { seq: step.seq, kind: step.kind, label: stepLabel(step), digest: step.digest },
      ...(result.data && typeof result.data === 'object' ? { result: result.data } : {}),
    },
  }
}

async function stageFunction(
  projectId: string,
  branch: BranchRef,
  call: Record<string, unknown>,
  who: StagedBy,
): Promise<StageOutcome> {
  // Every check a deploy to production makes, the trigger's table looked for on
  // the branch, where it may exist only so far. The merge checks it again,
  // against production, when it replays the deploy.
  const { prepareFunctionDeploy } = await import('@/lib/services/ai-functions/agent-actions')
  const prepared = await prepareFunctionDeploy({ userId: who.userId, projectId }, call, { tableSchema: branch.schemaName })
  if (!prepared.ok) {
    const refused = (prepared as Extract<typeof prepared, { ok: false }>).refused
    return {
      ...refused,
      summary: `${refused.summary} Nothing was staged on preview branch "${branch.name}".`,
    } as StageOutcome
  }
  const d = (prepared as Extract<typeof prepared, { ok: true }>).deploy
  const shown: FunctionShown = {
    kind: 'function',
    name: d.deployedName,
    trigger: d.trigger,
    table: d.table,
    method: d.method,
    columns: d.columns,
    codeSha256: codeDigest(d.code),
    codeBytes: d.bytes,
    replaces: !!d.existing,
    productionSha256: d.existing ? codeDigest(d.existing.generatedCode ?? '') : null,
  }
  const step = await recordStep(branch.id, { kind: 'function', tool: 'deploy_function_code', call, shown, who })
  return {
    ok: true,
    summary:
      `Staged on preview branch "${branch.name}" as step ${step.seq}: ${stepLabel(step)}, code sha256 ${shown.codeSha256}, ` +
      `${shown.codeBytes} bytes. The runtime that will run it accepted it. It is not deployed: functions do not run on a ` +
      `branch, and /fn with this branch's key answers BRANCH_SURFACE_UNAVAILABLE. It deploys to production with the ` +
      `merge, once a person approves it (branch { "action": "merge", "branchId": "${branch.id}" })` +
      (shown.replaces ? `, replacing the code production's ${shown.name} runs now.` : '.'),
    data: {
      onBranch: true,
      deployed: false,
      branch: { id: branch.id, name: branch.name },
      staged: { seq: step.seq, kind: step.kind, label: stepLabel(step), digest: step.digest },
      name: shown.name,
      trigger: shown.trigger,
      codeSha256: shown.codeSha256,
      codeBytes: shown.codeBytes,
      replaces: shown.replaces,
    },
  }
}

/** Whether row security is on for a table in a schema, read in the database holding the project's data. */
async function rowSecurityOn(projectId: string, schemaName: string, table: string): Promise<boolean> {
  const { workspaceRawClient } = await import('@/lib/data-plane/regional')
  const db = await workspaceRawClient(projectId)
  const rows = await db.$queryRawUnsafe<Array<{ rls_on: boolean }>>(
    `SELECT c.relrowsecurity AS rls_on FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2`,
    schemaName,
    table,
  )
  return rows[0]?.rls_on === true
}

/** What the card lists for a row-security step. */
async function rlsShown(tool: string, call: Record<string, unknown>, table: string, live: LivePolicyRow[]): Promise<RlsShown> {
  if (tool === 'set_rls') {
    const { commandClauses } = await import('@/lib/services/workspace-rls')
    const rules = COMMANDS.filter((c) => call[c] !== undefined && call[c] !== null).map((c) => ({
      command: c.toUpperCase(),
      ...commandClauses(c, call[c] as Parameters<typeof commandClauses>[1]),
    }))
    const role = ruleRole(call.role)
    return { kind: 'rls', table, rules, ...(role ? { role } : {}) }
  }
  // add_rls: a template resolves against the table, so what it installed on
  // the branch is shown, read back from the branch's catalog.
  const template = typeof call.policy === 'string' && call.policy.trim() ? call.policy.trim() : 'auto'
  const rules = live
    .filter((p) => p.policyName.startsWith('backenly_'))
    .map((p) => ({ command: p.cmd, using: p.using, check: p.withCheck }))
  return { kind: 'rls', table, template, rules }
}

async function recordStep(
  branchId: string,
  step: { kind: StepKind; tool: string; call: Record<string, unknown>; shown: StepShown; who: StagedBy },
): Promise<StagedStep> {
  const digest = stepDigest(step.tool, step.call)
  // seq is assigned under the unique (branchId, seq) index; a concurrent stage
  // that loses the race retries with the next number.
  for (let attempt = 0; attempt < 3; attempt++) {
    const last = await prisma.workspaceBranchStep.findFirst({ where: { branchId }, orderBy: { seq: 'desc' }, select: { seq: true } })
    try {
      const row = await prisma.workspaceBranchStep.create({
        data: {
          branchId,
          seq: (last?.seq ?? 0) + 1,
          kind: step.kind,
          tool: step.tool,
          args: step.call as Prisma.InputJsonValue,
          shown: step.shown as unknown as Prisma.InputJsonValue,
          digest,
          stagedBy: step.who.userId,
          apiKeyId: step.who.apiKeyId ?? null,
        },
      })
      return toStep(row)
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err
    }
  }
  throw new Error('Could not record the staged step after three attempts.')
}

function toStep(row: {
  id: string
  seq: number
  kind: string
  tool: string
  args: Prisma.JsonValue
  shown: Prisma.JsonValue
  digest: string
  stagedBy: string
  apiKeyId: string | null
  stagedAt: Date
}): StagedStep {
  return {
    id: row.id,
    seq: row.seq,
    kind: row.kind === 'function' ? 'function' : 'rls',
    tool: row.tool,
    args: (row.args ?? {}) as Record<string, unknown>,
    shown: row.shown as unknown as StepShown,
    digest: row.digest,
    stagedBy: row.stagedBy,
    apiKeyId: row.apiKeyId,
    stagedAt: row.stagedAt,
  }
}

// ── Reading ─────────────────────────────────────────────────────────────────

/**
 * Every step staged on a branch, in the order a merge replays them: row
 * security first, then functions, each in the order staged.
 */
export async function branchSteps(branchId: string): Promise<StagedStep[]> {
  const rows = await prisma.workspaceBranchStep.findMany({ where: { branchId }, orderBy: { seq: 'asc' } })
  return inReplayOrder(rows.map(toStep))
}

export function inReplayOrder<T extends { kind: StepKind; seq: number }>(steps: T[]): T[] {
  const bySeq = (a: T, b: T) => a.seq - b.seq
  return [...steps.filter((s) => s.kind === 'rls').sort(bySeq), ...steps.filter((s) => s.kind === 'function').sort(bySeq)]
}

/** The digests an approval of a merge pins, in replay order, from each step's exact call. */
export function pinnedDigests(steps: StagedStep[]): string[] {
  return steps.map((s) => stepDigest(s.tool, s.args))
}

/** The tables a branch's staged row security sets: a merge is refused while production changed one of them. */
export function stagedTables(steps: Array<{ shown: StepShown }>): string[] {
  return [...new Set(steps.filter((s) => s.shown.kind === 'rls').map((s) => (s.shown as RlsShown).table))]
}

/**
 * The staged functions whose production function has changed since they were
 * staged: it runs other code now, or appeared, or went. The staged code was
 * written against what production ran, and the card says what it replaces, so
 * a merge is refused while any remain, as for a table main changed
 * (lib/branches/engine.ts diffBranch), and asked for again on a new branch.
 * Read at the request and again when an approved merge runs.
 */
export async function functionConflicts(projectId: string, steps: Array<{ shown: StepShown }>): Promise<string[]> {
  const out = new Set<string>()
  for (const step of steps) {
    if (step.shown.kind !== 'function') continue
    const f = step.shown as FunctionShown
    if (f.productionSha256 === undefined) continue
    if ((await productionCodeSha(projectId, f.name)) !== f.productionSha256) out.add(`function ${f.name}`)
  }
  return [...out]
}

/**
 * The staged row security whose table's rules production changed since it was
 * staged: other policies, or row security turned on or off. The staged rules
 * were written against production's, and a merge would replace them unread, so
 * a merge is refused while any remain, as for a table main changed, and asked
 * for again on a new branch. A step staged before this was recorded is not
 * checked. Read at the request and again when an approved merge runs.
 */
export async function rlsConflicts(projectId: string, steps: Array<{ shown: StepShown }>): Promise<string[]> {
  const out = new Set<string>()
  const now = new Map<string, string>()
  for (const step of steps) {
    if (step.shown.kind !== 'rls') continue
    const r = step.shown as RlsShown
    if (r.productionRulesSha256 === undefined) continue
    if (!now.has(r.table)) now.set(r.table, await productionRulesSha(projectId, r.table))
    if (now.get(r.table) !== r.productionRulesSha256) out.add(`row security on ${r.table}`)
  }
  return [...out]
}

/** sha256 of the code production's function of this name runs now: null when it has none, 'ambiguous' when two answer to it. */
export async function productionCodeSha(projectId: string, name: string): Promise<string | null> {
  const { resolveFunctionByName } = await import('@/lib/services/ai-functions/names')
  const found = await resolveFunctionByName(projectId, name)
  if (!found) return null
  if ('ambiguous' in found) return 'ambiguous'
  return codeDigest((found as { fn: { generatedCode: string | null } }).fn.generatedCode ?? '')
}

export function stepView(step: StagedStep): StagedStepView {
  return {
    seq: step.seq,
    kind: step.kind,
    tool: step.tool,
    shown: step.shown,
    digest: step.digest,
    stagedBy: step.stagedBy,
    apiKeyId: step.apiKeyId,
    stagedAt: step.stagedAt.toISOString(),
    label: stepLabel(step),
    lines: stepLines(step),
  }
}

/** "row security on orders (SELECT, UPDATE)", "function notify-owner (on_insert on orders)". */
export function stepLabel(step: { shown: StepShown }): string {
  const s = step.shown
  if (s.kind === 'rls') {
    const what = s.template !== undefined
      ? `the ${s.template} template`
      : s.rules.map((r) => r.command).join(', ')
    return `row security on ${s.table} (${what})`
  }
  return `function ${s.name} (${triggerWords(s)})`
}

function triggerWords(s: FunctionShown): string {
  if (s.trigger === 'http') return `http ${s.method ?? 'POST'}`
  if (s.table) return `${s.trigger} on ${s.table}${s.columns?.length ? `, when ${s.columns.join(' or ')} changes` : ''}`
  return s.trigger
}

/**
 * The lines a merge's approval card lists for a step: every rule's USING and
 * WITH CHECK as the agent sent them (the installer adds only the service-role
 * exception every rule carries, and qualifies backenly_jwt_claim to the
 * schema), or a function's name, trigger, code digest and size.
 */
export function stepLines(step: { shown: StepShown }): string[] {
  const s = step.shown
  if (s.kind === 'function') {
    return [
      `function ${s.name} (${triggerWords(s)}${s.replaces ? ', replaces the code production runs now' : ', new'}): ` +
        `code sha256 ${s.codeSha256}, ${s.codeBytes} bytes`,
    ]
  }
  const who = s.role === 'anon' ? ' for signed-out callers' : ''
  const clauses = (r: { using: string | null; check: string | null }) =>
    [r.using !== null ? `USING (${r.using})` : '', r.check !== null ? `WITH CHECK (${r.check})` : ''].filter(Boolean).join(' ')
  if (s.template !== undefined) {
    if (s.rlsOff) {
      return [`row security on ${s.table}: the ${s.template} template turned row security OFF on the branch's table (ALTER TABLE … DISABLE ROW LEVEL SECURITY): every rule on it stops applying`]
    }
    return [
      `row security on ${s.table}: the ${s.template} template, as it installed on the branch:`,
      ...s.rules.map((r) => `  ${r.command}: ${clauses(r)}`),
    ]
  }
  return s.rules.map((r) => `row security on ${s.table}, ${r.command}${who}: ${clauses(r)}`)
}

/**
 * A step's lines as a card's entries (lib/mcp/approval-card.ts): one per rule
 * or function, and a template's rules together as one entry, under the line
 * that names the template.
 */
export function stepEntries(step: { shown: StepShown }): string[] {
  const lines = stepLines(step)
  return step.shown.kind === 'rls' && (step.shown as RlsShown).template !== undefined ? [lines.join('\n')] : lines
}

// ── The merge ───────────────────────────────────────────────────────────────

export type StepReplay =
  | { ok: true; applied: string[] }
  | { ok: false; applied: string[]; failedAt: string; detail: string; remaining: string[] }

/**
 * Replay a branch's staged steps onto production, in replay order, stopping
 * at the first that fails, with what applied and what remains: the contract
 * replayOntoMain gives the schema statements before them. Called inside the
 * merge's governed change, which each step joins.
 */
export async function replayStepsOntoMain(projectId: string, userId: string, steps: StagedStep[]): Promise<StepReplay> {
  const { dispatchTool } = await import('@/lib/ai/brain/tools')
  const ordered = inReplayOrder(steps)
  const applied: string[] = []
  for (let i = 0; i < ordered.length; i++) {
    const step = ordered[i]
    const label = stepLabel(step)
    // No agent flag: this runs because a person approved the merge (or merged
    // it in the dashboard), so the protected-production gate does not apply.
    // A named template installs on production only the plan it resolved to on
    // the branch, which the card listed: otherwise it installs nothing and the
    // merge stops here, its checkpoint restored.
    const plan = step.shown.kind === 'rls' ? (step.shown as RlsShown).planSha256 : undefined
    const result = await dispatchTool(step.tool, plan ? { ...step.args, approvedPolicyPlan: plan } : { ...step.args }, {
      projectId,
      userId,
      sessionToken: undefined,
      destructiveConfirmed: false,
      allowReplan: false,
      createdThisTurn: new Set<string>(),
    }).catch((err: unknown) => ({ ok: false, summary: err instanceof Error ? err.message : String(err) }))
    // A step that stopped to ask for a further confirmation did not run, as an
    // approved call that does is not executed (runApprovedCall).
    const stopped = result.ok && (result as { needsUser?: boolean }).needsUser === true
    if (!result.ok || stopped) {
      const said = result.summary.split('\n')[0].slice(0, 500)
      return {
        ok: false,
        applied,
        failedAt: label,
        detail: stopped ? `it stopped for a further confirmation instead of running: ${said}` : said,
        remaining: ordered.slice(i + 1).map(stepLabel),
      }
    }
    applied.push(label)
  }
  return { ok: true, applied }
}

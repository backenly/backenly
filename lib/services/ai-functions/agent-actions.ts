/**
 * The Functions page's inspect, run and logs, as operations an agent can run,
 * and deploying code the agent wrote itself (deployFunctionCode, below).
 *
 * An agent could create, list, toggle and delete functions, but could not read
 * one, run it, or see why it failed, so testing what it had just built meant
 * sending the human to the dashboard. These use the same executor and log
 * table the dashboard does, with two differences an agent needs:
 *
 *   • Running a function that is switched off is refused, not silently
 *     switched on first as the dashboard's Run button does.
 *   • A failed run is NOT handed to the model-backed auto-fixer. The agent gets
 *     the error; its code does not change underneath it.
 */

import type { AiFunction } from '@prisma/client'
import { previousCodeNote } from '@/lib/services/ai-functions/previous-code'
import { createHash } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { canAccessProject, canWriteProject } from '@/lib/edition/guard'
import { workspaceSchemaName } from '@/lib/security/workspace-schema'
import { executeAiFunction, validateSandboxFunction } from './executor'
import { importsFromBackenlySource, isRouteModuleFunction, usesAsService, validateRouteModule } from './route-module-runner'
import { FunctionRunnerBusyError, FunctionRunnerUnavailableError } from './isolation/client'
import { rowLastError, withLastErrors, withRunBodies } from './run-records'
import { isFunctionSwitchedOff } from './status'
import { perRowSentence, runsPerRow } from './row-runs'
import { NOT_RUN, NOTICE } from './record-kinds'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { functionNameForms, resolveFunctionByName } from './names'
import { integrationsUsedBy, missingIntegrations } from './integration-use'
import { missingIntegrationDeployNote } from '@/lib/core/function-integration-words'

export interface FunctionActor {
  userId?: string
  projectId: string
}

export interface FunctionActionResult {
  ok: boolean
  summary: string
  data?: unknown
  code?: string
}

const MAX_LOGS = 100
/** Larger bodies are clipped in the result; the function itself is unaffected. */
const MAX_RETURN_CHARS = 20_000

async function refused(actor: FunctionActor, write: boolean): Promise<FunctionActionResult | null> {
  const allowed = actor.userId
    ? await (write ? canWriteProject : canAccessProject)(actor.userId, actor.projectId)
    : false
  return allowed ? null : { ok: false, code: 'PROJECT_NOT_FOUND', summary: 'Project not found, or this key may not do that here.' }
}

/**
 * A function by id, or by name in any form it may be stored under (as given,
 * kebab-case, snake_case; see ./names). `undefined` when no target was named;
 * `{ ambiguous }` when two different functions answer to forms of the name.
 */
async function findFunction(projectId: string, args: { functionId?: unknown; name?: unknown }) {
  if (typeof args.functionId === 'string' && args.functionId) {
    return prisma.aiFunction.findFirst({ where: { id: args.functionId, projectId } })
  }
  if (typeof args.name === 'string' && args.name.trim()) {
    const found = await resolveFunctionByName(projectId, args.name)
    if (!found) return null
    return 'ambiguous' in found ? found : found.fn
  }
  return undefined
}

const ambiguousName = (names: string[]): FunctionActionResult => ({
  ok: false,
  code: 'AMBIGUOUS_NAME',
  summary: `More than one function answers to that name (${names.join(', ')}). Pass functionId; list them with functions { action: "list" }.`,
})

const needsTarget: FunctionActionResult = {
  ok: false,
  code: 'INVALID_ARGUMENT',
  summary: 'Pass functionId or name. List them with functions { action: "list" }.',
}

const notFound = (args: { functionId?: unknown; name?: unknown }): FunctionActionResult => ({
  ok: false,
  code: 'NOT_FOUND',
  summary: `No function ${String(args.functionId ?? args.name)} in this project. List them with functions { action: "list" }.`,
})

/** "GET /api/v1/<id>/fn/<name>" → method and path, for HTTP functions. */
function httpEndpoint(triggerTable: string | null): { method: string; path: string } | null {
  const m = triggerTable?.match(/^(GET|POST|PUT|PATCH|DELETE)\s+(\S+)$/i)
  return m ? { method: m[1].toUpperCase(), path: m[2] } : null
}

export async function getFunction(
  actor: FunctionActor,
  args: { functionId?: unknown; name?: unknown },
): Promise<FunctionActionResult> {
  const denied = await refused(actor, false)
  if (denied) return denied
  const found = await findFunction(actor.projectId, args)
  if (found === undefined) return needsTarget
  if (!found) return notFound(args)
  if ('ambiguous' in found) return ambiguousName(found.ambiguous)
  // A regional project's last error is read from its region (./run-records.ts).
  const [fn] = await withLastErrors(actor.projectId, [found])
  // The columns a row-update function watches, when it watches any.
  const watchedColumns = fn.triggerType === 'on_db_update'
    ? ((await prisma.aiFunctionTriggerColumns.findUnique({ where: { functionId: fn.id } }).catch(() => null))?.columns ?? null)
    : null

  const endpoint = httpEndpoint(fn.triggerTable)
  return {
    ok: true,
    summary:
      `Function ${fn.name} (${fn.id}): ${fn.status}, trigger ${fn.triggerType}` +
      (endpoint ? ` ${endpoint.method} ${endpoint.path}` : fn.triggerTable ? ` (${fn.triggerTable})` : '') +
      (watchedColumns?.length ? `, only when ${watchedColumns.join(' or ')} changes` : '') +
      `, ${fn.runCount} runs${fn.lastRun ? `, last ${fn.lastRun.toISOString()}` : ''}.` +
      (fn.lastError ? `\nLast error: ${fn.lastError.slice(0, 300)}` : '') +
      '\nThe code is in data.code.',
    data: {
      id: fn.id,
      name: fn.name,
      description: fn.description,
      status: fn.status,
      triggerType: fn.triggerType,
      triggerTable: fn.triggerTable,
      ...(watchedColumns?.length ? { watchedColumns } : {}),
      endpoint,
      runCount: fn.runCount,
      lastRun: fn.lastRun,
      lastError: fn.lastError,
      code: fn.generatedCode,
      updatedAt: fn.updatedAt,
    },
  }
}

export async function invokeFunction(
  actor: FunctionActor,
  args: { functionId?: unknown; name?: unknown; event?: unknown },
): Promise<FunctionActionResult> {
  if (args.event !== undefined && (args.event === null || typeof args.event !== 'object' || Array.isArray(args.event))) {
    return { ok: false, code: 'INVALID_ARGUMENT', summary: 'event must be an object: the JSON body (and query) the function receives.' }
  }
  const denied = await refused(actor, true)
  if (denied) return denied
  const fn = await findFunction(actor.projectId, args)
  if (fn === undefined) return needsTarget
  if (!fn) return notFound(args)
  if ('ambiguous' in fn) return ambiguousName(fn.ambiguous)
  if (isFunctionSwitchedOff(fn.status)) {
    return {
      ok: false,
      code: 'FUNCTION_INACTIVE',
      summary: `Function ${fn.name} is switched off, so it was not run. Turn it on with functions { action: "set_active", functionId: "${fn.id}", active: true } first.`,
    }
  }

  // The dashboard's Run: an owner-initiated test run, with the project's admin
  // identity so auth-gated handlers exercise their real logic.
  const result = await executeAiFunction(fn.id, actor.projectId, { type: 'manual', data: (args.event as Record<string, unknown>) ?? {} }, {
    testRun: true,
    serviceRole: true,
    selfHeal: false,
  })

  const returned = result.returnValue
  const body = returned && typeof returned === 'object' && 'body' in returned ? returned.body : returned
  const text = body === undefined ? '' : JSON.stringify(body)
  const clipped = text.length > MAX_RETURN_CHARS
  const httpStatus = result.httpStatus

  if (result.errorCode === 'RUNNER_BUSY' || result.errorCode === 'RUNNER_UNAVAILABLE') {
    return {
      ok: false,
      code: result.errorCode,
      summary:
        `Function ${fn.name} was not run, and nothing is wrong with it: ${result.error ?? 'the function runner turned the run away'} ` +
        'Its code was not changed and the run was not counted.',
      data: { functionId: fn.id, success: false, error: result.error ?? null, retryAfterSeconds: result.retryAfterSeconds ?? null },
    }
  }
  if (!result.success) {
    return {
      ok: false,
      code: result.errorCode ?? 'FUNCTION_FAILED',
      summary:
        `Function ${fn.name} failed after ${result.durationMs}ms: ${result.error ?? 'no error message'}. ` +
        'Its code was not changed. Recent runs are in functions { action: "logs" }.',
      data: { functionId: fn.id, success: false, error: result.error ?? null, logs: result.logs, durationMs: result.durationMs },
    }
  }
  return {
    ok: true,
    summary:
      `Ran ${fn.name} in ${result.durationMs}ms` +
      (httpStatus !== undefined ? `; the handler answered HTTP ${httpStatus}` : '') +
      `. Its return value is in data.result${clipped ? ' (clipped)' : ''}; ${result.logs.length} log line(s) in data.logs. ` +
      'This counts as one invocation against the plan.',
    data: {
      functionId: fn.id,
      success: true,
      httpStatus: httpStatus ?? null,
      result: clipped ? `${text.slice(0, MAX_RETURN_CHARS)}…` : body ?? null,
      clipped,
      logs: result.logs,
      durationMs: result.durationMs,
    },
  }
}

export async function listFunctionLogs(
  actor: FunctionActor,
  args: { functionId?: unknown; name?: unknown; limit?: unknown },
): Promise<FunctionActionResult> {
  const denied = await refused(actor, false)
  if (denied) return denied

  let functionId: string | undefined
  if (args.functionId !== undefined || args.name !== undefined) {
    const fn = await findFunction(actor.projectId, args)
    if (!fn) return notFound(args)
    if ('ambiguous' in fn) return ambiguousName(fn.ambiguous)
    functionId = fn.id
  }
  const take = typeof args.limit === 'number' && Number.isFinite(args.limit)
    ? Math.min(Math.max(Math.trunc(args.limit), 1), MAX_LOGS)
    : 25

  // A regional project's run logs and errors are read from its region.
  const logs = await withRunBodies(actor.projectId, await prisma.aiFunctionLog.findMany({
    where: { projectId: actor.projectId, ...(functionId ? { functionId } : {}) },
    orderBy: { createdAt: 'desc' },
    take,
    include: { function: { select: { name: true } } },
  }))
  // A record of runs that did not happen, or a notice, is said as what it is,
  // not as a run that failed or succeeded (record-kinds.ts).
  const lines = logs.slice(0, 10).map((l) =>
    l.triggerType === NOT_RUN
      ? `• ${l.createdAt.toISOString()} ${l.function.name}: not run, ${(l.error ?? '').slice(0, 160)}`
      : l.triggerType === NOTICE
        ? `• ${l.createdAt.toISOString()} ${l.function.name}: notice, ${(l.logs[0] ?? '').slice(0, 160)}`
        : `• ${l.createdAt.toISOString()} ${l.function.name}: ${l.success ? 'ok' : 'FAILED'}, ${l.durationMs}ms, ${l.triggerType}` +
          (l.error ? `, ${l.error.slice(0, 100)}` : ''))
  // Runs of row-event functions wait in a queue and start a few at a time
  // (./run-queue.ts): say how many have not run yet, so a missing run reads as
  // waiting, not lost.
  const { queuedFunctionRuns } = await import('./run-queue')
  const byFunction = await queuedFunctionRuns(actor.projectId)
  const queued = functionId ? byFunction.get(functionId) ?? 0 : [...byFunction.values()].reduce((a, b) => a + b, 0)
  const waiting = queued > 0 ? `\n${queued} more run${queued === 1 ? '' : 's'} from row changes ${queued === 1 ? 'is' : 'are'} queued and will start in order.` : ''
  return {
    ok: true,
    summary: (logs.length
      ? `Function runs, newest first (kept 30 days):\n${lines.join('\n')}` + (logs.length > 10 ? `\n…${logs.length - 10} more in data.runs.` : '')
      : 'No function runs recorded yet. Run one with functions { action: "invoke" }.') + waiting,
    data: {
      queued,
      runs: logs.map((l) => ({
        id: l.id,
        functionId: l.functionId,
        function: l.function.name,
        success: l.success,
        error: l.error,
        logs: l.logs,
        durationMs: l.durationMs,
        triggerType: l.triggerType,
        createdAt: l.createdAt,
      })),
    },
  }
}

// ─── Deploy code the agent wrote ─────────────────────────────────────────────
//
// `functions { action: "create" }` hands a spec to Backenly's own model, which
// writes the code. An agent that has already written the code needs it stored
// exactly as written, with no model reading or rewriting it. This does that,
// through the same two runtime contracts the generator produces and the same
// gates the runtime would apply:
//
//   trigger "http"   a route module (`export async function POST(req)` …),
//                    checked by validateRouteModule, served at
//                    /api/v1/{projectId}/fn/{name}. Its SQL runs as the
//                    project's own database login (function-db-role.ts).
//   any other        a sandbox body using ctx.db / ctx.http / ctx.log /
//                    ctx.integrations / ctx.env, checked by the sandbox worker
//                    that will run it. ctx.db only reaches this project's
//                    workspace tables; keys stay server side.
//
// A function is replaced in place by name, as the generator does: there is no
// version history to roll back to, and the receipt says so.

/** Source larger than this is refused; generated functions are a few KB. */
export const MAX_FUNCTION_CODE_BYTES = 64 * 1024

const DEPLOY_TRIGGERS: Record<string, string> = {
  http: 'manual',
  manual: 'manual',
  on_signup: 'on_signup',
  on_insert: 'on_db_insert',
  on_update: 'on_db_update',
  on_delete: 'on_db_delete',
}
const TABLE_TRIGGERS = new Set(['on_insert', 'on_update', 'on_delete'])
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

/**
 * Credentials written into the source. Stored code is returned by
 * functions { action: "get" } and shown on the dashboard, so a key in it is a
 * key anyone with read access can copy. Only formats that are secret by
 * definition are listed: a PostHog `phc_` project key, for one, is public.
 */
const LITERAL_CREDENTIALS: Array<[RegExp, string]> = [
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/, 'a Stripe secret key'],
  [/\bwhsec_[A-Za-z0-9]{16,}/, 'a Stripe webhook signing secret'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, 'an Anthropic API key'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/, 'an OpenAI API key'],
  [/\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{12,}/, 'a Resend API key'],
  [/\bphx_[A-Za-z0-9]{20,}/, 'a PostHog personal API key'],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/, 'a SendGrid API key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:'"`/@]+:[^\s@'"`]+@/i, 'a database URL with a password'],
  [/\bgh[pousr]_[A-Za-z0-9]{36}\b/, 'a GitHub token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key id'],
  [/\b(?:mcp|bkn)_live_[A-Za-z0-9]{16,}/, 'a Backenly API key'],
]

function literalCredential(code: string): string | null {
  for (const [re, what] of LITERAL_CREDENTIALS) if (re.test(code)) return what
  return null
}

const invalid = (summary: string): FunctionActionResult => ({ ok: false, code: 'INVALID_ARGUMENT', summary })

/** Nothing was deployed because nothing could check the code: not the code's fault. */
const runnerUnavailable = (err: FunctionRunnerUnavailableError): FunctionActionResult => ({
  ok: false,
  code: err instanceof FunctionRunnerBusyError ? 'RUNNER_BUSY' : 'RUNNER_UNAVAILABLE',
  summary: `The function was not deployed: ${err.message}`,
})

/** A deploy that passed every check deploy_code makes, ready to be written. */
export interface PreparedDeploy {
  /** The name as the agent sent it. */
  rawName: string
  /** Lowercase kebab-case, as a new function is stored. */
  name: string
  /** The name it is deployed under: an existing function keeps its own. */
  deployedName: string
  trigger: string
  code: string
  bytes: number
  /** A row trigger's table. */
  table: string | null
  /** on_update only: the columns whose change runs it. */
  columns: string[] | null
  /** http only: the method its endpoint serves. */
  method: string | null
  isHttp: boolean
  /** Production's function of that name (or functionId), whose code a deploy replaces. */
  existing: AiFunction | null
}

type DeployArgs = {
  name?: unknown
  code?: unknown
  trigger?: unknown
  table?: unknown
  method?: unknown
  description?: unknown
  functionId?: unknown
  projectId?: unknown
  columns?: unknown
}

export async function deployFunctionCode(
  actor: FunctionActor,
  args: {
    name?: unknown
    code?: unknown
    trigger?: unknown
    table?: unknown
    method?: unknown
    description?: unknown
    functionId?: unknown
    projectId?: unknown
    columns?: unknown
    /**
     * Backenly's pin on a deploy it parked for a person on a protected
     * production (lib/branches/live-change-request.ts): the sha256 of the code
     * production's function of that name ran when the card was built, null
     * when it had none. Never an agent's: the MCP door refuses it as an
     * argument deploy_code does not take.
     */
    replacesSha256?: unknown
  },
): Promise<FunctionActionResult> {
  const prepared = await prepareFunctionDeploy(actor, args)
  if (!prepared.ok) return (prepared as { ok: false; refused: FunctionActionResult }).refused
  const deploy = (prepared as { ok: true; deploy: PreparedDeploy }).deploy
  // The card a person approved said what this deploy replaces. When
  // production's function runs other code now, or appeared, or went, the code
  // being deployed was approved against something else, so nothing is deployed.
  if (args.replacesSha256 !== undefined) {
    const now = deploy.existing ? createHash('sha256').update(deploy.existing.generatedCode ?? '', 'utf8').digest('hex') : null
    if (now !== args.replacesSha256) {
      return {
        ok: false,
        code: 'PRODUCTION_CHANGED',
        summary:
          `Nothing was deployed: production's function ${deploy.deployedName} ` +
          (now === null ? 'is gone' : args.replacesSha256 === null ? 'exists now' : 'runs other code now') +
          ', so the request a person approved no longer says what this deploy replaces. Ask for it again so a person ' +
          'reads it against production as it is.',
      }
    }
  }
  return writeFunctionDeploy(actor, args, deploy)
}

/**
 * Every check deploy_code makes before anything is stored: the caller's own
 * arguments, the runtime that will run the code, write access, and the row
 * trigger's table. `tableSchema` is where that table must be: production's,
 * or a preview branch's when the deploy is staged for the branch's merge
 * (lib/branches/staged-steps.ts), where the table may exist only so far. A
 * staged deploy is checked here again, against production, when the merge
 * replays it.
 */
export async function prepareFunctionDeploy(
  actor: FunctionActor,
  args: DeployArgs,
  opts: { tableSchema?: string } = {},
): Promise<{ ok: true; deploy: PreparedDeploy } | { ok: false; refused: FunctionActionResult }> {
  const refuse = (refused: FunctionActionResult) => ({ ok: false as const, refused })
  // The project is the one the key is bound to. A different one named in the
  // arguments is refused rather than ignored, so the call cannot look as though
  // it went somewhere it did not.
  if (args.projectId !== undefined && args.projectId !== actor.projectId) {
    return refuse({
      ok: false,
      code: 'PROJECT_MISMATCH',
      summary: 'This connection deploys to its own project only. Leave projectId out, or connect with a key for the other project.',
    })
  }

  const rawName = typeof args.name === 'string' ? args.name.trim() : ''
  const name = rawName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)
  if (!name) return refuse(invalid('name is required: a short name such as "send-welcome-email". It becomes a URL path segment.'))

  const trigger = typeof args.trigger === 'string' ? args.trigger.trim().toLowerCase() : ''
  if (!(trigger in DEPLOY_TRIGGERS)) {
    return refuse(invalid(`trigger is required, one of: ${Object.keys(DEPLOY_TRIGGERS).join(', ')}. "http" takes a route module; the others take a sandbox function body.`))
  }

  // A row-update function may name the columns it watches: it then runs only
  // when an update changed one of them (executor.ts functionsDueForUpdate).
  let columns: string[] | null = null
  if (args.columns !== undefined && args.columns !== null) {
    if (trigger !== 'on_update') {
      return refuse(invalid('columns applies to trigger "on_update" only: the columns whose change runs the function.'))
    }
    const named = Array.isArray(args.columns) ? args.columns.map((c) => (typeof c === 'string' ? c.trim() : '')) : []
    if (named.length === 0 || named.some((c) => !/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(c))) {
      return refuse(invalid('columns is a list of column names, e.g. ["status"]. Leave it out to run on every update.'))
    }
    columns = [...new Set(named)]
  }

  if (typeof args.code !== 'string' || !args.code.trim()) return refuse(invalid('code is required: the complete source to deploy.'))
  const code = args.code
  const bytes = Buffer.byteLength(code, 'utf8')
  if (bytes > MAX_FUNCTION_CODE_BYTES) {
    return refuse({
      ok: false,
      code: 'CODE_TOO_LARGE',
      summary: `The code is ${bytes} bytes; the limit is ${MAX_FUNCTION_CODE_BYTES}. Split it into smaller functions.`,
      data: { bytes, limit: MAX_FUNCTION_CODE_BYTES },
    })
  }

  const credential = literalCredential(code)
  if (credential) {
    return refuse({
      ok: false,
      code: 'SECRET_IN_CODE',
      summary:
        `The code contains what looks like ${credential}, so it was not deployed: stored code is readable by anyone who can read this project. ` +
        'Store provider keys with integrations { action: "connect" } and read them as ctx.integrations.<provider>, and other values with ' +
        'connect { action: "set_env" } and read them as ctx.env.KEY. Both are available to sandbox (non-http) functions.',
    })
  }

  let table: string | null = null
  if (TABLE_TRIGGERS.has(trigger)) {
    table = typeof args.table === 'string' ? args.table.trim() : ''
    if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(table)) {
      return refuse(invalid(`trigger "${trigger}" needs table: the table whose rows fire it.`))
    }
  }

  let method: string | null = null
  const isHttp = trigger === 'http'
  if (isHttp) {
    if (!isRouteModuleFunction(code)) {
      return refuse({
        ok: false,
        code: 'INVALID_CODE',
        summary:
          'An http function is a route module: `export async function POST(request) { … return Response.json(body) }` ' +
          '(or GET/PUT/PATCH/DELETE), importing db, asService, verifyToken, isAdminRequest and createSession from \'@backenly/functions\' as it needs them. ' +
          'For a sandbox body using ctx.db and ctx.integrations, use trigger "manual" or an event trigger.',
      })
    }
    const requested = typeof args.method === 'string' ? args.method.trim().toUpperCase() : ''
    if (requested && !HTTP_METHODS.includes(requested)) return refuse(invalid(`method must be one of ${HTTP_METHODS.join(', ')}.`))
    // The module's top level is evaluated in a runner process of its own, never here.
    let check: Awaited<ReturnType<typeof validateRouteModule>>
    try {
      check = await validateRouteModule(code, requested || null)
    } catch (err) {
      if (err instanceof FunctionRunnerUnavailableError) return refuse(runnerUnavailable(err))
      throw err
    }
    if (!check.valid) {
      return refuse({
        ok: false,
        code: 'INVALID_CODE',
        summary: `The route module was not deployed: ${check.error}.`,
        data: { error: check.error, methods: check.methods },
      })
    }
    if (!requested && check.methods.length > 1) {
      return refuse(invalid(`The module exports ${check.methods.join(', ')}; pass method to say which one the endpoint serves.`))
    }
    method = requested || check.methods[0]
  } else {
    if (isRouteModuleFunction(code)) {
      return refuse({
        ok: false,
        code: 'INVALID_CODE',
        summary:
          `A "${trigger}" function is a sandbox body, not a route module: plain statements that use ctx.db, ctx.http, ctx.log, ` +
          'ctx.integrations and ctx.env, receive `event`, and may return a value. Deploy a route module with trigger "http".',
      })
    }
    let check: Awaited<ReturnType<typeof validateSandboxFunction>>
    try {
      check = await validateSandboxFunction(code)
    } catch (err) {
      if (err instanceof FunctionRunnerUnavailableError) return refuse(runnerUnavailable(err))
      throw err
    }
    if (!check.valid) {
      return refuse({ ok: false, code: 'INVALID_CODE', summary: `The function was not deployed: ${check.error}`, data: { error: check.error } })
    }
  }

  const denied = await refused(actor, true)
  if (denied) return refuse(denied)

  if (table) {
    // The catalog of the project's database, in its region: production's
    // schema, or the preview branch's a staged deploy is checked against.
    const schema = opts.tableSchema ?? workspaceSchemaName(actor.projectId)
    const db = await workspaceRawClient(actor.projectId)
    const found = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_schema = ${schema} AND table_name = ${table}`
    if (!found[0]?.n) {
      return refuse({ ok: false, code: 'TABLE_NOT_FOUND', summary: `There is no table ${table} in this project, so a ${trigger} function on it would never run.` })
    }
    if (columns) {
      const present = await db.$queryRaw<Array<{ column_name: string }>>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = ${schema} AND table_name = ${table}`
      const have = new Set(present.map((r) => r.column_name))
      const missing = columns.filter((c) => !have.has(c))
      if (missing.length > 0) {
        return refuse({
          ok: false,
          code: 'COLUMN_NOT_FOUND',
          summary: `${table} has no column ${missing.join(', ')}, so a change to it could never run the function. Nothing was deployed.`,
        })
      }
    }
  }

  // Look the function up under every form of the name the agent gave, so a
  // function created as send_welcome_email is replaced, not duplicated, by a
  // deploy of "send_welcome_email" (stored kebab-case for new functions).
  const found = args.functionId !== undefined
    ? await findFunction(actor.projectId, { functionId: args.functionId })
    : await findFunction(actor.projectId, { name: rawName })
  if (found && 'ambiguous' in found) return refuse(ambiguousName(found.ambiguous))
  const existing = found && !('ambiguous' in found) ? found : null
  if (args.functionId !== undefined) {
    if (!existing) return refuse(notFound({ functionId: args.functionId }))
    if (!functionNameForms(existing.name).includes(name)) {
      return refuse(invalid(`Function ${args.functionId} is named ${existing.name}; pass that name. Renaming is not supported.`))
    }
  }
  // An existing function keeps its own name, and with it its endpoint.
  const deployedName = existing?.name ?? name

  return { ok: true, deploy: { rawName, name, deployedName, trigger, code, bytes, table, columns, method, isHttp, existing } }
}

/** Write a deploy prepareFunctionDeploy cleared, as one governed change, and say what it did. */
async function writeFunctionDeploy(actor: FunctionActor, args: DeployArgs, deploy: PreparedDeploy): Promise<FunctionActionResult> {
  const { rawName, name, deployedName, trigger, code, bytes, table, columns, method, isHttp, existing } = deploy
  const endpoint = method ? `/api/v1/${actor.projectId}/fn/${deployedName}` : null
  const fields = {
    description: typeof args.description === 'string' && args.description.trim()
      ? args.description.trim().slice(0, 500)
      : existing?.description || 'Deployed from agent-written code.',
    generatedCode: code,
    // Agent-written code is stored exactly as written, and STAYS as written:
    // the runtime self-healer refuses to model-rewrite rows marked 'agent'.
    codeOrigin: 'agent',
    triggerType: DEPLOY_TRIGGERS[trigger],
    triggerTable: method ? `${method} ${endpoint}` : table,
    lastError: null,
  }
  // A function someone switched off stays off: deploying new code is not a
  // decision to start running it.
  const keptOff = existing?.status === 'inactive' || existing?.status === 'disabled'
  const { governedChange, currentChange } = await import('@/lib/changes/ledger')
  // The change this deploy is recorded as. The history keeps the code it
  // replaced (lib/changes/resources/functions.ts), so the answer says where.
  let recordedAs = null as { id: string; seq: number } | null
  const fn = await governedChange(actor.projectId, `${existing ? 'Deploy new code to' : 'Deploy'} function ${deployedName}`, async () => {
    const open = currentChange(actor.projectId)
    if (open) recordedAs = { id: open.id, seq: open.seq }
    const saved = existing
      ? await prisma.aiFunction.update({ where: { id: existing.id }, data: { ...fields, ...(keptOff ? {} : { status: 'active' }) } })
      : await prisma.aiFunction.create({ data: { projectId: actor.projectId, name, status: 'active', ...fields } })
    // A deploy says the whole trigger: left out, every update runs it.
    if (columns) {
      await prisma.aiFunctionTriggerColumns.upsert({
        where: { functionId: saved.id },
        create: { functionId: saved.id, columns },
        update: { columns },
      })
    } else {
      await prisma.aiFunctionTriggerColumns.deleteMany({ where: { functionId: saved.id } }).catch(() => {})
    }
    return saved
  })
  // New code clears the last error, in the project's region too.
  if (existing?.lastError) await rowLastError(actor.projectId, existing.id, null)

  // Row-event functions fire from the database-level capture, so deploying one
  // must make sure the capture trigger is on the tables. Awaited: a deploy that
  // answers before the trigger exists would silently miss the next write.
  const { syncCaptureForFunctionChange } = await import('@/lib/webhooks/capture')
  await syncCaptureForFunctionChange(actor.projectId, fn.triggerType)

  // What the code reaches through ctx.integrations that this project has no key
  // for. It deploys, and the agent is told now rather than finding the calls
  // empty in production. A route module has no ctx.integrations. The deploy has
  // happened, so a failed read leaves the note out rather than answering with
  // an error; the observer reports the same thing on its next pass.
  const stored = isHttp
    ? null
    : await prisma.projectIntegrationKey
        .findMany({ where: { projectId: actor.projectId }, select: { integrationId: true } })
        .then((keys) => new Set(keys.map((k) => k.integrationId)))
        .catch(() => null)
  const missing = stored ? missingIntegrations(integrationsUsedBy(code), stored) : []

  const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
  const renamed = rawName !== deployedName
  // Trusted work is explicit in the code, and the answer says what it means.
  const runsAsService = isHttp && usesAsService(code)
  // Code written against the paths functions imported before @backenly/functions
  // runs unchanged; the answer names the module to use from now on.
  const sourcePaths = isHttp ? importsFromBackenlySource(code) : []
  return {
    ok: true,
    summary:
      `${existing ? 'Replaced the code of' : 'Deployed'} ${deployedName} (${fn.id}), trigger ${trigger}` +
      (endpoint ? `, ${method} ${endpoint}` : table ? ` on ${table}` : '') +
      (columns ? `, run only when ${columns.join(' or ')} changes` : '') +
      (runsPerRow(fn.triggerType) ? `. ${perRowSentence(fn.triggerType)}` : '') +
      missingIntegrationDeployNote(missing) +
      (runsAsService
        ? '. Its asService blocks run as the service role, so row-level security does not apply to their SQL: check who is calling before one runs'
        : '') +
      (sourcePaths.length
        ? `. It imports from ${sourcePaths.join(', ')}, which still work; new code imports the same helpers from @backenly/functions and answers with Response.json`
        : '') +
      (renamed
        ? existing
          ? `. "${rawName}" is stored as "${deployedName}", which this replaced`
          : `. Deployed as "${deployedName}", not "${rawName}": names are lowercase kebab-case because they are URL path segments`
        : '') +
      (keptOff ? '. It stays switched off; turn it on with functions { action: "set_active", active: true }' : '') +
      (existing ? previousCodeNote(existing.generatedCode === code, recordedAs) : '') +
      `. Run it with functions { action: "invoke", functionId: "${fn.id}" } and read its runs with { action: "logs" }.`,
    data: {
      functionId: fn.id,
      name: deployedName,
      ...(renamed ? { requestedName: rawName } : {}),
      created: !existing,
      trigger,
      triggerType: fn.triggerType,
      triggerTable: fn.triggerTable,
      watchedColumns: columns,
      endpoint: endpoint ? { method, path: endpoint } : null,
      status: fn.status,
      // Per kind of provider the code uses and cannot reach: the names it
      // wrote, and the vault ids any one of which would serve it.
      missingIntegrations: missing,
      // True when the code runs SQL with asService, which bypasses row-level security.
      runsAsService,
      codeSha256: sha(code),
      codeBytes: bytes,
      previousCodeSha256: existing ? sha(existing.generatedCode) : null,
      // Where the previous code is: this change, in the project's history.
      change: existing && existing.generatedCode !== code ? recordedAs : null,
      deployedAt: fn.updatedAt,
    },
  }
}

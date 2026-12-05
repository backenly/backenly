export const dynamic = 'force-dynamic'

/**
 * POST /api/mcp/tool — direct dispatch into a single brain tool.
 * OPTIONS            — CORS preflight.
 *
 * Body: { tool: string, args: object }
 * Returns: { ok, summary, data?, needsUser, timing: { ms, heavy } }
 *
 * Defense-in-depth:
 *   1. mcpGuard      — auth + plan quota + per-key rate limit.
 *   2. Destructive   — every destructive tool is refused here regardless
 *                      of any `confirmed` flag the body might carry.
 *   3. Catalog       — only catalog tools dispatch. Control-loop tools
 *                      (propose_plan, ask_user, finish) are blocked even
 *                      though they exist in the brain.
 *   4. dispatchTool  — the brain's pre-flight validator runs again; its
 *                      executor approval gate is the final safety net.
 */

import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { mcpGuard, recordMcpCall, refuseIfReadOnly, type McpGuardAuth } from '@/lib/mcp/guard'
import { corsHeaders, optionsResponse } from '@/lib/mcp/cors'
import { catalogByName, STATE_SECTIONS, BRANCH_ACTIONS, isReadOnlyTool } from '@/lib/mcp/catalog'
import { dispatchTool, isDestructiveTool, isReadOnlyCall } from '@/lib/ai/brain/tools'
import { dbQuery, dbInsert, dbUpdate, dbDelete } from '@/lib/mcp/runtime-db'
import { dbErrorBody } from '@/lib/db/query-errors'
import { parseMcpBody } from '@/lib/mcp/request-body'
import { DB_TOOL_FAILURE_CODE, DB_TOOL_REQUESTS, isDbTool, type DbToolName } from '@/lib/mcp/db-tool-requests'
import {
  applyMigrationToMain,
  countStatements,
  existingTables,
  tableDropRequest,
  type MigrationFailure,
  type MigrationNeedsReview,
  type MigrationRefusal,
  type MigrationSuccess,
} from '@/lib/mcp/apply-migration'
import { prisma } from '@/lib/db/prisma'
import { workspaceSchemaName } from '@/lib/security/workspace-schema'
import { createTokenScope, runInTokenScope } from '@/lib/ai/token-meter'
import { DOCS_MAX_CHARS } from '@/lib/mcp/docs-limit'
import { AGENT_DOCS_URL, AGENT_DOC_TOPICS, agentDocPublicPath, resolveDocTopic } from '@/lib/mcp/agent-docs'
import { readPublicDoc as readPublicFile } from '@/lib/mcp/public-docs'
import { approvalNeededFor, readOnlyView, resolveDomainAction, type DomainResolution } from '@/lib/mcp/domains'
import { refuseOtherProject, refuseUnknownArguments } from '@/lib/mcp/tool-arguments'
import { withChangeAttribution } from '@/lib/changes/ledger'

/**
 * Tools on this route that are model work from their first step, refused up
 * front with a structured 402 when the month's credits are spent.
 *
 * This set is a courtesy, not the billing boundary. Every customer-paid model
 * call made while any tool runs holds the account's credits before it is sent
 * and is charged after: the token scope around dispatch names the project, and
 * the AI gateway bills each call to it (lib/ai/token-meter.ts). This set used
 * to BE the boundary, gating and charging only its members, and it drifted:
 * `create_cron_job` (functions.schedule) writes its job with Backenly's model
 * and was never refused or charged, and neither were the functions
 * `store_integration_key` (integrations.connect) wires (FN-12, FN-19, INT-15).
 * A model-backed tool missing from here is still gated and charged; it is only
 * refused later, by its first model call, with that call's own message.
 *
 * `store_integration_key` is deliberately absent: storing a key needs no model,
 * so an account with no credits left can still connect a provider, and the
 * receipt names each function that could not be wired, and why.
 *
 * `answer_question` is currently unreachable here — MCP_EXCLUDE in
 * lib/mcp/catalog.ts keeps the brain's control-loop tools off this surface, so
 * the 404 fires before the gate runs. It stays listed deliberately: if it is
 * ever exposed, it arrives already gated.
 */
const MODEL_BACKED_TOOLS = new Set(['answer_question', 'generate_function', 'create_cron_job'])

const ENDPOINT = '/api/mcp/tool'

const HEAVY_TOOLS = new Set([
  'create_table', 'enable_teams', 'generate_function', 'enable_vector_search',
  'generate_aggregate_api', 'create_cron_job',
])

const RequestSchema = z.object({
  tool: z.string().trim().min(1).max(80),
  args: z.record(z.unknown()).default({}),
})

export function OPTIONS() {
  return optionsResponse()
}

export async function POST(request: NextRequest) {
  const startedAt = Date.now()
  const guard = await mcpGuard(request)
  if (guard.response) return withCors(guard.response)
  const auth = guard.auth!

  // Every schema change this call makes is recorded as this agent's, on its
  // owner's authority, in the change ledger the owner rolls back from.
  return withChangeAttribution(
    { source: 'mcp', actorUserId: auth.userId, apiKeyId: auth.keyId },
    () => handleCall(request, auth, startedAt),
  )
}

async function handleCall(request: NextRequest, auth: McpGuardAuth, startedAt: number): Promise<NextResponse> {
  // Parse + validate body.
  let parsed: z.infer<typeof RequestSchema>
  try {
    const json = await request.json()
    parsed = RequestSchema.parse(json)
  } catch (err) {
    const issue = err instanceof z.ZodError ? err.issues[0]?.message : 'Body must be { tool, args }.'
    const res = NextResponse.json(
      { ok: false, error: issue ?? 'Invalid body.', code: 'BAD_BODY' },
      { status: 400 },
    )
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 400, error: 'BAD_BODY' },
    )
    return withCors(res)
  }

  const { tool, args } = parsed

  // ── A projectId argument ──────────────────────────────────────────────────
  //
  // The connection decides the project, and agents often name it as well. The
  // connection's own project is accepted and dropped here, before anything
  // reads the arguments; any other is refused, so a call never runs on one
  // project while naming another (lib/mcp/tool-arguments.ts).
  const otherProject = refuseOtherProject(args, auth.projectId)
  if (otherProject) {
    recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool, error: 'PROJECT_MISMATCH' })
    return withCors(NextResponse.json(otherProject, { status: 400 }))
  }
  delete args.projectId

  // ── Domain tools: resolve the action before anything reads `tool` ─────────
  //
  // `auth {action:"enable"}` is enable_auth, `deploy {action:"rollback"}` is
  // rollback_deploy (lib/mcp/domains.ts). Every check below — read-only keys,
  // the credit gate, metering — is about what actually runs, so it reads the
  // resolved target, while the activity feed records `domain.action`.
  const domain = resolveDomainAction(tool, args.action)
  if (domain?.kind === 'unknown_action') {
    recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool, error: 'UNKNOWN_ACTION' })
    return withCors(NextResponse.json(
      {
        ok: false,
        error: domain.action ? `Unknown ${tool} action "${domain.action}".` : `${tool} requires { action }.`,
        code: 'UNKNOWN_ACTION',
        // A read-only key is told only the actions it may use: the list of
        // write actions is not something it should learn from an error.
        supported: auth.readOnly
          ? Object.keys(readOnlyView(domain.domain)?.actions ?? {})
          : domain.supported,
        hint: `The ${tool} tool description lists what each action does and the arguments it needs.`,
      },
      { status: 400 },
    ))
  }
  const resolved = domain?.kind === 'ok' ? domain : null
  const effectiveTool = resolved ? resolved.target : tool
  const callLabel = resolved ? `${tool}.${resolved.action}` : tool
  const domainArgs: Record<string, unknown> | null = resolved
    ? Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'action'))
    : null

  // ── Read-only keys ────────────────────────────────────────────────────────
  //
  // Before anything else that could touch state. tools/list already hides every
  // mutating tool from a read-only key, so reaching here means the client was
  // pinned to an older manifest or is calling the dispatch surface directly —
  // both of which must be refused rather than served. For a domain tool it is
  // the action's target that is judged: `monitoring {action:"metrics"}` is a read.
  if (auth.readOnly && !isReadOnlyTool(effectiveTool)) {
    const res = refuseIfReadOnly(auth, callLabel)!
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 403, tool: callLabel, error: 'READ_ONLY_KEY' },
    )
    return withCors(res)
  }

  // ── Arguments the call does not take ──────────────────────────────────────
  //
  // Refused before anything runs or waits for approval, with the keys named
  // and the ones the call does take (lib/mcp/tool-arguments.ts). Dropped
  // instead, an argument the tool does not know changed nothing and said
  // nothing: get_table_schema { tableName, branchId } answered for production
  // (production QA re-test, 2026-11-16). After the read-only check, so a
  // read-only key is not told the arguments of an action it may not use.
  const unknownArguments = refuseUnknownArguments(tool, args)
  if (unknownArguments) {
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 400, tool: callLabel, error: 'UNKNOWN_PARAMS' },
    )
    return withCors(NextResponse.json(unknownArguments, { status: 400 }))
  }

  // ── Destructive and high-risk domain actions wait for a human ─────────────
  //
  // Parked with the exact call. Approval runs that call verbatim (see
  // runApprovedCall in lib/mcp/approvals.ts), so what executes is what the
  // human read, not a model's re-reading of it.
  if (resolved?.approval && (await approvalNeededFor(resolved.target, domainArgs!, auth.projectId))) {
    return withCors(await parkForApproval(auth, resolved, domainArgs!, startedAt))
  }

  // ── Early credit refusal for the tools that are model work ─────────────────
  //
  // Most of this route is deterministic — the typed tools compile to SQL via
  // executeAction and cost us no model spend, so they stay open even for a user
  // with no credits left. The tools in MODEL_BACKED_TOOLS are model work from
  // their first step, so an exhausted account is refused here, before anything
  // runs, with a structured 402 an agent can branch on.
  //
  // This used to be the only gate, kept in sync by hand from a trace that said
  // two modules were the only model callers on the path. They were not
  // (FN-12, FN-19, INT-15). Every other model call a tool makes is now gated by
  // its own credit hold when it is sent, and charged below, so a model-backed
  // tool missing from the set is still never free.
  if (MODEL_BACKED_TOOLS.has(effectiveTool)) {
    const { enforceAiCredits } = await import('@/lib/entitlements/policy')
    const { planNamesOf } = await import('@/lib/entitlements/plan-names')
    const { creditAccountOf } = await import('@/lib/usage/account')
    // The project's billing account's credits, not the caller's own. An
    // account that cannot be read is not blocked: the gate is fail-open.
    const account = await creditAccountOf(auth.projectId)
    const credits = account ? await enforceAiCredits(account) : true
    if (credits !== true) {
      recordMcpCall(
        { ...auth, endpoint: ENDPOINT, startedAt },
        { statusCode: 402, tool: callLabel, error: 'AI_CREDITS_EXHAUSTED' },
      )
      return withCors(NextResponse.json(
        {
          ok: false,
          error: credits.message,
          code: 'AI_CREDITS_EXHAUSTED',
          currentPlan: credits.currentPlan,
          requiredPlan: credits.requiredPlan,
          // The plans as they are sold ("Free", "Pro"), for the agent to say to its human.
          ...planNamesOf(credits),
          upgradeRequired: true,
          remedy:
            `\`${callLabel}\` uses Backenly's model budget and this month's credits are spent. ` +
            `Tools that do not call Backenly's model still work. ` +
            `Credits reset on the 1st, or upgrade the plan.`,
          retryable: false,
        },
        { status: 402 },
      ))
    }
  }

  // `read_backend_state({section})` resolves to a different underlying tool.
  // The call is still RECORDED as read_backend_state — that is what the agent
  // invoked and what the activity feed should say — but dispatch targets the
  // resolved name.
  let dispatchName = effectiveTool
  const dispatchArgs: Record<string, unknown> = domainArgs ?? args

  // fetch_docs — synthetic read-only tool. Serves the agent-facing docs (the
  // public/llms.txt index, or one topic from public/docs/agents) so a connected
  // host LLM can self-serve context instead of hallucinating the API/tool
  // vocabulary (§9.3). No brain call, no mutation.
  if (tool === 'fetch_docs') {
    const topic = typeof args.topic === 'string' ? args.topic.trim() : ''
    const { markdown, matchedTopic, unknownTopic } = await loadDocs(request, topic)
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 200, tool, mutation: false, summary: matchedTopic ? `docs: ${matchedTopic}` : 'docs: index' },
    )
    return withCors(NextResponse.json({
      ok: true,
      summary: matchedTopic
        ? `Backenly docs — ${matchedTopic}`
        : unknownTopic
          ? `No docs topic "${unknownTopic}"; served the index, which lists every topic`
          : 'Backenly docs index',
      data: {
        topic: matchedTopic ?? null,
        markdown,
        topics: AGENT_DOC_TOPICS.map((t) => t.id),
        ...(unknownTopic ? { unknownTopic } : {}),
      },
      needsUser: false,
      timing: { ms: Date.now() - startedAt, heavy: false },
    }))
  }

  // generate_types — synthetic read-only tool. TypeScript row types straight
  // from the live PostgreSQL catalog, so an agent never hand-writes types that
  // silently drift on the next migration. No brain call, no mutation.
  if (tool === 'generate_types') {
    const format = typeof args.format === 'string' ? args.format.trim().toLowerCase() : 'dts'
    if (!['dts', 'client', 'openapi'].includes(format)) {
      const res = NextResponse.json(
        {
          ok: false,
          error: `Unknown format "${format}". Use "dts" (type declarations), "client" (declarations + a typed client), or "openapi".`,
          code: 'VALIDATION',
        },
        { status: 400 },
      )
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool, error: 'VALIDATION' })
      return withCors(res)
    }

    const { readWorkspaceSchema } = await import('@/lib/typegen/schema-reader')
    const { generateTypes } = await import('@/lib/typegen/type-generator')
    const schema = await readWorkspaceSchema(auth.projectId)
    const types = generateTypes(schema)

    let source = types.source
    let filename = 'backenly.types.ts'
    // Where the generated code calls: the project's own API address, its
    // region's for a project outside the home region.
    const apiOrigin = async () =>
      (await import('@/lib/data-plane/regional')).projectApiOrigin(
        auth.projectId,
        process.env.NEXT_PUBLIC_APP_URL || 'https://backenly.com',
      )
    if (format === 'client') {
      const { generateTypedClient } = await import('@/lib/typegen/client-generator')
      source = generateTypedClient(schema, types, { projectId: auth.projectId, apiUrl: await apiOrigin() }).source
      filename = 'backenly.client.ts'
    } else if (format === 'openapi') {
      const { generateOpenApiSpec } = await import('@/lib/typegen/openapi-generator')
      const project = await prisma.project.findUnique({
        where: { id: auth.projectId },
        select: { name: true },
      })
      source = JSON.stringify(
        generateOpenApiSpec(schema, {
          title: `Backenly API — ${project?.name ?? auth.projectId}`,
          serverUrl: await apiOrigin(),
        }),
        null,
        2,
      )
      filename = 'backenly.openapi.json'
    }

    // A hash of the schema itself (lib/typegen/schema-hash.ts), so "has the
    // schema changed since I generated?" is one comparison. It was taken over
    // the generated text, which carries the time it was generated, and changed
    // on every call.
    const { schemaHash: hashOfSchema } = await import('@/lib/typegen/schema-hash')
    const schemaHash = hashOfSchema(schema)

    const summary = schema.tables.length
      ? `Generated ${format === 'openapi' ? 'an OpenAPI 3.1 spec' : 'TypeScript types'} for ` +
        `${schema.tables.length} table(s): ${types.tableNames.join(', ')}. ` +
        `Save data.source as ${filename}. schemaHash=${schemaHash} — regenerate and compare hashes to ` +
        `detect drift after any migration.`
      : `This project has no tables yet, so there is nothing to type. Create tables first ` +
        `(apply_migration or backend_chat), then call generate_types again.`

    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 200, tool, mutation: false, summary: `types: ${format} (${schema.tables.length} tables)` },
    )
    return withCors(NextResponse.json({
      ok: true,
      summary,
      data: {
        format,
        filename,
        source,
        tableNames: types.tableNames,
        schemaHash,
        generatedAt: schema.generatedAt,
      },
      needsUser: false,
      timing: { ms: Date.now() - startedAt, heavy: false },
    }))
  }

  // check_intent_conformance — synthetic read-only tool. Compares the intent
  // ledger against the live catalog so an agent can verify that a build
  // produced the shape it asked for. No brain call, no mutation.
  if (tool === 'check_intent_conformance') {
    const { checkIntentConformance } = await import('@/lib/autonomy/intent-conformance')
    const report = await checkIntentConformance(auth.projectId)
    const only = typeof args.tableName === 'string' ? args.tableName.toLowerCase().trim() : ''
    const findings = only ? report.findings.filter((f) => f.table === only) : report.findings

    const summary = findings.length === 0
      ? `No drift across ${report.checked} recorded column intent(s).` +
        (report.unverifiable > 0
          ? ` ${report.unverifiable} column(s) have no recorded intent and are unverified, not proven healthy.`
          : '')
      : `${findings.length} conformance issue(s):\n` +
        findings.map((f) => `  • ${f.detail}`).join('\n')

    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 200, tool, mutation: false, summary: `conformance: ${findings.length} finding(s)` },
    )
    return withCors(NextResponse.json({
      ok: true,
      summary,
      data: { ...report, findings },
      needsUser: false,
      timing: { ms: Date.now() - startedAt, heavy: false },
    }))
  }

  // check_sensor_health — synthetic read-only tool. Reports whether the
  // autonomy probes can still detect anything, distinguishing "verified clean"
  // from "has never produced a finding, so its silence proves nothing".
  if (tool === 'check_sensor_health') {
    const { checkSensorHealth, summariseSensorHealth } = await import('@/lib/autonomy/sensor-health')
    const report = await checkSensorHealth(auth.projectId)
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 200, tool, mutation: false, summary: `sensors: ${report.unverified} unverified, ${report.errored} errored` },
    )
    return withCors(NextResponse.json({
      ok: true,
      summary: summariseSensorHealth(report),
      data: report,
      needsUser: false,
      timing: { ms: Date.now() - startedAt, heavy: false },
    }))
  }

  // check_approval — synthetic read-only tool: poll the status of an
  // escalated destructive request (created when backend_chat hits the
  // destructive gate). Scoped to this key's project by construction.
  if (tool === 'check_approval') {
    const id = typeof args.id === 'string' ? args.id.trim() : ''
    if (!id) {
      return withCors(NextResponse.json(
        { ok: false, error: 'check_approval requires { id }', code: 'BAD_BODY' },
        { status: 400 },
      ))
    }
    // A backend_chat run still going answers here too, by the id its "running"
    // answer gave: what has landed, or its result once it is done
    // (lib/ai/brain/runs.ts). Ids are uuids, so the two kinds never collide.
    const { getRun, markDelivered, outcomeOf } = await import('@/lib/ai/brain/runs')
    const run = await getRun(auth.projectId, id)
    if (run) {
      recordMcpCall(
        { ...auth, endpoint: ENDPOINT, startedAt },
        { statusCode: 200, tool, mutation: false, summary: `run ${run.state}` },
      )
      if (run.state === 'running') {
        const { runningBody } = await import('@/lib/mcp/chat-turn')
        return withCors(NextResponse.json({ ...runningBody(run), data: { kind: 'build_run', id: run.id, status: 'running' } }))
      }
      const outcome = await outcomeOf(run)
      await markDelivered(run.id)
      return withCors(NextResponse.json({
        ok: true,
        summary: `Run ${run.id.slice(0, 8)}… is ${run.state}. Its result is in data.result.`,
        data: { kind: 'build_run', id: run.id, status: run.state, result: outcome?.body ?? null },
        needsUser: false,
        timing: { ms: Date.now() - startedAt, heavy: false },
      }))
    }

    const { getApprovalForProject, getParkedActionForProject } = await import('@/lib/mcp/approvals')
    // Two kinds of parked request answer here: destructive-gate approvals
    // (agentApprovalRequest) and executor-gated actions queued as Review
    // Queue findings. Both ids come back from the refusal that parked them.
    const approval =
      (await getApprovalForProject(auth.projectId, id)) ??
      (await getParkedActionForProject(auth.projectId, id))
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: approval ? 200 : 404, tool, mutation: false, summary: approval ? `approval ${approval.status}` : 'approval missing' },
    )
    if (!approval) {
      return withCors(NextResponse.json(
        { ok: false, error: 'No approval request with that id in this project.', code: 'NOT_FOUND' },
        { status: 404 },
      ))
    }
    const guidance: Record<string, string> = {
      pending: 'Still waiting for the human. Poll again in 15-30s, or remind them to open the Review Queue.',
      approved: 'Approved and running now. Poll again in a few seconds for the outcome.',
      executed: 'Approved and executed — the resultSummary describes what changed. Verify with read tools if needed.',
      // `failed` does not promise the backend is unchanged. Approval runs one
      // exact call, and a deploy, merge or data migration can stop part-way
      // without saying which steps took effect, so replaying blind can apply a
      // half-finished change twice.
      failed: 'Approved, but the call did not complete. resultSummary says what it reported. Check the current state with read tools before raising it again, because a call that stops part-way can leave some of its work applied.',
      // Written only by the approval path this one replaced; older rows keep it.
      partial: 'Approved, and SOME changes were applied before the run stopped. Do NOT replay the original request. resultSummary lists exactly what landed; verify with get_table_schema / read_backend_state and ask only for what is still missing.',
      rejected: 'The human rejected this operation. Do not retry it; ask what they want instead.',
      expired: 'The request expired unapproved (24h). Ask the human whether to raise it again.',
    }
    return withCors(NextResponse.json({
      ok: true,
      summary: `Approval ${approval.id.slice(0, 8)}… is ${approval.status}. ${guidance[approval.status] ?? ''}`,
      data: approval,
      needsUser: approval.status === 'pending',
      timing: { ms: Date.now() - startedAt, heavy: false },
    }))
  }

  // ── apply_migration — SQL in, governed typed actions out ───────────────────
  // Writes used to be reachable only as typed tools (create_table, add_column,
  // …), a vocabulary no model has ever seen. Agents sent DDL to `run_query`
  // instead and got NOT_READ_ONLY — the largest single error class on the live
  // key. This accepts the grammar the model already knows and translates it into
  // those same typed actions, so the governance kernel is untouched and only the
  // ergonomics move. See lib/mcp/migration-parser.ts.
  //
  // The parse is all-or-nothing so a migration can never half-apply from a
  // statement we could not translate. Execution then runs the actions in order
  // through the SAME dispatchTool path a typed call would take, so approval
  // gates, the intent ledger and rollback all behave identically.
  if (tool === 'apply_migration') {
    const sql = typeof args.sql === 'string' ? args.sql : ''
    const branchId = typeof args.branchId === 'string' ? args.branchId.trim() : ''

    // On a preview branch: the same parse, check and handlers, applied to the
    // branch's schema only and logged for the merge (lib/branches/migrate.ts).
    // Without a branch: main, unless production is protected, in which case the
    // agent is told exactly how to make the change on a branch instead.
    let outcome: Awaited<ReturnType<typeof applyMigrationToMain>> & { branch?: string; recorded?: string[] }
    if (branchId) {
      const { applyBranchMigration } = await import('@/lib/branches/migrate')
      outcome = await applyBranchMigration(auth.projectId, branchId, sql, auth.userId)
    } else {
      // One DROP TABLE and nothing else is not a migration to run: it is a
      // drop to ask a person for, and is queued for them here with no model
      // in between (parkTableDrop). Written wrongly, it is refused as any
      // unreadable statement is. Before the protection check, because a drop
      // that waits for a person is what protected production asks for
      // (lib/branches/protection.ts).
      // One DROP FUNCTION and nothing else waits for a person the same way.
      const { functionDropRequest } = await import('@/lib/mcp/apply-migration')
      const fnAsked = await functionDropRequest(sql)
      if (fnAsked.ok === false) {
        const refusal = fnAsked as MigrationRefusal
        recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool, error: refusal.code })
        return withCors(NextResponse.json(jsonSafe(refusal), { status: 400 }))
      }
      if (fnAsked.drop) return withCors(await parkFunctionDrop(auth, fnAsked.drop, startedAt))
      const asked = tableDropRequest(sql)
      if (asked.ok === false) {
        const refusal = asked as MigrationRefusal
        recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool, error: refusal.code })
        return withCors(NextResponse.json(jsonSafe(refusal), { status: 400 }))
      }
      if (asked.drop) return withCors(await parkTableDrop(auth, asked.drop, startedAt))
      const { isProductionProtected, branchRequired } = await import('@/lib/branches/protection')
      if (await isProductionProtected(auth.projectId)) {
        const refusal = branchRequired('This migration')
        recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 403, tool, error: refusal.code })
        return withCors(NextResponse.json({ ok: false, ...refusal, applied: [] }, { status: 403 }))
      }
      outcome = await applyMigrationToMain(auth.projectId, auth.userId, sql, {
        agentSurface: true,
        workspaceSchema: workspaceSchemaName(auth.projectId),
      })
      // A step a person reviews first: the migration waits for them, exactly as sent.
      if (!outcome.ok && (outcome as { code?: string }).code === 'NEEDS_REVIEW') {
        return withCors(await parkMigration(auth, sql, outcome as MigrationNeedsReview, startedAt))
      }
    }

    if (!outcome.ok) {
      // Report exactly how far the migration got (see lib/mcp/apply-migration).
      const fail = outcome as MigrationRefusal | MigrationFailure
      recordMcpCall(
        { ...auth, endpoint: ENDPOINT, startedAt },
        {
          statusCode: 400,
          tool,
          mutation: fail.code === 'MIGRATION_FAILED' || fail.code === 'VERIFICATION_FAILED',
          error: fail.code,
          ...('detail' in fail ? { summary: fail.detail } : {}),
        },
      )
      return withCors(NextResponse.json(jsonSafe({
        ...fail,
        ...(outcome.branch ? { branch: outcome.branch, recorded: outcome.recorded ?? [] } : {}),
      }), { status: 400 }))
    }

    const success = outcome as MigrationSuccess & { branch?: string; recorded?: string[] }
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      {
        statusCode: 200,
        tool,
        mutation: true,
        summary: `migration${success.branch ? ` on branch ${success.branch}` : ''}: ${countStatements(success.applied.map((a) => a.statement))} statement(s)`,
      },
    )
    return withCors(NextResponse.json(jsonSafe({
      ok: true,
      summary: success.change
        ? `${success.summary} Recorded as change #${success.change.seq}: checkpointed, applied and ${success.change.verified ? 'verified' : 'not verified (a check could not run)'}.`
        : success.summary,
      data: {
        applied: success.applied,
        ...(success.notes.length ? { notes: success.notes } : {}),
        ...(success.branch ? { branch: success.branch, recorded: success.recorded ?? [] } : {}),
        // The id a restore is requested by: deploy { action: "revert_change", changeId }.
        ...(success.change ? { change: success.change } : {}),
      },
      needsUser: false,
      timing: { ms: Date.now() - startedAt, heavy: true },
    })))
  }

  // ── branch — route `action` to the tool that performs it ──────────────────
  // Four branch tools collapsed into one advertised door to stay inside the
  // ~20-tool selection budget. Routing table is shared with the schema the
  // manifest advertises, so an action we offer can never be one dispatch
  // cannot serve.
  if (tool === 'branch') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : ''
    const target = BRANCH_ACTIONS[action]
    if (!target) {
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool, error: 'UNKNOWN_BRANCH_ACTION' })
      return withCors(NextResponse.json(
        {
          ok: false,
          error: action ? `Unknown branch action "${action}".` : 'branch requires { action }.',
          code: 'UNKNOWN_BRANCH_ACTION',
          supported: Object.keys(BRANCH_ACTIONS),
          hint: 'Start with { "action": "list" } to get branch ids.',
        },
        { status: 400 },
      ))
    }
    // A merge replays the branch's migrations onto PRODUCTION, so it waits for
    // a human: the exact call is parked and runs verbatim once approved.
    if (target === 'merge_branch') {
      return withCors(await parkBranchMerge(auth, String(args.branchId ?? '').trim(), startedAt))
    }
    dispatchName = target
    delete dispatchArgs.action
  }

  // ── read_backend_state on a preview branch: the branch's schema ───────────
  // Only "schema" is branch-scoped. Any other section with a branchId is
  // refused rather than answered for production, which is what an agent asking
  // about its branch would otherwise silently get.
  if (tool === 'read_backend_state' && typeof args.branchId === 'string' && args.branchId.trim()) {
    const section = typeof args.section === 'string' ? args.section.trim().toLowerCase() : ''
    if (section !== 'schema') {
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool, error: 'BRANCH_SECTION_UNSUPPORTED' })
      return withCors(NextResponse.json({
        ok: false,
        code: 'BRANCH_SECTION_UNSUPPORTED',
        error: 'With branchId, read_backend_state answers section "schema" only.',
        hint:
          'Use { "section": "schema", "branchId": "…" }, branch { "action": "diff" } for what changed, or for rows the ' +
          'branch\'s preview endpoint: /api/v2 with a key from branch { "action": "connect", "branchId": "…" }.',
      }, { status: 400 }))
    }
    const branch = await prisma.workspaceBranch.findFirst({
      where: { id: args.branchId.trim(), projectId: auth.projectId, status: 'active' },
      select: { name: true, schemaName: true },
    })
    if (!branch) {
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 404, tool, error: 'BRANCH_NOT_FOUND' })
      return withCors(NextResponse.json({
        ok: false, code: 'BRANCH_NOT_FOUND', error: 'No active preview branch with that id on this project.',
      }, { status: 404 }))
    }
    const { getBackendMetadata } = await import('@/lib/mcp/schema-introspection')
    const meta = await getBackendMetadata(auth.projectId, { branchSchema: branch.schemaName })
    recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 200, tool, mutation: false, summary: `schema of branch ${branch.name}` })
    return withCors(NextResponse.json(jsonSafe({
      ok: true,
      summary: `Schema of preview branch "${branch.name}": ${meta.tables.length} table(s). Auth, storage and functions shown are production's; they are not branch-scoped.`,
      data: { branch: branch.name, ...meta },
      needsUser: false,
      timing: { ms: Date.now() - startedAt, heavy: false },
    })))
  }

  // ── read_backend_state — route `section` to the tool that answers it ───────
  // Collapsed from 26 separate list_*/get_* tools into one enum. The routing
  // table is shared with the schema the manifest advertises, so a section we
  // offer can never be one dispatch cannot serve.
  if (tool === 'read_backend_state' && typeof args.section === 'string' && args.section.trim()) {
    const section = args.section.trim().toLowerCase()
    const target = STATE_SECTIONS[section]
    if (!target) {
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool, error: 'UNKNOWN_SECTION' })
      return withCors(NextResponse.json(
        {
          ok: false,
          error: `Unknown section "${section}".`,
          code: 'UNKNOWN_SECTION',
          supported: Object.keys(STATE_SECTIONS),
          hint: 'Omit `section` for the grounding overview.',
        },
        { status: 400 },
      ))
    }
    dispatchName = target
    delete dispatchArgs.section
  }

  // ── Readiness is a read here ──────────────────────────────────────────────
  // The readiness executor APPLIES fixes (JWT generation, default RLS) unless
  // told `autoFix: false`, and it defaults to fixing. This surface serves it as
  // a read: `read_backend_state {section:"readiness"}` is side-effect free by
  // contract and is offered to read-only keys. So a readiness call over MCP
  // fixes nothing unless a read-write key asks for `autoFix: true` in so many
  // words.
  //
  // Nor does a read-only key start a run of the behavioral checks, which
  // writes test rows (rolled back) and signs a test user up: it gets the latest
  // run's result or the check reported as not run. The executor is told so
  // from the key (keyReadOnly in the dispatch context, below), never from an
  // argument; `rerun` is cleared here as well, so the call reads as what runs.
  if (dispatchName === 'get_readiness') {
    dispatchArgs.autoFix = dispatchArgs.autoFix === true && !auth.readOnly
    dispatchArgs.rerun = dispatchArgs.rerun === true && !auth.readOnly
  }

  // Runtime data tools (db_query/insert/update/delete) live in the catalog but
  // are served by dedicated helpers, not the brain dispatch. Handle them here so
  // an agent can call them through the SAME /api/mcp/tool surface as every other
  // tool (previously they 404'd with "Unknown tool" unless the host knew to hit
  // /api/mcp/db/*). The remote MCP endpoint and the stdio package both call
  // them here; the dedicated /api/mcp/db/* routes remain for older clients.
  // run_query needs no special arm here: it is a brain tool, so the generic
  // dispatchTool path above already serves it from its single definition.
  //
  // The args are parsed with the schemas /api/mcp/db/* use
  // (lib/mcp/db-tool-requests.ts), so a bad call is refused here exactly as it
  // is there, with the offending keys named, and the helper runs on the parsed
  // args rather than on what was sent.

  const DB_TOOLS: Record<DbToolName, (projectId: string, input: any) => Promise<any>> = {
    db_query: dbQuery, db_insert: dbInsert, db_update: dbUpdate, db_delete: dbDelete,
  }
  if (isDbTool(tool)) {
    const parsedArgs = parseMcpBody(DB_TOOL_REQUESTS[tool], args, tool)
    if (!parsedArgs.ok) {
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool, error: parsedArgs.error.code })
      return withCors(NextResponse.json(parsedArgs.error, { status: 400 }))
    }
    const input = parsedArgs.data as { table: string }
    try {
      const result = await DB_TOOLS[tool](auth.projectId, input)
      const mutation = tool !== 'db_query'
      const summary =
        tool === 'db_query' ? `Read ${result.count ?? 0} row(s) from ${input.table}`
        : tool === 'db_insert' ? `Inserted 1 row into ${input.table}`
        : tool === 'db_update' ? `Updated ${result.updated ?? 0} row(s) in ${input.table}`
        : `Deleted ${result.deleted ?? 0} row(s) from ${input.table}`
      recordMcpCall(
        { ...auth, endpoint: ENDPOINT, startedAt },
        { statusCode: 200, tool, mutation, summary },
      )
      return withCors(NextResponse.json(jsonSafe({
        ok: true, summary, data: result, needsUser: false,
        timing: { ms: Date.now() - startedAt, heavy: false },
      })))
    } catch (err) {
      // Same structured contract as the dedicated /api/mcp/db/* routes, so an
      // agent gets identical, self-correctable errors on either surface.
      const body = dbErrorBody(err, DB_TOOL_FAILURE_CODE[tool])
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool, error: body.error })
      return withCors(NextResponse.json(body, { status: 400 }))
    }
  }

  if (isDestructiveTool(tool)) {
    const res = NextResponse.json(
      {
        ok: false,
        error:
          `Tool "${tool}" is destructive and cannot be executed directly over MCP. ` +
          `Instead, describe the operation via backend_chat — it will be parked in the project's ` +
          `Review Queue for human approval, and you'll get an approval id to poll with check_approval.`,
        code: 'DESTRUCTIVE_NEEDS_APPROVAL',
      },
      { status: 403 },
    )
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 403, tool, error: 'DESTRUCTIVE_NOT_ALLOWED' },
    )
    return withCors(res)
  }

  const catalog = catalogByName()
  if (tool === 'backend_chat') {
    return withCors(NextResponse.json(
      {
        ok: false,
        error: 'Use POST /api/mcp/chat for backend_chat — that endpoint runs the brain.',
        code: 'WRONG_ENDPOINT',
      },
      { status: 400 },
    ))
  }
  // Checked against the DISPATCHABLE set, which is wider than the advertised
  // catalog — a client pinned to an older manifest still calls `list_tables`,
  // and 404-ing it would break a working setup for no reliability gain.
  // A domain action's target is admitted by the domain table itself, which is
  // narrower than the dispatchable set (it never names a control-loop tool).
  if (!resolved && !catalog.has(dispatchName)) {
    const res = NextResponse.json(
      {
        ok: false,
        error: `Unknown MCP tool "${tool}". GET /api/mcp/manifest for the list.`,
        code: 'UNKNOWN_TOOL',
      },
      { status: 404 },
    )
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 404, tool, error: 'UNKNOWN_TOOL' },
    )
    return withCors(res)
  }

  const heavy = HEAVY_TOOLS.has(dispatchName)
  // Judged per call, as the brain's loop judges it (isReadOnlyCall): readiness
  // with autoFix installs rules, generates the JWT secret and switches
  // functions off, and was recorded as a read.
  const isMutation = !isReadOnlyCall(dispatchName, dispatchArgs)

  // ── Charge half of the credit contract ────────────────────────────────────
  //
  // Opened around every dispatch, naming the project that pays. Every
  // customer-paid model call issued underneath — the generator's write pass,
  // its repair pass, the functions integrations.connect wires, any model call a
  // future tool makes — holds the account's credits before it is sent and
  // lands in `scope.tokens` after, without that code knowing billing exists
  // (lib/ai/token-meter.ts). This used to be opened for every tool but charged
  // only for MODEL_BACKED_TOOLS, so a tool missing from that list burned
  // tokens the scope counted and the charge then dropped (FN-12, FN-19). A
  // deterministic tool calls no model and is charged nothing.
  //
  // Billed in `finally` because a dispatch that threw still burned the tokens
  // it burned. Fire-and-forget, mirroring the chat route: a billing write must
  // never turn a completed backend change into an error response.
  const tokenScope = createTokenScope({ projectId: auth.projectId })

  try {
    const result = await runInTokenScope(tokenScope, () => dispatchTool(dispatchName, dispatchArgs, {
      projectId: auth.projectId,
      userId: auth.userId,
      apiKeyId: auth.keyId,
      keyReadOnly: auth.readOnly,
      sessionToken: undefined,
      destructiveConfirmed: false,
      // Owner-held MCP key on the direct tool surface: destructive tools are
      // already refused above, so pre-confirm the remaining non-destructive
      // medium-risk build actions (set_env_var, connect_frontend) instead of
      // dead-ending them on an opaque APPROVAL_REQUIRED.
      mcpOwnerConfirmed: true,
      // A coding agent: the protected-production gate applies to schema tools.
      agentSurface: true,
      createdThisTurn: new Set<string>(),
    }))

    // Structured failure code so an MCP agent can branch without parsing prose
    // (agent-native ergonomics). Explicit code from the tool wins; otherwise a
    // generic TOOL_ERROR marks the failure. Success carries none.
    const code = result.ok ? undefined : (result.code ?? 'TOOL_ERROR')
    // A change to a protected production's access rules or function code that
    // waits for a person (lib/branches/live-change-request.ts) is answered as
    // every parked call is: `status` and `approval` at the top, nothing changed.
    const parked = result.ok && result.code === 'AWAITING_APPROVAL'
      ? (result.data as { approval?: { id: string; status: string; poll: string } } | undefined)?.approval ?? null
      : null
    const body = {
      ok: result.ok,
      ...(parked ? { status: 'awaiting_approval' as const, approval: parked } : {}),
      summary: result.summary,
      data: result.data ?? null,
      needsUser: !!result.needsUser,
      ...(code ? { code } : {}),
      // ── `error` must be SET on failure, not just `summary` ─────────────────
      //
      // A failure used to carry its reason in `summary` and leave `error`
      // undefined. That reads fine here and is destroyed one hop away: the
      // client's HTTP layer builds its message from `parsed.error ||
      // parsed.message`, neither of which existed, so it fell through to
      //
      //     "HTTP 400 from /api/mcp/tool (TOOL_ERROR)"
      //
      // — which is verbatim the opaque failure reported from a real build
      // ("identical payload returned HTTP 400 TOOL_ERROR once, succeeded on
      // retry"). The retry looked like flakiness because the message carried
      // nothing that could distinguish a transient fault from a real one.
      //
      // The reason existed the whole time. It was written to a field nobody
      // downstream read.
      ...(result.ok ? {} : { error: result.summary || 'The tool reported failure without a reason.' }),
      timing: { ms: Date.now() - startedAt, heavy },
    }

    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      {
        statusCode: result.ok ? 200 : 400,
        tool: callLabel,
        // A parked call changed nothing.
        mutation: isMutation && !parked,
        summary: parked ? `awaiting approval ${parked.id}` : result.summary,
        error: code,
        data: result.data,
      },
    )

    return withCors(NextResponse.json(jsonSafe(body), { status: result.ok ? 200 : 400 }))
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Tool dispatch failed'
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 500, tool, error: msg },
    )
    return withCors(NextResponse.json(
      { ok: false, error: msg, code: 'DISPATCH_FAILED' },
      { status: 500 },
    ))
  } finally {
    // Charge what the dispatch's customer-paid model calls burned, then close
    // their credit holds. A tool that called no model has neither.
    if (tokenScope.tokens > 0 || tokenScope.holds.length > 0) {
      Promise.all([import('@/lib/entitlements/credit-holds'), import('@/lib/usage/account')])
        .then(async ([{ closeCreditTurn }, { creditAccountOf }]) =>
          closeCreditTurn(await creditAccountOf(auth.projectId), tokenScope, tokenScope.tokens),
        )
        .catch(() => {})
    }
  }
}

function withCors(res: NextResponse): NextResponse {
  for (const [k, v] of Object.entries(corsHeaders())) res.headers.set(k, v)
  return res
}

/**
 * Deep-convert BigInt → Number so a tool result can never crash NextResponse.json
 * ("Do not know how to serialize a BigInt"). A single tool returning a Prisma
 * BigInt column used to 500 the whole endpoint; this makes the surface robust
 * to any tool, present or future.
 */
function jsonSafe<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)),
  )
}

// ── fetch_docs support ────────────────────────────────────────────────────────

/**
 * The agent docs: the index (public/llms.txt) with no topic, or one topic's
 * own file (public/docs/agents/<id>.md, lib/mcp/agent-docs.ts). A topic that is
 * not one gets the index, with the real list first, rather than a guess: the
 * old heading search answered "deploy" with whichever section mentioned it first.
 * Falls back to a terse pointer if the index can't be reached.
 */
async function loadDocs(
  request: NextRequest,
  topic: string,
): Promise<{ markdown: string; matchedTopic: string | null; unknownTopic?: string }> {
  if (topic) {
    const hit = resolveDocTopic(topic)
    const text = hit ? await readPublicDoc(request, agentDocPublicPath(hit.id)) : ''
    if (hit && text) return { markdown: clamp(text, `${AGENT_DOCS_URL}/${hit.id}.md`), matchedTopic: hit.id }
  }

  const index = await readPublicDoc(request, 'llms.txt')
  if (!index) {
    return {
      markdown:
        '# Backenly docs\n\nFull docs: https://backenly.com/llms.txt\n\n' +
        'Use the MCP tools listed in GET /api/mcp/manifest, or call `backend_chat` with a plain-English request.',
      matchedTopic: null,
    }
  }
  if (topic) {
    const hit = resolveDocTopic(topic)
    if (hit) {
      // A real topic whose file this server could not read: say so, not "unknown".
      const note = `The ${hit.id} topic could not be read here; it is at ${AGENT_DOCS_URL}/${hit.id}.md. The index follows.\n\n`
      return { markdown: note + clamp(index, 'https://backenly.com/llms.txt'), matchedTopic: null }
    }
    const note = `There is no docs topic "${topic}". Topics: ${AGENT_DOC_TOPICS.map((t) => t.id).join(', ')}. The index follows.\n\n`
    return { markdown: note + clamp(index, 'https://backenly.com/llms.txt'), matchedTopic: null, unknownTopic: topic }
  }
  return { markdown: clamp(index, 'https://backenly.com/llms.txt'), matchedTopic: null }
}

/**
 * Load a file under public/ the one reliable way (lib/mcp/public-docs.ts: disk,
 * then the absolute app URL), with this request's origin as the last resort.
 * `publicPath` is only ever one of the registry's own paths, never the caller's
 * text.
 */
function readPublicDoc(request: NextRequest, publicPath: string): Promise<string> {
  return readPublicFile(publicPath, [request.nextUrl.origin])
}

function clamp(s: string, url: string): string {
  return s.length <= DOCS_MAX_CHARS ? s : s.slice(0, DOCS_MAX_CHARS) + `\n\n…(truncated — see ${url})`
}

// ── Parking a domain action for a human ─────────────────────────────────────

/** Argument names whose values never belong in a human-facing description. */
const SECRET_ARG = /^(apiKey|authToken|clientSecret|webhookSecret|value|password|secret)$/i

/** "Deploy: rollback (version=3)" — what the human reads on the approval card. */
function describeCall(resolution: Extract<DomainResolution, { kind: 'ok' }>, args: Record<string, unknown>): string {
  const shown = Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${SECRET_ARG.test(k) ? '•••' : typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(', ')
  const text = `${resolution.domain.title}: ${resolution.action}${shown ? ` (${shown})` : ''}`
  return text.length > 280 ? text.slice(0, 277) + '…' : text
}

/**
 * A project-wide realtime disable parked as bare "Realtime: disable" asked
 * the human to approve a blast radius the card never named. Resolve it at
 * park time: every table that would stop streaming, by name.
 */
async function describeRealtimeDisableScope(projectId: string, args: Record<string, unknown>): Promise<string> {
  if (args.tableName || args.table) return ''
  try {
    const { listTablesWithRealtimeTriggers } = await import('@/lib/services/realtimeTriggers')
    const streaming = await listTablesWithRealtimeTriggers(projectId)
    if (streaming.length === 0) return ' — no table is currently streaming, so nothing disconnects'
    return ` — EVERY streaming table stops (${streaming.length}: ${streaming.join(', ')}) and their live subscribers disconnect`
  } catch {
    return ' — every streaming table stops and its live subscribers disconnect'
  }
}

async function parkForApproval(
  auth: McpGuardAuth,
  resolution: Extract<DomainResolution, { kind: 'ok' }>,
  args: Record<string, unknown>,
  startedAt: number,
): Promise<NextResponse> {
  const callLabel = `${resolution.domain.name}.${resolution.action}`
  // Backenly's description of the call, the one the brain's gate gives
  // (lib/mcp/approval-describe.ts): a card read "Connect: revoke_api_key
  // (keyId=ec1b…)", and a person could not tell which key. The tool and its
  // arguments are left only for a call it has no words for.
  const { describeApproval } = await import('@/lib/mcp/approval-describe')
  const danger = await describeApproval(auth.projectId, resolution.target, args).catch(() => null)
  const known = !!danger && danger.target !== `\`${resolution.target}\``
  const scopeNote =
    !known && resolution.target === 'disable_realtime' ? await describeRealtimeDisableScope(auth.projectId, args) : ''
  let described = known ? danger!.target : describeCall(resolution, args) + scopeNote
  let reversible = known ? danger!.reversible : false
  let rowCount: number | null = known ? danger!.rowCount : null
  let toolArgs: Record<string, unknown> = args
  let restore: import('@/lib/changes/recovery').RestoreRequest | undefined
  let versionRestore: import('@/lib/changes/range').VersionRestoreRequest | undefined
  // A restore request names the change and exactly what restoring it would do,
  // measured by Backenly now; one that cannot happen (unknown id, already
  // restored, a later change in the way, expired) is answered now rather than
  // parked for a person to approve into a failure. The parked call carries
  // only what Backenly computed: nothing else the agent sent reaches it.
  if (resolution.target === 'revert_schema_change') {
    const { describeRestoreRequest } = await import('@/lib/changes/recovery')
    const d = await describeRestoreRequest(auth.projectId, String(args.changeId ?? '').trim())
    if (!d.ok) {
      const refused = d as Extract<typeof d, { ok: false }>
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: refused.status, tool: callLabel, error: refused.code })
      return NextResponse.json(
        { ok: false, error: refused.error, code: refused.code, hint: 'deploy { action: "changes" } lists each change with its changeId and whether its previous state can be restored.' },
        { status: refused.status },
      )
    }
    const ok = d as Extract<typeof d, { ok: true }>
    restore = { target: ok.target, rowCount: ok.rowCount, toolArgs: ok.toolArgs }
    described = ok.target
    rowCount = ok.rowCount
    toolArgs = { ...ok.toolArgs }
    // A restore keeps what it removes and is itself recorded: it can be reapplied.
    reversible = true
  }
  // A rollback is a restore to a published version: parked with Backenly's list
  // of the changes it would undo, measured now. A version that does not exist,
  // or that nothing has changed since, is answered now and nothing is queued.
  if (resolution.target === 'rollback_deploy') {
    const { describeVersionRestore } = await import('@/lib/changes/range')
    const d = await describeVersionRestore(auth.projectId, { version: args.version, deploymentId: args.deploymentId })
    if (!d.ok) {
      const refused = d as Extract<typeof d, { ok: false }>
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: refused.status, tool: callLabel, error: refused.code })
      return NextResponse.json(
        { ok: false, error: refused.error, code: refused.code, hint: 'deploy { action: "history" } lists the published versions; deploy { action: "changes" } lists what changed since.' },
        { status: refused.status },
      )
    }
    const ok = d as Extract<typeof d, { ok: true }>
    versionRestore = { target: ok.target, detail: ok.detail, toolArgs: ok.toolArgs }
    described = ok.target
    toolArgs = { ...ok.toolArgs }
    reversible = true
  }
  try {
    const { createApprovalRequest } = await import('@/lib/mcp/approvals')
    const row = await createApprovalRequest({
      projectId: auth.projectId,
      userId: auth.userId,
      apiKeyId: auth.keyId,
      // A rollback card's title is Backenly's sentence; its text is the list.
      message: versionRestore
        ? `Requested by an agent over MCP.\n${versionRestore.detail}`
        : `Requested by an agent over MCP: ${described}`,
      danger: { tool: resolution.target, target: described, rowCount, reversible },
      toolArgs,
      restore,
      versionRestore,
    })
    recordMcpCall(
      { ...auth, endpoint: ENDPOINT, startedAt },
      { statusCode: 200, tool: callLabel, mutation: false, summary: `awaiting approval ${row.id}` },
    )
    return NextResponse.json({
      ok: true,
      status: 'awaiting_approval',
      summary:
        `${described} needs a human's approval and is waiting on the project's Autonomy page. ` +
        `Nothing has changed yet.`,
      approval: {
        id: row.id,
        status: 'pending',
        poll: `check_approval with { "id": "${row.id}" }`,
        note:
          (resolution.target === 'revert_schema_change'
            ? 'Backenly recorded the restore with what it measured it would do; a person approves exactly that, ' +
              'and it runs only if the data still matches. Tell your human it is waiting, '
            : resolution.target === 'rollback_deploy'
              ? 'Backenly recorded the changes restoring to that version would undo; a person approves exactly that ' +
                'list, and it runs only if the history has not changed since. Tell your human it is waiting, '
              : 'The exact call you sent runs verbatim once a human approves it. Tell your human it is waiting, ') +
          'then poll check_approval every 15-30s until it is executed, rejected, failed or expired (24h).',
      },
      needsUser: true,
      timing: { ms: Date.now() - startedAt, heavy: false },
    })
  } catch (err) {
    return notQueued(auth, callLabel, startedAt, err)
  }
}

/**
 * The answer to a call whose approval request was not created. A request
 * Backenly refused (lib/mcp/approvals.ts RequestRefusedError: a card longer
 * than a person can be shown, a merge main has moved under, a change that
 * could not run) carries its own status and code, and sending the same call
 * again gets the same refusal, so it is not retryable. Anything else is a
 * request that could not be written: nothing changed, and the call may be
 * sent again.
 */
async function notQueued(auth: McpGuardAuth, callLabel: string, startedAt: number, err: unknown): Promise<NextResponse> {
  const { RequestRefusedError } = await import('@/lib/mcp/approvals')
  if (err instanceof RequestRefusedError) {
    recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: err.status, tool: callLabel, error: err.code })
    return NextResponse.json(
      { ok: false, code: err.code, error: err.message, retryable: false, hint: 'Nothing was queued and nothing changed.' },
      { status: err.status },
    )
  }
  const message = err instanceof Error ? err.message : 'Could not create the approval request.'
  recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 500, tool: callLabel, error: 'APPROVAL_FAILED' })
  return NextResponse.json(
    { ok: false, error: message, code: 'APPROVAL_FAILED', retryable: true, hint: 'Nothing was changed. Retry the call.' },
    { status: 500 },
  )
}

/**
 * branch { action: "merge" }: park the merge for a human.
 *
 * The approval card names the statements that will reach production, read from
 * the branch's log now, so the human approves what they can see. A branch
 * whose migrations conflict with main is refused here rather than parked: the
 * merge would be refused anyway, and a human should not be asked to approve
 * something that cannot run.
 */
/**
 * An agent's migration on production with a step a person reviews first
 * (lib/mcp/apply-migration.ts, REVIEWED_BEFORE_PRODUCTION), held in the
 * project's approval queue. The request keeps the SQL exactly as sent, and
 * the card lists its statements; approving runs that SQL as one governed
 * change under the approver's name, so it is restorable like any other.
 */
async function parkMigration(auth: McpGuardAuth, sql: string, review: MigrationNeedsReview, startedAt: number): Promise<NextResponse> {
  const callLabel = 'apply_migration'
  const target = 'Apply a migration to production'
  try {
    const { createApprovalRequest } = await import('@/lib/mcp/approvals')
    const row = await createApprovalRequest({
      projectId: auth.projectId,
      userId: auth.userId,
      apiKeyId: auth.keyId,
      message:
        `Requested by an agent over MCP: ${target}. ${review.reasons.join(' ')} ` +
        `These statements will be applied to production, in order:\n${review.statements.map((s) => `  ${s}`).join('\n')}`,
      danger: { tool: 'apply_migration', target, rowCount: null, reversible: true },
      toolArgs: { sql },
      // The card as data, one entry per statement: stored whole, as every card
      // Backenly composes is, since approving runs every statement on it. Its
      // text used to be cut at 4,000 characters with no mark.
      card: {
        v: 1,
        prose: review.reasons.join(' '),
        linesTitle: 'These statements will be applied to production, in order:',
        lines: [...review.statements],
      },
    })
    recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 200, tool: callLabel, mutation: false, summary: `awaiting approval ${row.id}` })
    return NextResponse.json({
      ok: true,
      status: 'awaiting_approval',
      summary:
        `${review.error.replace(/ Nothing was applied\.$/, '')} ${review.reasons.join(' ')} It is waiting for a person on the ` +
        `project's Autonomy page, and runs exactly as sent once they approve it. Nothing has changed yet.`,
      data: { statements: review.statements },
      approval: {
        id: row.id,
        status: 'pending',
        poll: `check_approval with { "id": "${row.id}" }`,
        note:
          'Tell your human it is waiting, then poll check_approval every 15-30s until it is executed, rejected, ' +
          'failed or expired (24h). Do not send the migration again meanwhile.',
      },
      needsUser: true,
      timing: { ms: Date.now() - startedAt, heavy: false },
    })
  } catch (err) {
    return notQueued(auth, callLabel, startedAt, err)
  }
}

/**
 * `DROP TABLE <name>` sent to apply_migration on production, on its own: the
 * drop is queued for a person's approval as the exact call `drop_table
 * { tableName }`, the call backend_chat queues when it is asked to drop a
 * table. Approving runs it verbatim, as one governed change that keeps the
 * table's rows, so restoring the change brings it back.
 *
 * No model reads the request, so it uses no AI credits: asked through
 * backend_chat, queueing one drop cost about 60 (production QA, 2026-11-27,
 * report 98). A table that is not there is answered now and nothing is queued:
 * a person should not be asked to approve what cannot run.
 */
async function parkTableDrop(
  auth: McpGuardAuth,
  drop: { tableName: string; ifExists: boolean },
  startedAt: number,
): Promise<NextResponse> {
  const callLabel = 'apply_migration'
  const { tableName } = drop
  try {
    const there = await existingTables(auth.projectId, workspaceSchemaName(auth.projectId), [tableName])
    if (!there.has(tableName)) {
      if (drop.ifExists) {
        recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 200, tool: callLabel, mutation: false, summary: 'nothing to drop' })
        return NextResponse.json({
          ok: true,
          summary: `There is no table "${tableName}", so there is nothing to drop. Nothing changed, and nothing waits for approval.`,
          applied: [],
          timing: { ms: Date.now() - startedAt, heavy: false },
        })
      }
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool: callLabel, error: 'TABLE_NOT_FOUND' })
      return NextResponse.json(
        {
          ok: false,
          code: 'TABLE_NOT_FOUND',
          error: `There is no table "${tableName}" in this project. Nothing was changed, and nothing waits for approval.`,
          hint: 'read_backend_state { "section": "tables" } lists the tables.',
          applied: [],
        },
        { status: 400 },
      )
    }

    const { describeApproval } = await import('@/lib/mcp/approval-describe')
    const danger = await describeApproval(auth.projectId, 'drop_table', { tableName })
    const rows = typeof danger.rowCount === 'number' ? ` It holds ${danger.rowCount} row${danger.rowCount === 1 ? '' : 's'}.` : ''
    const { createApprovalRequest } = await import('@/lib/mcp/approvals')
    const row = await createApprovalRequest({
      projectId: auth.projectId,
      userId: auth.userId,
      apiKeyId: auth.keyId,
      message: `Requested by an agent over MCP: drop ${danger.target}.${rows}`,
      danger: { tool: 'drop_table', target: danger.target, rowCount: danger.rowCount, reversible: danger.reversible },
      toolArgs: { tableName },
    })
    recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 200, tool: callLabel, mutation: false, summary: `awaiting approval ${row.id}` })
    return NextResponse.json({
      ok: true,
      status: 'awaiting_approval',
      summary:
        `Dropping ${danger.target} needs a person's approval and is waiting on the project's Autonomy page.${rows} ` +
        `Nothing has changed yet. No AI credits were used.`,
      data: { tableName, rowCount: danger.rowCount, reversible: danger.reversible },
      approval: {
        id: row.id,
        status: 'pending',
        poll: `check_approval with { "id": "${row.id}" }`,
        note:
          'The drop runs once a person approves it, and not before. Tell your human it is waiting, then poll ' +
          'check_approval every 15-30s until it is executed, rejected, failed or expired (24h). Do not send it again meanwhile.',
      },
      needsUser: true,
      timing: { ms: Date.now() - startedAt, heavy: false },
    })
  } catch (err) {
    return notQueued(auth, callLabel, startedAt, err)
  }
}

/**
 * `DROP FUNCTION <name>(<types>)` sent to apply_migration on its own: queued
 * for a person's approval as the exact call `drop_sql_function`, which is
 * destructive (lib/ai/brain/tools.ts): apps calling the function at /rpc/{name}
 * stop working. Approving runs it as one governed change, which restoring
 * puts back. A function that is not there, or is not one of the project's
 * own, is answered now and nothing is queued.
 */
async function parkFunctionDrop(
  auth: McpGuardAuth,
  drop: { name: string; argTypes: string[] | null; ifExists: boolean },
  startedAt: number,
): Promise<NextResponse> {
  const callLabel = 'apply_migration'
  try {
    const { sqlFunctionsAvailable } = await import('@/lib/sql-functions/role')
    const { projectFunctionToDrop, SQL_FUNCTIONS_UNAVAILABLE, SQL_FUNCTIONS_UNAVAILABLE_MESSAGE } = await import('@/lib/sql-functions/execute')
    if (!(await sqlFunctionsAvailable(auth.projectId))) {
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool: callLabel, error: SQL_FUNCTIONS_UNAVAILABLE })
      return NextResponse.json({ ok: false, code: SQL_FUNCTIONS_UNAVAILABLE, error: SQL_FUNCTIONS_UNAVAILABLE_MESSAGE, applied: [] }, { status: 400 })
    }
    const found = await projectFunctionToDrop(auth.projectId, drop.name, drop.argTypes)
    if (!found.ok) {
      const miss = found as { result: { code?: string; message: string }; missing?: boolean }
      if (miss.missing && drop.ifExists) {
        recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 200, tool: callLabel, mutation: false, summary: 'nothing to drop' })
        return NextResponse.json({
          ok: true,
          summary: `There is no function ${drop.name} in this project, so there is nothing to drop. Nothing changed, and nothing waits for approval.`,
          applied: [],
          timing: { ms: Date.now() - startedAt, heavy: false },
        })
      }
      recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 400, tool: callLabel, error: miss.result.code })
      return NextResponse.json(
        { ok: false, code: miss.result.code, error: `${miss.result.message} Nothing was changed, and nothing waits for approval.`, applied: [] },
        { status: 400 },
      )
    }
    const ok = found as { ok: true; signature: string }
    const toolArgs = { name: drop.name, ...(drop.argTypes ? { argTypes: drop.argTypes } : {}) }
    const { describeApproval } = await import('@/lib/mcp/approval-describe')
    const danger = await describeApproval(auth.projectId, 'drop_sql_function', { ...toolArgs, signature: ok.signature })
    const { createApprovalRequest } = await import('@/lib/mcp/approvals')
    const row = await createApprovalRequest({
      projectId: auth.projectId,
      userId: auth.userId,
      apiKeyId: auth.keyId,
      message:
        `Requested by an agent over MCP: drop ${danger.target}. It waits for a person because apps calling ` +
        `/rpc/${drop.name} stop working once it is gone; restoring the change in History puts it back.`,
      danger: { tool: 'drop_sql_function', target: danger.target, rowCount: null, reversible: danger.reversible },
      toolArgs,
    })
    recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 200, tool: callLabel, mutation: false, summary: `awaiting approval ${row.id}` })
    return NextResponse.json({
      ok: true,
      status: 'awaiting_approval',
      summary:
        `Dropping ${danger.target} needs a person's approval and is waiting on the project's Autonomy page: apps ` +
        `calling /rpc/${drop.name} stop working once it is gone. Nothing has changed yet. No AI credits were used.`,
      data: { function: drop.name, signature: ok.signature, reversible: danger.reversible },
      approval: {
        id: row.id,
        status: 'pending',
        poll: `check_approval with { "id": "${row.id}" }`,
        note:
          'The drop runs once a person approves it, and not before. Tell your human it is waiting, then poll ' +
          'check_approval every 15-30s until it is executed, rejected, failed or expired (24h). Do not send it again meanwhile.',
      },
      needsUser: true,
      timing: { ms: Date.now() - startedAt, heavy: false },
    })
  } catch (err) {
    return notQueued(auth, callLabel, startedAt, err)
  }
}

async function parkBranchMerge(auth: McpGuardAuth, branchId: string, startedAt: number): Promise<NextResponse> {
  const callLabel = 'branch.merge'
  const refuse = (status: number, body: Record<string, unknown>) => {
    recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: status, tool: callLabel, error: String(body.code) })
    return NextResponse.json({ ok: false, ...body }, { status })
  }
  // The card's statements, what they do to production's rows and what Backenly
  // adds, and the pinned list approval replays (lib/branches/merge-request.ts).
  const { mergeRequest } = await import('@/lib/branches/merge-request')
  const m = await mergeRequest(auth.projectId, branchId, 'Requested by an agent over MCP')
  if (m.kind === 'refused') {
    return refuse(m.status, { code: m.code, error: m.error, ...(m.hint ? { hint: m.hint } : {}) })
  }
  const target = m.target
  try {
    const { createApprovalRequest } = await import('@/lib/mcp/approvals')
    const row = await createApprovalRequest({
      projectId: auth.projectId,
      userId: auth.userId,
      apiKeyId: auth.keyId,
      message: m.message,
      // One governed change: restoring it puts production back as it was before the merge.
      danger: { tool: 'merge_branch', target, rowCount: null, reversible: true },
      // The replay is held to exactly these statements (MERGE_STALE otherwise):
      // the card's text and the executed DDL are the same list by construction.
      toolArgs: m.toolArgs,
      // Backenly's own card, just built: taken as given, not built again.
      merge: m,
    })
    recordMcpCall({ ...auth, endpoint: ENDPOINT, startedAt }, { statusCode: 200, tool: callLabel, mutation: false, summary: `awaiting approval ${row.id}` })
    // The row security and functions staged on the branch ride the same merge,
    // after the statements, and are pinned with them.
    const rls = m.staged.filter((s) => s.kind === 'rls').length
    const functions = m.staged.length - rls
    const steps = m.staged.length
      ? `, then ${[rls ? `${rls} staged row-security step(s)` : '', functions ? `${functions} staged function(s)` : ''].filter(Boolean).join(' and ')}`
      : ''
    return NextResponse.json({
      ok: true,
      status: 'awaiting_approval',
      summary:
        `${target} needs a human's approval and is waiting on the project's Autonomy page. ` +
        `${m.migrations.length} statement(s)${steps} will reach production when it is approved. Nothing has changed yet.`,
      data: {
        branch: m.branch,
        migrations: m.migrations,
        ...(m.staged.length ? { staged: m.staged.map((s) => ({ seq: s.seq, kind: s.kind, label: s.label, lines: s.lines, digest: s.digest })) } : {}),
      },
      approval: {
        id: row.id,
        status: 'pending',
        poll: `check_approval with { "id": "${row.id}" }`,
        note:
          'The merge runs exactly as requested once a human approves it. Tell your human it is waiting, ' +
          'then poll check_approval every 15-30s until it is executed, rejected, failed or expired (24h).',
      },
      needsUser: true,
      timing: { ms: Date.now() - startedAt, heavy: false },
    })
  } catch (err) {
    // A card too long to put in front of a person (REQUEST_TOO_LONG, 413) is
    // Backenly's refusal of this merge, not a failure to write it: answered as
    // such, never as a retryable 500.
    return notQueued(auth, callLabel, startedAt, err)
  }
}

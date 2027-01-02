/**
 * What both MCP transports serve, defined once.
 *
 * Backenly is reached over MCP two ways: the remote endpoint (app/api/mcp) and
 * the stdio package (packages/mcp-server), which runs on the user's machine and
 * cannot import this repository. They used to carry their own copies of the
 * instructions, the resource list and the result shape, and the copies had
 * drifted: the remote endpoint served no resources at all, and a failed call
 * reached an agent as JSON over one transport and as prose over the other.
 *
 * The remote endpoint uses these directly. The stdio package receives the same
 * instructions and resources through /api/mcp/manifest, and shapes results with
 * the same rule, so what an agent sees does not depend on how it connected.
 */

import type { CallToolResult } from '@modelcontextprotocol/server'
import { leanForAgent } from '@/lib/mcp/agent-response'

/** A readable view of live project state, read through a side-effect free tool. */
export interface McpResourceDescriptor {
  uri: string
  name: string
  description: string
  mimeType: 'application/json'
  /** The read-only tool the read delegates to. */
  tool: string
}

export const MCP_RESOURCES: McpResourceDescriptor[] = [
  { uri: 'backenly://state', name: 'Live backend state', description: 'Tables, APIs, auth status, storage buckets, RLS policies, integrations. Read this first to ground every decision.', mimeType: 'application/json', tool: 'read_backend_state' },
  { uri: 'backenly://tables', name: 'Tables', description: 'Every table in this project with column and row counts.', mimeType: 'application/json', tool: 'list_tables' },
  { uri: 'backenly://apis', name: 'REST endpoints', description: 'Every REST endpoint the project serves (method and path).', mimeType: 'application/json', tool: 'list_apis' },
  { uri: 'backenly://buckets', name: 'Storage buckets', description: 'Storage buckets with their visibility and file counts.', mimeType: 'application/json', tool: 'list_buckets' },
  { uri: 'backenly://triggers', name: 'Event triggers', description: 'Insert, update and delete triggers and their actions.', mimeType: 'application/json', tool: 'list_triggers' },
  { uri: 'backenly://rls', name: 'RLS policies', description: 'Row-level security policies on every table.', mimeType: 'application/json', tool: 'list_permissions' },
  { uri: 'backenly://functions', name: 'Functions', description: 'Server-side functions: triggers, schedules, on/off state.', mimeType: 'application/json', tool: 'list_ai_functions' },
  { uri: 'backenly://deploy', name: 'Deploy status', description: 'The live version, when it shipped and its state.', mimeType: 'application/json', tool: 'get_deploy_status' },
  { uri: 'backenly://metrics', name: 'Performance metrics', description: 'Request rate, p50/p95 latency and error rate over the last 24 hours.', mimeType: 'application/json', tool: 'get_metrics' },
  { uri: 'backenly://errors', name: 'Recent errors', description: 'Recent 5xx errors grouped by endpoint, with status, message and count.', mimeType: 'application/json', tool: 'get_errors' },
  { uri: 'backenly://usage', name: 'Plan usage', description: 'Account usage this month across all projects, against plan limits, with the month-end projection, estimated overage and spend limit. Read-only.', mimeType: 'application/json', tool: 'get_usage' },
]

/** The resource list as MCP serves it: the delegate tool is an implementation detail. */
export function publicResources(): Array<Omit<McpResourceDescriptor, 'tool'>> {
  return MCP_RESOURCES.map(({ tool: _tool, ...r }) => r)
}

/**
 * The brief an MCP host injects on connect. Short on purpose: it costs context
 * in every session, so it earns its place by getting the agent to confirm the
 * connection, know what it can do, and ground itself before changing anything.
 *
 * The key rule is here, not only in the docs, because the agent already holds
 * its MCP key when it starts writing an app, and an agent that was never told
 * otherwise put that key in the frontend (lib/security/key-placement.ts).
 */
export function buildMcpInstructions(
  projectLabel: string,
  toolCount: number | null,
  caller: { readOnly?: boolean; via?: 'oauth' | 'key'; firstBuild?: boolean } = {},
): string {
  const project = projectLabel ? `"${projectLabel}"` : 'this project'
  const via = toolCount ? `${toolCount} Backenly tools` : 'Backenly’s governed tools'
  if (caller.readOnly) return readOnlyInstructions(project, via, caller.via)
  return [
    `Backenly is connected. You now have live, governed access to ${project}'s backend`,
    `through ${via} and the backenly:// resources, with no backend code required.`,
    ``,
    `WHAT YOU CAN BUILD: database tables, REST APIs, auth and end-user accounts, file storage,`,
    `realtime, webhooks, row-level-security policies and server-side functions. Each dashboard`,
    `section has one tool with an \`action\` (auth, storage, functions, realtime, integrations,`,
    `monitoring, autonomy, webhooks, deploy, connect). Every change is planned, verified and`,
    `journaled; destructive or high-risk actions wait for a human's approval.`,
    ``,
    `ON YOUR FIRST REPLY of this session, briefly tell the user Backenly is connected to`,
    `${project} and ask what they'd like to build or change. Keep it to a sentence or two.`,
    ``,
    `OPERATING RULES:`,
    `- Ground decisions in real state: read backenly://state or call read_backend_state before`,
    `  proposing or making changes. Never guess at tables or config.`,
    `- For precise work use run_query, apply_migration, set_rls, db_* and the section tools. Use`,
    `  backend_chat for what you would rather describe than specify.`,
    `- To build an app, design its whole data model first, every table its features need with their`,
    `  foreign keys, and send it as ONE apply_migration: one governed, reversible change, with REST and`,
    `  row-level security on every table. Then a storage bucket for each kind of upload, and auth and`,
    `  realtime where the features need them. On a protected production, apply it on a preview branch`,
    `  and merge it; a person approves the merge.`,
    ...(caller.firstBuild
      ? [
          `- ${project} is empty, and its owner has let your first build go live: send the whole data model`,
          `  as one apply_migration WITHOUT a branchId, then those tables' rules with set_rls. This holds for`,
          `  one migration. After it, changes go through a preview branch and a merge as above.`,
        ]
      : []),
    `- A response that carries \`next\` did not finish the request: make that call to carry it on.`,
    `- Your connection key (mcp_live_…) drives these tools only; the runtime API refuses it. Never`,
    `  put it in app code or an app's env. An app's key comes from connect { action: "create_api_key" }:`,
    `  publishable and safe in a browser. A server's service-role key is created by your human in`,
    `  Settings, never by an agent.`,
    `- Never fabricate results. If a tool returns nothing or errors, say so plainly.`,
  ].join('\n')
}

/**
 * How a person gives a read-only OAuth connection write access, step by step,
 * in the words the consent screen (app/mcp/authorize/ConsentForm.tsx) and the
 * agents list use. This is what the agent tells them, in its read-only brief
 * and when a write is refused (lib/mcp/guard.ts).
 */
export const READ_WRITE_BY_SIGNING_IN_AGAIN =
  'a project admin signs in from the agent again and chooses "Read and write" on the Backenly approval screen ' +
  '(in Claude Code: run /mcp, pick backenly, choose Re-authenticate), then disconnects the read-only connection ' +
  'under the project → Connect → Agents (⋯ → Disconnect)'

/**
 * The brief for a read-only connection: what it can read, and how a person
 * gives it write access. It used to get the read-write brief, which told the
 * agent to build with apply_migration, set_rls and db_*, tools a read-only
 * connection does not have (production audit, 2026-12-05).
 */
function readOnlyInstructions(project: string, via: string, credential: 'oauth' | 'key' | undefined): string {
  const widen = credential === 'oauth'
    ? READ_WRITE_BY_SIGNING_IN_AGAIN
    : 'a person issues a read-write MCP key under the project → Connect → Agents'
  return [
    `Backenly is connected, read-only. You can read ${project}'s backend through ${via} and the`,
    `backenly:// resources; nothing you call changes it.`,
    ``,
    `WHAT YOU CAN READ: the state of every section (read_backend_state, and the read actions of each`,
    `section tool), a table's columns, keys, constraints and row-level security (get_table_schema),`,
    `read-only SQL (run_query), TypeScript types (generate_types) and the docs (fetch_docs).`,
    ``,
    `ON YOUR FIRST REPLY of this session, briefly tell the user Backenly is connected to ${project}`,
    `with read-only access and ask what they'd like to look into. Keep it to a sentence or two.`,
    ``,
    `OPERATING RULES:`,
    `- Ground answers in real state: read backenly://state or call read_backend_state. Never guess at`,
    `  tables or config.`,
    `- To change anything (tables, rules, functions, keys), this connection needs write access, which`,
    `  only a person grants: ${widen}. Say so rather than attempting a change.`,
    `- Never put this connection's key in app code; the runtime API refuses it.`,
    `- Never fabricate results. If a tool returns nothing or errors, say so plainly.`,
  ].join('\n')
}

/** A tools/call result: the same object as text, for older clients, and as structuredContent. */
export type McpToolResult = CallToolResult & {
  content: Array<{ type: 'text'; text: string }>
  structuredContent: Record<string, unknown>
  isError: boolean
}

/**
 * Shape a handler's JSON body into a tools/call result.
 *
 * The body goes through leanForAgent, then out twice: as text, which every
 * client reads, and as structuredContent, which a client can read field by
 * field (ok, code, retryable, applied, partial, approval, …). Nothing is added
 * to it here: a field the handler did not send stays absent.
 *
 * A failure also gets a second text block saying what its fields mean for the
 * next step (see failureGuidance), which is what the stdio package used to send
 * in place of the body.
 */
export function shapeToolResult(body: unknown, ok: boolean): McpToolResult {
  const lean = leanForAgent(body)
  const guidance = ok ? null : failureGuidance(lean)
  return {
    content: [
      { type: 'text', text: JSON.stringify(lean, null, 2) },
      ...(guidance ? [{ type: 'text' as const, text: guidance }] : []),
    ],
    structuredContent: lean,
    isError: !ok,
  }
}

/**
 * What a failed result means for an agent's next step, read only from the
 * fields the handler sent. A field that is absent says nothing, so a body with
 * none of them gets no guidance rather than a guess.
 *
 * What already landed comes first: retrying a partly applied run duplicates
 * whatever succeeded, which is worse than the original failure.
 */
export function failureGuidance(lean: Record<string, unknown>): string | null {
  const parts: string[] = []

  const applied = Array.isArray(lean.applied) ? lean.applied : []
  const trail = Array.isArray(lean.whatRanBeforeItFailed) ? lean.whatRanBeforeItFailed : []
  const toolsRun = Array.isArray(lean.toolsRun) ? lean.toolsRun : []
  if (applied.length) {
    const named = applied.map((a) => (typeof a === 'string' ? a : (a as { summary?: string })?.summary ?? JSON.stringify(a)))
    parts.push(`ALREADY APPLIED, do not repeat: ${named.join('; ')}. Verify with read_backend_state and ask only for what is missing.`)
  } else if (lean.partial === false) {
    parts.push('Nothing was applied.')
  } else if (toolsRun.length || trail.length) {
    parts.push('Steps ran before it stopped, so some of this may already be applied: check with read_backend_state before retrying.')
  }

  // A request that stopped with work left names the call that carries it on.
  // That call, not a retry or a different request, is the next step.
  const next = lean.next && typeof lean.next === 'object' ? (lean.next as Record<string, unknown>) : null
  if (next && typeof next.tool === 'string') {
    const wait = typeof next.afterMs === 'number' ? ` in about ${Math.round(next.afterMs / 1000)}s` : ''
    const why = typeof next.why === 'string' ? ` ${next.why}` : ''
    parts.push(`Next: call ${next.tool} with ${JSON.stringify(next.arguments ?? {})}${wait}.${why}`)
  } else if (lean.retryable === true) {
    const ms = typeof lean.retryAfterMs === 'number' ? lean.retryAfterMs : null
    parts.push(`This is transient: the same request is worth retrying after ${ms ? `${Math.round(ms / 1000)}s` : 'a moment'}.`)
  } else if (lean.retryable === false) {
    parts.push('Retrying the identical request will fail the same way; change the request.')
  }

  if (!lean.error && !lean.summary) {
    parts.push('The server reported a failure without a reason, which is itself a bug worth reporting.')
  }

  return parts.length ? parts.join(' ') : null
}

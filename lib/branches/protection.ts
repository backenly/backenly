/**
 * Protected production: on a protected project, a coding agent changes the
 * schema, the row-level security and the function code on a preview branch,
 * and production receives them only through a merge a human approved. A change
 * to access rules or function code an agent makes without a branch waits for
 * a human instead.
 *
 * What the coding agent's door does there:
 *   - a schema tool (GATED_SCHEMA_TOOLS), or apply_migration, without a branch
 *     is refused with BRANCH_REQUIRED, naming the branch to use;
 *   - set_rls and functions deploy_code take a branchId: the rules are
 *     installed on the branch and the code is checked there, both are logged,
 *     and the merge replays them after the schema, as one governed change
 *     (lib/branches/staged-steps.ts). backend_chat stages its own set_rls and
 *     add_rls on its turn's branch (lib/branches/build-branch.ts);
 *   - set_rls, add_rls, deploy_code, generate_function and create_cron_job
 *     (GATED_LIVE_TOOLS) without a branch are not applied: each is parked for a
 *     person with its exact arguments (lib/mcp/approvals.ts), and a person's
 *     approval runs that call verbatim. Unprotected projects run them as before;
 *   - integrations connect stores its key and wires no function, and readiness
 *     with autoFix leaves the rules of tables that have none: runExecutor
 *     (lib/ai/brain/tools.ts) tells the executor so, from the door and the
 *     project, and each answer says what was left and how to ask for it.
 *
 * The gate is the coding agent's door, not every door:
 *   - a human in the dashboard is the reviewer, so their changes are not gated;
 *   - autonomy's own governed fixes have their own guardrails and approvals;
 *   - row writes (db_insert/update/delete) are data, not schema;
 *   - destructive schema tools (drop_table, drop_column) already wait for a
 *     human, which is what protection asks for;
 *   - a merge replay, and any call a human approved, runs without the agent
 *     flag and so is not gated either.
 *
 * Backenly Cloud only. A self-hosted install has no branches, so protection
 * there would leave an agent no way to change the schema at all; it is never
 * reported as on, whatever the column says.
 */

import { prisma } from '@/lib/db/prisma'
import { isCloudEdition } from '@/lib/edition/cloud-only'

export const BRANCH_REQUIRED = 'BRANCH_REQUIRED'

/** The answer a call parked for a person gives, so an agent can branch on it. */
export const AWAITING_APPROVAL = 'AWAITING_APPROVAL'

/** Brain tools that change the schema without waiting for a human. */
export const GATED_SCHEMA_TOOLS: ReadonlySet<string> = new Set([
  'create_table',
  'add_column',
  'create_index',
  'rename_column',
  'add_constraint',
  'enable_vector_search',
  'run_data_migration',
  'enable_teams',
])

/**
 * Brain tools that change production's access rules or the code its functions
 * run without waiting for a human. On a protected production an agent's call
 * to one of them without a branch waits for a person. create_cron_job is
 * functions { action: "schedule" }: Backenly's model writes a function's code
 * for it, as generate_function's does.
 */
export const GATED_LIVE_TOOLS: ReadonlySet<string> = new Set([
  'set_rls',
  'add_rls',
  'deploy_function_code',
  'generate_function',
  'create_cron_job',
])

/** The row-security tools among them, which backend_chat stages on its turn's branch. */
const RLS_TOOLS: ReadonlySet<string> = new Set(['set_rls', 'add_rls'])

/**
 * fix_backend targets that rewrite production's schema or row security: table
 * (recreates a table and applies its rules), auth (recreates the users table)
 * and workflow (applies rules). On a protected production an agent's repair of
 * one of them is refused, and resolve_finding puts a found problem's fix where
 * a person approves it. The other targets change neither.
 */
export const HELD_REPAIRS: ReadonlySet<string> = new Set(['table', 'auth', 'workflow'])

const CACHE_TTL_MS = 15_000
const cache = new Map<string, { protectedProduction: boolean; at: number }>()

/** Whether an agent must use a branch to change this project's schema. */
export async function isProductionProtected(projectId: string): Promise<boolean> {
  if (!isCloudEdition()) return false
  const hit = cache.get(projectId)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.protectedProduction
  const row = await prisma.project.findUnique({ where: { id: projectId }, select: { protectedProduction: true } })
  const protectedProduction = row?.protectedProduction === true
  cache.set(projectId, { protectedProduction, at: Date.now() })
  return protectedProduction
}

/** Forget a project's cached setting, after the owner changes it. */
export function forgetProtection(projectId?: string): void {
  if (projectId) cache.delete(projectId)
  else cache.clear()
}

/** The refusal an agent gets, naming the exact next call. */
export function branchRequired(what: string): { code: typeof BRANCH_REQUIRED; error: string; hint: string } {
  return {
    code: BRANCH_REQUIRED,
    error:
      `${what} was not applied: this project's production is protected, so schema changes are made on a ` +
      `preview branch and reach production through a merge a human approves.`,
    hint:
      'Create one with branch { "action": "create", "name": "<change>" }, apply the change with ' +
      'apply_migration { "sql": "…", "branchId": "<id>" }, test it against the branch\'s preview endpoint, ' +
      'then branch { "action": "merge", "branchId": "<id>" } to request the merge.',
  }
}

/**
 * Whether this call, on this door, waits for a person rather than changing
 * production: an agent's set_rls, add_rls, deploy_code, generate_function or
 * create_cron_job on a protected production, not staged on a branch. A call
 * with a branchId to a tool that has a branch form stages on that branch
 * instead, and backend_chat's row security stages on its turn's branch
 * (`buildBranch`), so neither waits here. A branchId on a tool with no branch
 * form (generate_function, create_cron_job) stages nothing, so it waits: an
 * argument the tool does not take never lets a call past the gate.
 */
export async function liveChangeWaits(
  name: string,
  args: Record<string, unknown>,
  ctx: { projectId: string; agentSurface?: boolean; buildBranch?: unknown },
): Promise<boolean> {
  if (!ctx.agentSurface || !GATED_LIVE_TOOLS.has(name)) return false
  const { stepKindOf } = await import('./staged-steps')
  if (stepKindOf(name) && typeof args.branchId === 'string' && args.branchId.trim()) return false
  if (ctx.buildBranch && RLS_TOOLS.has(name)) return false
  return isProductionProtected(ctx.projectId)
}

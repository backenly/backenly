/**
 * auth { action: "enable_teams", branchId }: teams built on a preview branch,
 * for the merge a person approves, on a project whose production is protected.
 *
 * enable_teams is a schema change (lib/branches/protection.ts
 * GATED_SCHEMA_TOOLS), so an agent's call without a branch is refused there.
 * It had no branch form either: the call with a branchId was refused as an
 * argument it does not take, so a protected production could not have teams
 * from any door (production audit, 2026-12-05). With a branchId it is built
 * from the two forms a branch already carries to production:
 *
 *   - the three tables, as the statements enable_teams' own CREATE_TABLE
 *     calls stand for, and the indexes its lookups use, applied as a branch
 *     migration (./migrate.ts), which the merge replays through
 *     apply_migration's production path;
 *   - the teams rules on each of them, staged as add_rls with the executor's
 *     `teams` template (./staged-steps.ts), installed on the branch's tables so
 *     the preview enforces them, and installed on production after the schema
 *     by the merge, pinned to the plan they resolved to on the branch. The
 *     rules for organization_invitations bring its token trigger and its two
 *     unique indexes (lib/services/workspace-rls.ts installTeamsPolicy).
 *
 * Teams need sign-in on production first: auth { action: "enable" } turns it
 * on there at once, since sign-in's users table is Backenly's own.
 */

import { applyBranchMigration } from './migrate'
import { stageOnBranch } from './staged-steps'

export const TEAMS_TABLES = ['organizations', 'organization_members', 'organization_invitations'] as const

/** The tables executeEnableTeams creates, and the indexes its lookups use, as SQL a branch logs. */
export const TEAMS_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS organizations (name text NOT NULL, slug text NOT NULL UNIQUE, owner_user_id uuid NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS organization_members (organization_id uuid NOT NULL REFERENCES organizations(id), ` +
    `user_id uuid NOT NULL, role text NOT NULL DEFAULT 'member', joined_at timestamp DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS organization_invitations (organization_id uuid NOT NULL REFERENCES organizations(id), ` +
    `email text NOT NULL, role text NOT NULL DEFAULT 'member', token text NOT NULL, invited_by_user_id uuid, ` +
    `expires_at timestamp, accepted_at timestamp)`,
  `CREATE INDEX IF NOT EXISTS idx_org_members_user ON organization_members (user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_org_members_org_user ON organization_members (organization_id, user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_org_invites_token ON organization_invitations (token)`,
].join(';\n')

export interface TeamsOnBranch {
  ok: boolean
  summary: string
  code?: string
  data?: Record<string, unknown>
}

export async function stageTeamsOnBranch(
  projectId: string,
  branchId: string,
  who: { userId: string; apiKeyId: string | null },
): Promise<TeamsOnBranch> {
  const { getProjectAuthStatus } = await import('@/lib/services/auth-status')
  if (!(await getProjectAuthStatus(projectId)).emailPasswordEnabled) {
    return {
      ok: false,
      code: 'AUTH_REQUIRED',
      summary:
        'Teams need sign-in, which is off on this project. Turn it on with auth { "action": "enable" }: it runs on ' +
        'production at once, protected or not, since sign-in\'s users table is Backenly\'s own. Then send ' +
        `auth { "action": "enable_teams", "branchId": "${branchId}" } again. Nothing was changed.`,
    }
  }

  const applied = await applyBranchMigration(projectId, branchId, TEAMS_SCHEMA_SQL, who.userId, who.apiKeyId)
  if (!applied.ok) {
    const failed = applied as { code?: string; error?: string; detail?: string; hint?: string }
    return {
      ok: false,
      code: failed.code ?? 'TEAMS_NOT_BUILT',
      summary: [failed.error, failed.detail, failed.hint].filter(Boolean).join(' '),
      data: { applied: (applied as { applied?: unknown }).applied ?? [] },
    }
  }

  const staged: Array<{ table: string; seq: unknown }> = []
  for (const table of TEAMS_TABLES) {
    const r = await stageOnBranch(projectId, branchId, 'add_rls', { tableName: table, policy: 'teams' }, who)
    if (!r.ok) {
      return {
        ok: false,
        code: r.code ?? 'RLS_NOT_APPLIED',
        summary:
          `The teams tables are on the branch, but the teams rules could not be staged on ${table}: ${r.summary} ` +
          'Discard the branch, or fix what it says and send the call again.',
      }
    }
    staged.push({ table, seq: (r.data as { staged?: { seq?: unknown } } | undefined)?.staged?.seq })
  }

  const branch = (applied as { branch?: string }).branch ?? 'the branch'
  return {
    ok: true,
    summary:
      `On preview branch "${branch}": created organizations, organization_members and organization_invitations, ` +
      'with their indexes, and the teams rules on each, staged for the merge. Production is unchanged. Test sign-up, ' +
      'organizations and invitations through the branch\'s preview endpoint, then ' +
      `branch { "action": "merge", "branchId": "${branchId}" } asks a person to bring them to production.`,
    data: { onBranch: true, branch, tables: [...TEAMS_TABLES], staged },
  }
}

export const dynamic = 'force-dynamic'

/**
 * Preview branch operations.
 *
 * GET    /api/projects/[id]/branches/[branchId]        → what changed, the
 *                                                        migrations a merge
 *                                                        replays, the row
 *                                                        security and functions
 *                                                        staged, conflicts
 * POST   /api/projects/[id]/branches/[branchId]        → merge (replays the
 *                                                        migrations, then the
 *                                                        staged steps, onto main)
 * DELETE /api/projects/[id]/branches/[branchId]        → discard (drops the clone)
 *
 * Explicit Extract<> casts throughout — this tsconfig doesn't narrow boolean
 * discriminants, so `if (!r.ok)` alone doesn't typecheck the branches.
 */

import { NextRequest, NextResponse } from 'next/server'
import { withProjectAccess } from '@/lib/auth/route-protection'
import { canAdministerProject, canWriteProject } from '@/lib/edition/guard'
import { isCloudEdition } from '@/lib/edition/cloud-only'
import { diffBranch, mergeBranch, discardBranch } from '@/lib/branches/engine'

// Preview branches are a Backenly Cloud capability. On a self-hosted
// deployment the surface does not exist, so this answers 404 rather than 403:
// 403 would imply the feature is here and withheld.
const cloudOnly404 = () =>
  NextResponse.json({ error: 'Not found', code: 'CLOUD_ONLY_FEATURE' }, { status: 404 })


function branchIdFrom(req: NextRequest): string {
  const parts = req.nextUrl.pathname.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

export const GET = withProjectAccess(async (req: NextRequest, { projectId }) => {
  if (!isCloudEdition()) return cloudOnly404()
  const result = await diffBranch(projectId, branchIdFrom(req))
  if (!result.ok) {
    const fail = result as Extract<typeof result, { ok: false }>
    return NextResponse.json({ success: false, error: fail.error }, { status: 404 })
  }
  const ok = result as Extract<typeof result, { ok: true }>
  const { pinnedDigests, stepView } = await import('@/lib/branches/staged-steps')
  // The endpoints Backenly generates for the tables the merge creates, which
  // creating them on production registers as functions (the branch never had
  // them): listed with their code, and pinned with the rest of the merge.
  const { tablesTheMergeCreates } = await import('@/lib/branches/engine')
  const { endpointLine, mergeEndpointPins, planEndpointsForNewTables } = await import('@/lib/services/domain-endpoints')
  const { legacyLeftUndone, legacyLines } = await import('@/lib/branches/merge-request')
  const { mergePin } = await import('@/lib/branches/merge-mark')
  const endpoints = await planEndpointsForNewTables(projectId, await tablesTheMergeCreates(ok))
  const approvedSteps = pinnedDigests(ok.staged)
  const approvedEndpoints = mergeEndpointPins(endpoints)
  return NextResponse.json({
    success: true,
    branch: ok.branch,
    diff: ok.diff,
    migrations: ok.migrations,
    // The row security and functions a merge applies after the statements, in
    // that order: each rule as the agent sent it, each function by its digest
    // and size, and its code, so the person merging can read what deploys.
    staged: ok.staged.map((s) => ({
      ...stepView(s),
      ...(s.kind === 'function' && typeof s.args.code === 'string' ? { code: s.args.code } : {}),
    })),
    generated: endpoints
      .filter((p) => p.effect === 'create' || p.effect === 'refresh')
      .map((p) => ({
        table: p.table,
        name: p.name,
        line: endpointLine(p, p.table),
        sha256: p.sha256,
        code: p.code,
        ...(p.replaces ? { replaces: p.replaces } : {}),
      })),
    // A branch from before Backenly recorded its changes replays no statement:
    // what its merge creates, and what it leaves for a change of its own.
    ...(ok.recorded ? {} : { legacy: { lines: await legacyLines(ok.diff, endpoints), leftUndone: legacyLeftUndone(ok.diff) } }),
    // What the merge confirm sends back, so the merge runs exactly what it
    // listed. Marked when steps are staged, so a task from before steps could
    // be staged refuses it rather than replaying the statements alone.
    pin: mergePin(ok.migrations, approvedSteps, approvedEndpoints),
    conflicts: ok.conflicts,
    mainChanged: ok.mainChanged,
    recorded: ok.recorded,
  })
})

// A human in the dashboard is the reviewer, so a merge here runs directly; an
// agent's merge request over MCP waits in the Review Queue instead.
export const POST = withProjectAccess(async (req: NextRequest, { user, projectId }) => {
  if (!isCloudEdition()) return cloudOnly404()
  // ADMIN: merging replays the branch's schema changes onto production — the
  // same rank the protection and branch-key routes already demand, and the
  // same human authority an agent's parked merge waits for.
  if (!(await canAdministerProject(user.userId, projectId))) {
    return NextResponse.json(
      { success: false, error: 'Project not found or access denied', code: 'PROJECT_ROLE_INSUFFICIENT' },
      { status: 403 },
    )
  }

  // What the confirm listed, when it sends it: the merge then runs exactly that
  // or refuses with MERGE_STALE, as an approved agent request does. Without a
  // pin it runs the branch as it is now.
  const body = (await Promise.resolve().then(() => req.json()).catch(() => null)) as
    | { approvedMigrations?: unknown; approvedSteps?: unknown; approvedEndpoints?: unknown }
    | null
  const strings = (v: unknown) => (Array.isArray(v) && v.every((s) => typeof s === 'string') ? (v as string[]) : undefined)
  const approvedMigrations = strings(body?.approvedMigrations)
  const approvedSteps = strings(body?.approvedSteps)
  const approvedEndpoints = strings(body?.approvedEndpoints)
  const result = await mergeBranch(projectId, user.userId, branchIdFrom(req), approvedMigrations, approvedSteps, approvedEndpoints)
  if (!result.ok) {
    const fail = result as { ok: false; error: string; code?: string; applied?: string[]; remaining?: string[] }
    // A branch too old to carry the steps staged on it is there, in a state its merge cannot take: a conflict, not a 404.
    const status = fail.code === 'MERGE_CONFLICT' || fail.code === 'MERGE_STALE' || fail.code === 'BRANCH_TOO_OLD'
      ? 409
      : fail.code === 'MERGE_FAILED' ? 400 : 404
    return NextResponse.json(
      { success: false, error: fail.error, code: fail.code, applied: fail.applied ?? [], remaining: fail.remaining ?? [] },
      { status },
    )
  }
  const ok = result as Extract<typeof result, { ok: true }>
  return NextResponse.json({
    success: true,
    branch: ok.branch,
    applied: ok.applied,
    review: ok.review,
    fullyMerged: ok.fullyMerged,
  })
})

export const DELETE = withProjectAccess(async (req: NextRequest, { user, projectId }) => {
  if (!isCloudEdition()) return cloudOnly404()
  // DEVELOPER: discarding throws away a scratch schema, not production.
  if (!(await canWriteProject(user.userId, projectId))) {
    return NextResponse.json(
      { success: false, error: 'Project not found or access denied', code: 'PROJECT_ROLE_INSUFFICIENT' },
      { status: 403 },
    )
  }

  const result = await discardBranch(projectId, user.userId, branchIdFrom(req))
  if (!result.ok) {
    const fail = result as Extract<typeof result, { ok: false }>
    return NextResponse.json({ success: false, error: fail.error }, { status: 404 })
  }
  return NextResponse.json({ success: true })
})

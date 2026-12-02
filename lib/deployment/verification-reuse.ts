/**
 * The behavioral verifier's latest result for a project, reused by the pages
 * that show it while the backend is the one it verified.
 *
 * GET /build-status (the Overview's badge, through the deep scan) and GET
 * /readiness (the Deploy page) ran the verifier on every request. It signs a
 * test user up twice, once over HTTP back into the same web task, and writes
 * and removes rows in the project's tables: 97% of /build-status's time. The
 * Overview asks for /build-status three times per load and the Deploy page for
 * /readiness twice (production QA, 2026-11-09: 5.0–8.4 s and 3.4–4.2 s each).
 *
 * A result is reused while the project's latest governed change is still the
 * one it was taken after, and for at most five minutes, unless a check in it
 * could not run (no database connection came free). Every change to the
 * backend is a governed change, so a new one means a new run. Requests that
 * arrive together share one run. An agent's readiness read reuses it too,
 * unless it asks for a re-run; a read-only key's read only ever reuses it.
 * Go-live, an explicit fix and an agent's re-run verify afresh, and their
 * result is kept for the reads that follow.
 */

import { prisma } from '@/lib/db/prisma'
import type { BehavioralVerificationResult } from '@/lib/ai/behavioral-verifier'

export const VERIFICATION_REUSE_MS = 5 * 60_000
/** Projects whose result is kept, oldest dropped first. */
const KEPT_PROJECTS = 500

interface Kept {
  version: string
  startedAt: number
  result: Promise<BehavioralVerificationResult>
}

const kept = new Map<string, Kept>()

/** The backend as of its latest governed change, and that change's state. */
async function backendVersion(projectId: string): Promise<string> {
  const latest = await prisma.backendChange.findFirst({
    where: { projectId },
    orderBy: { seq: 'desc' },
    select: { seq: true, status: true },
  })
  return latest ? `${latest.seq}:${latest.status}` : 'none'
}

/** The kept result while it still covers the backend as it is now. */
function stillCurrent(projectId: string, version: string): Kept | null {
  const hit = kept.get(projectId)
  return hit && hit.version === version && Date.now() - hit.startedAt < VERIFICATION_REUSE_MS ? hit : null
}

/** Start a run and keep it, so a read arriving meanwhile shares it instead of starting its own. */
function startRun(projectId: string, version: string): Promise<BehavioralVerificationResult> {
  const result = import('@/lib/ai/behavioral-verifier').then(({ runBehavioralVerification }) =>
    runBehavioralVerification(projectId),
  )
  kept.delete(projectId)
  kept.set(projectId, { version, startedAt: Date.now(), result })
  if (kept.size > KEPT_PROJECTS) {
    const oldest = kept.keys().next().value
    if (oldest !== undefined) kept.delete(oldest)
  }
  // A run that could not finish is not kept: the next read tries again. Nor is
  // one with a check that could not run (no database connection came free):
  // it says that check runs again on the next readiness check, and it does.
  const drop = () => {
    if (kept.get(projectId)?.result === result) kept.delete(projectId)
  }
  result.then((r) => {
    if (r.checks.some((c) => c.notRun)) drop()
  }, drop)
  return result
}

export async function recentBehavioralVerification(projectId: string): Promise<BehavioralVerificationResult> {
  const version = await backendVersion(projectId)
  return stillCurrent(projectId, version)?.result ?? startRun(projectId, version)
}

/**
 * A run now, whatever is kept (a deploy, a fix, an agent's rerun), kept for
 * the reads that follow: a read-only key, which never starts a run, then gets
 * the result of the one that was asked for.
 */
export async function freshBehavioralVerification(projectId: string): Promise<BehavioralVerificationResult> {
  return startRun(projectId, await backendVersion(projectId))
}

/**
 * The kept result while it still covers the backend as it is now, and null
 * otherwise: never a run of its own. For a caller that must change nothing
 * (a read-only key), because a run writes test rows, rolled back, and signs a
 * test user up. A run another request started and has not finished is waited
 * for; one that fails gives null.
 */
export async function keptBehavioralVerification(projectId: string): Promise<BehavioralVerificationResult | null> {
  const hit = stillCurrent(projectId, await backendVersion(projectId))
  return hit ? hit.result.catch(() => null) : null
}

/** For tests: forget every kept result. */
export function forgetBehavioralVerifications(): void {
  kept.clear()
}

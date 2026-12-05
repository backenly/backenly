/**
 * What a person decided about a finding, which a later scan must not undo.
 *
 * A dismissal is a person's decision: the finding stays dismissed while the
 * same problem is found again at the same severity or lower. Only something
 * materially worse (a higher severity) is raised again, as GitHub code scanning
 * keeps a dismissed alert dismissed and Sentry archives an issue until it
 * escalates. Before this, the next scan looked only at open findings, found
 * none, and filed the dismissed one again with a fresh time, which was then
 * emailed as a new critical; the repair loop minted it again as well.
 *
 * Backenly's own closes carry `withdrawnBy` (lib/core/finding-reaper.ts and
 * the reapers that stamp it inline), and only those are not a person's: the
 * discriminator lib/autonomy/subsystem-recurrence.ts and
 * lib/autonomy/guessed-constraints.ts already use. A person's dismissal is
 * stamped with `dismissedAt` and `dismissedBy` from now on, but one made
 * before carries nothing: the Review Queue's dismiss never stamped, nor did
 * the console's before 2026-10-11. Some automatic closes made before
 * 2026-10-27 carry nothing either, and no detail or audit row tells those
 * apart from a person's. An unstamped dismissal is therefore held as a
 * person's. The cost of being wrong that way is a quiet one: an old automatic
 * close whose problem comes back at the same severity is not raised again. The
 * cost the other way is an email for every finding anyone ever dismissed, on
 * the first scan after a release. A problem that is present now already has a
 * live finding (the scan before this one filed it again), which a dismissal
 * never holds back.
 */
import type { FindingSeverity } from './types'

const SEVERITY_RANK: Record<string, number> = { info: 0, warning: 1, critical: 2 }

/** Whether a dismissed finding was a person's dismissal: anything Backenly did not withdraw itself. */
export function isPersonDismissal(details: unknown): boolean {
  const d = (details ?? {}) as Record<string, unknown>
  return !d.withdrawnBy
}

/** Whether `severity` is worse than the `dismissed` one: the only reason to raise a dismissed finding again. */
export function worseThanDismissed(severity: FindingSeverity | string, dismissed: FindingSeverity | string | null | undefined): boolean {
  return (SEVERITY_RANK[severity] ?? 0) > (SEVERITY_RANK[dismissed ?? ''] ?? 0)
}

/** The details a person's dismissal adds to a finding. */
export function dismissalStamp(by: string | null | undefined, at: Date = new Date()): Record<string, unknown> {
  return { dismissedAt: at.toISOString(), ...(by ? { dismissedBy: by } : {}) }
}

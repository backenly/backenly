/**
 * WHY A FINDING WAITS FOR A PERSON, AND UNTIL WHEN
 * ================================================
 * Hack Hour rehearsal on production, 2026-12-10: a reviewed merge created
 * hh_order_items, and Backenly held its repairs of that table for a person, as
 * it does for a day after a reviewed merge (lib/authority/decision.ts,
 * reviewedMergeNarrowing). The Autonomy page said so. The agent's findings
 * answer (list_findings, MCP `autonomy { action: "findings" }`) listed the same
 * findings with no status and no reason, so the agent polled for three minutes
 * and reported that Backenly did not repair the table and "may be set to
 * report only".
 *
 * A finding that waits for a person gets the Autonomy page's sentence for it
 * (trust-report.ts, heldBecauseFor) and, when the hold ends by itself, when.
 * A merge's hold is read again from the change ledger: the sentence kept on the
 * finding was written when the hold began ("2 minutes ago") and does not say
 * when it ends, which is MERGE_HOLD_MS after the newest reviewed merge that
 * changed the table.
 */
import { reviewedMergeNarrowing } from '@/lib/authority/decision'
import { MERGE_HOLD_MS, reviewedMergesOf, type ReviewedMerge } from '@/lib/authority/reviewed-merges'
import { heldBecauseFor } from './trust-report'

export interface FindingHold {
  /** Why the finding waits for a person: the Autonomy page's sentence for it. */
  why: string
  /** When the hold ends by itself (ISO); absent when only a person ends it. */
  until?: string
}

interface FindingRow {
  id: string
  type: string
  severity: string
  status: string
  details: unknown
}

/** The hold on each finding that waits for a person, by finding id. */
export async function holdsOf(
  projectId: string,
  findings: FindingRow[],
  now: Date = new Date(),
): Promise<Map<string, FindingHold>> {
  const holds = new Map<string, FindingHold>()
  const mergesOf = new Map<string, Promise<ReviewedMerge[] | 'unknown'>>()
  for (const f of findings) {
    if (f.status !== 'pending_approval') continue
    const det = (f.details ?? {}) as Record<string, any>
    const why = heldBecauseFor(f.type, f.severity, det).text
    const narrowings: Array<{ code?: unknown; reason?: unknown }> = Array.isArray(det.heldByAuthority?.narrowings)
      ? det.heldByAuthority.narrowings
      : []
    const merge = narrowings.find((n) => n?.code === 'recently_merged')
    const table = typeof det.tableName === 'string' ? det.tableName : null
    // Only where the merge is what the Autonomy page names as the reason.
    if (!merge || !table || why !== String(merge.reason ?? '').trim()) {
      holds.set(f.id, { why })
      continue
    }
    if (!mergesOf.has(table)) {
      mergesOf.set(table, reviewedMergesOf(projectId, table, now).catch(() => 'unknown' as const))
    }
    const merges = await mergesOf.get(table)!
    if (merges === 'unknown') {
      holds.set(f.id, { why })
      continue
    }
    const current = reviewedMergeNarrowing(table, merges)
    if (!current) {
      holds.set(f.id, {
        why:
          `A reviewed merge changed ${table}, and for a day after one, a change Backenly would make to its tables ` +
          'waits for a person. That day is over, so the merge no longer holds this change.',
      })
      continue
    }
    holds.set(f.id, {
      why: current.reason,
      until: new Date(Date.parse(merges[0].at) + MERGE_HOLD_MS).toISOString(),
    })
  }
  return holds
}

/** The hold in a few words, for one line of the findings answer. */
export function holdLine(hold: FindingHold): string {
  return hold.until
    ? `waits for a person until ${hold.until.slice(0, 16).replace('T', ' ')} UTC`
    : 'waits for a person'
}

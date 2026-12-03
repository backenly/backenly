/**
 * WHAT HELD AN AUTOMATIC REPAIR, IN THE OWNER'S WORDS
 * ===================================================
 * The authority decision (decision.ts) records each narrowing that held a
 * repair for a person as `{ code, reason }`, and the finding keeps them
 * (heldByAuthority). Some reasons are sentences decision.ts writes for the
 * owner, and the card shows them as written. The rest name internals (probe
 * ids, tiers, rollback strategies), so they are said plainly here instead.
 *
 * Every code decision.ts can produce belongs to exactly one of the two lists
 * below, and tests/unit/held-fix-words-cover-every-hold.spec.ts reads
 * decision.ts and fails on a code in neither. A code in neither fell through to
 * the generic sentence: production QA (2026-12-02) found an index held after a
 * reviewed merge whose card said "Backenly could not establish on its own that
 * this fix is safe to apply now" while the finding kept the real reason (the
 * merge, who approved it, and the day's wait), because recently_merged was
 * added to decision.ts and never to this list, which then lived in
 * trust-report.ts.
 */

/**
 * Narrowings whose sentence decision.ts writes for the owner: what the repair
 * would occupy, what happened to it before, who else changed the table and
 * when, what the deployment allows. Shown as written.
 */
export const OWNER_WORDED =
  /^(storage_headroom|storage_unknown|table_too_large|build_size_unknown|build_not_online|recently_removed|prior_attempts_unknown|build_failed_repeatedly|recent_conflicting_change|recently_merged|recent_merges_unknown|deployment_.+)$/

/**
 * Narrowings whose recorded reason names internals: plainHoldWords says them
 * plainly. The three that FREEZE a repair keep the general sentence.
 */
export const PLAIN_WORDED =
  /^(sensor_.+|tier_above_ceiling_.+|recovery_not_implemented|intent_.+|resource_unobservable|required_sensor_unavailable|verification_unavailable)$/

/** A narrowing whose reason names internals, said plainly. */
export function plainHoldWords(code: string): string {
  if (code.startsWith('sensor_')) {
    return 'The check that found this has not yet been seen working on this project, so Backenly does not apply the fix on that check alone.'
  }
  if (code.startsWith('tier_above_ceiling')) return 'Your autonomy mode keeps this kind of change for you.'
  if (code === 'recovery_not_implemented') return 'Backenly could not undo this fix on its own if it went wrong, so it is yours to approve.'
  if (code.startsWith('intent_')) return 'This changes who can read data, and nothing has told Backenly who should, so it is yours to approve.'
  return 'Backenly could not establish on its own that this fix is safe to apply now, so it is yours to approve.'
}

/** What held an automatic repair, in the owner's words, or null when nothing did. */
export function authorityHoldWords(narrowings: Array<{ code?: unknown; reason?: unknown }>): string | null {
  const known = narrowings.filter((n): n is { code: string; reason?: unknown } => typeof n.code === 'string' && n.code.length > 0)
  if (known.length === 0) return null
  const worded = known.find((n) => OWNER_WORDED.test(n.code) && typeof n.reason === 'string' && n.reason.trim())
  if (worded) return (worded.reason as string).trim()
  return plainHoldWords(known[0].code)
}

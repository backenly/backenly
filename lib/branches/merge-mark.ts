/**
 * What a merge's approval is pinned to, and the mark its approved statements
 * start with when the merge also carries staged row security and functions.
 *
 * The mark is never a statement a branch can log (not SQL), so a server from
 * before steps could be staged, which compares the approved statements with
 * the branch's log, replays the statements alone and closes the branch,
 * refuses the merge as stale (MERGE_STALE, nothing applied) instead of
 * dropping the rules and functions a person approved. lib/branches/engine.ts
 * mergeBranch sets it aside. Kept exactly as written: approvals carry it.
 *
 * No imports: the dashboard's merge confirm builds the same pin when the
 * server that answered it sent none (components/branches/BranchesPanel.tsx),
 * so a confirm that reaches an older task while a release rolls out is
 * refused there too, as an approval is.
 */
export const MERGE_CARRIES_STEPS = '[backenly] this merge also carries staged row security and functions (merge v2)'

export interface MergePin {
  /** The statements, in order; first the mark when steps are staged. */
  approvedMigrations: string[]
  /** Each staged step's digest, in replay order (lib/branches/staged-steps.ts pinnedDigests). */
  approvedSteps: string[]
  /**
   * The endpoints Backenly generates for the tables the merge creates
   * (lib/services/domain-endpoints.ts mergeEndpointPins). Only when there are
   * any, so a merge that registers none is pinned as before.
   */
  approvedEndpoints?: string[]
}

/** The pin of a merge of these statements, steps and generated endpoints: what every door sends with its approval. */
export function mergePin(migrations: string[], approvedSteps: string[], approvedEndpoints: string[] = []): MergePin {
  return {
    approvedMigrations: approvedSteps.length ? [MERGE_CARRIES_STEPS, ...migrations] : [...migrations],
    approvedSteps: [...approvedSteps],
    ...(approvedEndpoints.length ? { approvedEndpoints: [...approvedEndpoints] } : {}),
  }
}

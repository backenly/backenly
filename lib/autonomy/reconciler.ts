/**
 * RECONCILER — the MAPE-K closed loop (SHADOW MODE)
 * =================================================
 *
 * This is the Plan stage of the autonomous control loop. It ties the three
 * Phase-1/2 primitives together:
 *
 *   Knowledge   → computeDesiredStateDiff   (what is wrong, tier-tagged)
 *   Risk dial   → getProjectAutonomyLevel   (how much the owner trusts it)
 *   Safety      → checkBreaker              (how much it may do this window)
 *
 * and produces an ordered decision for every gap: would it auto-apply, queue
 * for approval, or hold back — and exactly why.
 *
 * DELIBERATE SHADOW-FIRST CONTRACT:
 *   This module executes NOTHING. It decides and records the decision to the
 *   audit log so the loop's precision can be measured for weeks before any
 *   live-execution path is ever introduced. A bad autonomous action on real
 *   user data is unrecoverable trust loss — so the loop earns the right to act
 *   by first proving, in shadow, that its decisions would have been correct.
 *   Live execution is intentionally a later phase, gated separately, and will
 *   reuse the existing deterministic kernel (auto-fix-engine) — never a second
 *   execution path bolted on here.
 */

import { isWatchableProject } from '@/lib/projects/backend-presence'
import { prisma } from '@/lib/db/prisma'
import { computeDesiredStateDiff, summarizeDesiredState, gapIdentity } from './desired-state'
import type { DesiredStateGap, DesiredStateReport } from './desired-state'
import {
  getProjectAutonomyLevel,
  isTierAutoAllowed,
  breakerMultiplier,
  type AutonomyLevel,
} from './autonomy-level'
import { refreshLoginAccess } from '@/lib/services/direct-access'
import { checkBreaker } from './circuit-breaker'
import { classifyFix } from '@/lib/core/fix-classifier'
import { isPersonDismissal, worseThanDismissed } from '@/lib/core/finding-decisions'
import { buildFixAction, runsOutsideChangeLedger } from '@/lib/core/fix-actions'
import { heldForIncident } from './change-freeze'
import { LOOP_TICK_ACTIONS } from './loop-tick'
import { recordSensorState } from './sensor-state'
import { runAutoFix } from '@/lib/core/auto-fix-engine'
import { FLAGS } from '@/lib/config/flags'
import { loopPrincipals, principalsToMetadata } from '@/lib/principal'
import { canReach } from './region-skip'
import { quotedError, quotesKeptHere } from '@/lib/data-plane/residency'
import { outsideAnyChange } from '@/lib/changes/context'
import { changeLockHeld } from '@/lib/changes/lock'

export type ReconcileAction =
  | 'WOULD_AUTO_APPLY'     // tier within dial + breaker budget available
  | 'NEEDS_APPROVAL'       // Tier-2 — always human-gated
  | 'NOTIFY_ONLY'          // Tier-3 — escalate, never auto
  | 'BLOCKED_BY_LEVEL'     // tier is auto-eligible but dial is set lower
  | 'BLOCKED_BY_BREAKER'   // would auto-apply but window ceiling reached

export interface ReconcileDecision {
  invariantId: string
  type: string
  tier: number
  severity: string
  action: ReconcileAction
  reason: string
  /** The underlying gap — carried so the live path can act without re-probing. */
  gap: DesiredStateGap
}

export interface ReconciliationPlan {
  projectId: string
  evaluatedAt: string
  level: AutonomyLevel
  summary: string
  /** Effective per-window auto-apply ceiling = breaker base × level multiplier. */
  autoBudget: number
  decisions: ReconcileDecision[]
  counts: Record<ReconcileAction, number>
  /** Carried through so callers can render gap detail without re-probing. */
  report: DesiredStateReport
}

// Critical first, then by ascending blast-radius tier (cheap/safe fixes first).
const SEV_RANK: Record<string, number> = { critical: 0, warning: 1, info: 2 }
function orderGaps(a: DesiredStateGap, b: DesiredStateGap): number {
  const s = (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3)
  return s !== 0 ? s : a.tier - b.tier
}

/**
 * Decide what the loop WOULD do for every gap. Pure: no project mutation, no
 * audit write. Read-only probes only.
 */
export async function computeReconciliationPlan(projectId: string): Promise<ReconciliationPlan> {
  const [report, level, breaker] = await Promise.all([
    computeDesiredStateDiff(projectId),
    getProjectAutonomyLevel(projectId),
    checkBreaker(projectId),
  ])

  // Effective budget for THIS window.
  //
  // On an unlimited plan (the norm — healing is not metered) the loop repairs
  // everything it legitimately can, so the budget is simply "every gap we
  // found". The dial still decides WHICH tiers auto-apply via isTierAutoAllowed
  // below; it must not re-impose a count quota that the plan does not have.
  // A zero multiplier (OFF) still floors the budget at 0.
  //
  // Kept finite deliberately: this value is serialised into the trust report,
  // and Infinity would round-trip through JSON as null.
  const multiplier = breakerMultiplier(level)
  const autoBudget =
    breaker.unlimited && multiplier > 0
      ? report.violations.length
      : Math.max(0, Math.floor(breaker.remaining * multiplier))

  let spent = 0
  const decisions: ReconcileDecision[] = []
  const counts: Record<ReconcileAction, number> = {
    WOULD_AUTO_APPLY: 0,
    NEEDS_APPROVAL: 0,
    NOTIFY_ONLY: 0,
    BLOCKED_BY_LEVEL: 0,
    BLOCKED_BY_BREAKER: 0,
  }

  for (const gap of [...report.violations].sort(orderGaps)) {
    let action: ReconcileAction
    let reason: string

    if (gap.tier >= 3) {
      action = 'NOTIFY_ONLY'
      reason = 'Irreversible / no automated remediation — escalated to the owner.'
    } else if (gap.tier === 2) {
      action = 'NEEDS_APPROVAL'
      reason = 'Auth/external/destructive — always requires human approval, at every level.'
    } else if (!isTierAutoAllowed(level, gap.tier as 0 | 1)) {
      action = 'BLOCKED_BY_LEVEL'
      reason = `Auto-eligible (Tier ${gap.tier}) but the project autonomy level is ${level}.`
    } else if (spent >= autoBudget) {
      action = 'BLOCKED_BY_BREAKER'
      reason = breaker.allowed
        ? `Per-window auto-apply budget exhausted (${autoBudget} this ${breaker.windowMinutes} min window at ${level}).`
        : (breaker.reason ?? 'Circuit breaker open.')
    } else {
      action = 'WOULD_AUTO_APPLY'
      reason = `Tier ${gap.tier} within ${level} dial and within window budget.`
      spent++
    }

    counts[action]++
    decisions.push({
      invariantId: gap.invariantId,
      type: gap.type,
      tier: gap.tier,
      severity: gap.severity,
      action,
      reason,
      gap,
    })
  }

  return {
    projectId,
    evaluatedAt: report.evaluatedAt,
    level,
    summary: summarizeDesiredState(report),
    autoBudget,
    decisions,
    counts,
    report,
  }
}

/**
 * Notify-only gaps are recorded by the observer, never by this loop, and the
 * ones the data opens have no event to ask for a pass (observeGapsTheLoopSaw,
 * lib/services/workspace-observer.ts). Hand it this tick's gaps; it runs a pass
 * only for one no finding records yet. Shadow and live alike: a finding that
 * needs a person reaches them whatever the dial says. Never fails the tick.
 */
async function recordWhatOnlyTheObserverWrites(projectId: string, report: DesiredStateReport): Promise<void> {
  await import('@/lib/services/workspace-observer')
    .then(m => m.observeGapsTheLoopSaw(projectId, report.violations))
    .catch(err => console.warn(`[Reconciler] project=${projectId} observer pass for the loop's gaps failed:`, err?.message ?? err))
}

/**
 * Run the reconciler in SHADOW mode: compute the plan and persist a single
 * audit row capturing exactly what the loop would have done and why. Acts on
 * nothing. Never throws — one project's failure must never stall the cron.
 *
 * The persisted AUTONOMY_SHADOW_DECISION rows are the dataset used to measure
 * decision precision before live execution is ever enabled.
 */
export async function runReconcilerShadow(projectId: string): Promise<ReconciliationPlan | null> {
  try {
    const plan = await computeReconciliationPlan(projectId)
    // What this pass could and could not check, for surfaces that must not call
    // a backend healthy when some checks were blind (lib/autonomy/sensor-state).
    await recordSensorState(projectId, plan.report)
    await recordWhatOnlyTheObserverWrites(projectId, plan.report)

    // Skip the audit write entirely when there is nothing to decide — keeps
    // the ledger signal-dense for the precision analysis.
    if (plan.decisions.length === 0 && plan.report.errors.length === 0) {
      return plan
    }

    await prisma.auditLog.create({
      data: {
        projectId,
        action: 'AUTONOMY_SHADOW_DECISION',
        type: 'autonomy',
        metadata: principalsToMetadata(
          await loopPrincipals(prisma, projectId, 'reconciler'),
        ) as any,
        details: JSON.stringify({
          mode: 'shadow',
          level: plan.level,
          summary: plan.summary,
          autoBudget: plan.autoBudget,
          counts: plan.counts,
          // Compact per-decision record — enough to later diff shadow choices
          // against human/ground-truth outcomes for precision measurement.
          decisions: plan.decisions.map(d => ({
            inv: d.invariantId,
            type: d.type,
            tier: d.tier,
            sev: d.severity,
            act: d.action,
          })),
          probeErrors: plan.report.errors,
          evaluatedAt: plan.evaluatedAt,
        }),
        timestamp: new Date(),
      },
    }).catch((e: any) =>
      console.warn(`[Reconciler] shadow audit write failed for ${projectId}:`, e?.message),
    )

    console.log(
      `[Reconciler:shadow] project=${projectId} level=${plan.level} ` +
      `wouldAutoApply=${plan.counts.WOULD_AUTO_APPLY} ` +
      `approval=${plan.counts.NEEDS_APPROVAL} ` +
      `blockedLevel=${plan.counts.BLOCKED_BY_LEVEL} ` +
      `blockedBreaker=${plan.counts.BLOCKED_BY_BREAKER} ` +
      `notify=${plan.counts.NOTIFY_ONLY}`,
    )

    return plan
  } catch (err: any) {
    console.warn(`[Reconciler:shadow] failed for ${projectId}:`, err?.message)
    return null
  }
}

// ── Live execution ────────────────────────────────────────────────────────────

export interface LiveReconcileResult {
  projectId: string
  level: AutonomyLevel
  /** True when changes were frozen because the project is mid-incident. */
  frozen: boolean
  attempted: number
  applied: number
  escalated: number
  /** Blocked by a transient timing condition; left open, retried next tick. */
  deferred: number
  /**
   * Gaps whose repair runs outside the change ledger, parked in the Review
   * Queue this tick for a person to approve. Nothing ran for them.
   */
  parked: number
  plan: ReconciliationPlan
}

/**
 * Stable identity for a gap so we never create duplicate findings for the same
 * underlying problem (mirrors the observer's type+location dedupe).
 */
function gapKey(g: DesiredStateGap): string {
  // Delegates to the ONE identity definition (column-precise) — a table-scoped
  // key here collapsed two different columns' gaps into one finding and made
  // the fix for the first column fail verification against the second.
  return gapIdentity(g.type, g.details as Record<string, unknown>)
}

/**
 * Suppress re-creating a finding for a gap we already auto-fixed within this
 * window. If the detector re-sees the same `type+location` after we just acted
 * on it, the fix didn't actually plug the gap (or the detector is wrong) —
 * re-running it on every cadence tick spams 30 identical audit rows and burns
 * the breaker budget on no-op work. After this many recurrences inside the
 * window we ESCALATE the still-open repeat to a human — silent re-loops are
 * the failure mode that turns autonomy into noise.
 */
const RECURRENCE_WINDOW_HOURS = 24
const RECURRENCE_ESCALATE_AFTER = 3

/**
 * How long to wait before re-attempting a fix that FAILED, by attempt number.
 *
 * A failure escalation is a diagnosis, not a verdict: it says "this fix did not
 * work against the backend as it stood at that moment". Backends move. The
 * ladder starts short enough to catch a condition that clears within the hour
 * and ends long enough that a genuinely unfixable gap stops costing anything.
 * After the last rung the finding stays with the human for good.
 */
export const ESCALATION_RETRY_BACKOFF_HOURS = [1, 6, 24, 72] as const

/**
 * How many fixes one tick may apply to one project.
 *
 * This is the loop's own pacing, and it replaces an inherited one that was never
 * meant for it (see the `skipCooldown` note in runReconcilerLive). The value is
 * a compromise between two real failure modes: too low and a backend with a
 * dozen unprotected tables stays exposed for many minutes after detection; too
 * high and a single tick could run an unbounded DDL batch against live user data
 * on the strength of one scan.
 *
 * Ten per tick at a one-minute cadence converges essentially any real backend
 * within a couple of passes, while still sitting far under the breaker's
 * 500/hour anti-storm ceiling — so a flapping detector is caught by the breaker
 * rather than by this, which is the division of responsibility both were
 * designed for.
 */
const DEFAULT_MAX_FIXES_PER_TICK = 10

function maxFixesPerTick(): number {
  const v = Number(process.env.AUTONOMY_MAX_FIXES_PER_TICK)
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_FIXES_PER_TICK
}

/** What a stuck `pending_approval` row carries about its last failed attempt. */
export interface EscalationRecord {
  reason?: unknown
  at?: unknown
  retryCount?: unknown
  lastRetryAt?: unknown
}

export interface RetryDecision {
  retry: boolean
  /** 1-based attempt number this retry would be. 0 when not retrying. */
  attempt: number
  reason: string
}

/**
 * Should a failed fix be attempted again? Pure, so the rule is provable without
 * a database — the same discipline fix-acceptance.ts and sensor-health.ts hold
 * themselves to, and the reason this lives in `tests/unit` where CI runs it.
 *
 * `isAutoFixable` is the classifier's verdict for the finding. It is the safety
 * floor: a fix a human must approve is never retried by the loop, no matter how
 * old the escalation is.
 */
export function shouldRetryEscalation(
  isAutoFixable: boolean,
  escalation: EscalationRecord | null | undefined,
  now: Date = new Date(),
): RetryDecision {
  if (!isAutoFixable) {
    return { retry: false, attempt: 0, reason: 'Policy escalation — a human owns this decision.' }
  }

  const e = escalation ?? {}
  const attempts = typeof e.retryCount === 'number' ? e.retryCount : 0
  if (attempts >= ESCALATION_RETRY_BACKOFF_HOURS.length) {
    return {
      retry: false,
      attempt: 0,
      reason: `Retried ${attempts} time(s) without success — left for review permanently.`,
    }
  }

  const lastRaw = (e.lastRetryAt ?? e.at) as string | undefined
  const lastMs = typeof lastRaw === 'string' ? Date.parse(lastRaw) : NaN

  // No usable timestamp means the row predates the bookkeeping (every stuck
  // production row is in this shape). Retry it now rather than stranding it —
  // but the write below stamps `lastRetryAt`, so it enters the ladder and cannot
  // retry again until the first rung elapses.
  if (Number.isFinite(lastMs)) {
    const waitMs = ESCALATION_RETRY_BACKOFF_HOURS[attempts] * 60 * 60 * 1000
    const elapsed = now.getTime() - lastMs
    if (elapsed < waitMs) {
      return {
        retry: false,
        attempt: 0,
        reason: `Backing off — ${ESCALATION_RETRY_BACKOFF_HOURS[attempts]}h has not elapsed since the last attempt.`,
      }
    }
  }

  return {
    retry: true,
    attempt: attempts + 1,
    reason: `Failure escalation is stale — re-attempting (${attempts + 1}/${ESCALATION_RETRY_BACKOFF_HOURS.length}).`,
  }
}

/**
 * Decide whether a `pending_approval` finding may be handed back to the kernel.
 *
 * ── The bug this closes ─────────────────────────────────────────────────────
 *
 * `pending_approval` was treated as terminal: matched it, returned null, done.
 * That conflates two states that are not the same thing.
 *
 *   • POLICY escalation — the classifier rated the fix `approval` or
 *     `notify_only` (auth, external credentials, destructive). A human decides.
 *     Retrying would be the loop acting behind someone's back. Still returns
 *     null, forever, exactly as before.
 *
 *   • FAILURE escalation — an `auto`-rated fix RAN and did not work, so
 *     `_escalate` parked it. Nothing about that is a human decision; it is a
 *     record of one failed attempt against one moment in time.
 *
 * Only the second kind was mishandled, and it was mishandled completely: there
 * was no path back. Production proved the cost. On 2026-07-18 seven `missing_fk`
 * fixes failed with `42P17 — infinite recursion detected in policy for relation
 * "organization_members"`. The recursive policy was repaired days later. The
 * findings never moved. For the thirteen days after, the loop re-detected all
 * seven every sixty seconds, wrote an AUTONOMY_LIVE_RUN row that reads like
 * work, and logged `applied=0 escalated=0 deferred=0 attempted=0` — 7,636 times.
 * The fixes succeed on the current schema; nothing was retrying them.
 *
 * Bounded on purpose: the backoff ladder above, a hard attempt cap, and the
 * classifier gate mean the worst case is four extra attempts spread over four
 * days before the finding is left alone permanently.
 */
async function reopenIfRetryable(
  findingId: string,
  projectId: string,
  gap: DesiredStateGap,
  rawDetails: unknown,
): Promise<EnsureFindingResult> {
  const details = (rawDetails ?? {}) as Record<string, unknown>
  const escalation = (details.escalation ?? {}) as EscalationRecord

  // The safety floor comes from the classifier rather than the gap tier: the
  // classifier is the single source of truth the kernel itself re-checks, so
  // disagreeing with it here would let the two gates drift.
  const isAutoFixable =
    classifyFix(gap.type, gap.details as Record<string, unknown>).decision === 'auto'

  const decision = shouldRetryEscalation(isAutoFixable, escalation)
  if (!decision.retry) {
    // Three different situations, reported as three different reasons — a policy
    // gate a human owns, a backoff that will clear itself, and a ladder that has
    // run out. Collapsing them into one silent `null` is the ambiguity that hid
    // the original stall.
    const skip: GapSkipReason = !isAutoFixable
      ? 'awaiting_human'
      : decision.reason.includes('permanently')
        ? 'retry_exhausted'
        : 'retry_backoff'
    return { findingId: null, skip }
  }

  // Hand it back to the kernel. The retry bookkeeping is written BEFORE the
  // attempt so a fix that crashes the process still burns its attempt — the
  // alternative is a poisoned finding that retries every tick forever, which is
  // the failure mode this whole function exists to end.
  const updated = await prisma.healthFinding
    .update({
      where: { id: findingId, status: 'pending_approval' },
      data: {
        status: 'open',
        details: {
          ...details,
          escalation: {
            ...escalation,
            retryCount: decision.attempt,
            lastRetryAt: new Date().toISOString(),
          },
        } as any,
      },
      select: { id: true },
    })
    .catch(() => null)
  // Lost a race with another writer (the row is no longer pending_approval).
  // Not an error and not a stall — the next tick re-reads whatever it became.
  if (!updated) return { findingId: null, skip: 'retry_backoff' }

  // The failure is the executor's or PostgreSQL's own words, copied only as an
  // error code for a project kept in another region (lib/data-plane/residency.ts).
  const quote = await quotesKeptHere(projectId)
  await prisma.auditLog
    .create({
      data: {
        projectId,
        action: 'AUTONOMY_ESCALATION_RETRIED',
        type: 'autonomy',
        details: JSON.stringify({
          findingId,
          findingType: gap.type,
          gapKey: gapKey(gap),
          tableName: (gap.details as Record<string, unknown>)?.tableName ?? null,
          attempt: decision.attempt,
          maxAttempts: ESCALATION_RETRY_BACKOFF_HOURS.length,
          priorFailure:
            typeof escalation.reason === 'string' ? quotedError(escalation.reason, quote).slice(0, 300) : null,
        }),
        timestamp: new Date(),
      },
    })
    .catch(() => {})

  return { findingId, skip: null }
}

/**
 * Why a gap the loop WOULD have auto-applied did not reach the kernel.
 *
 * These exist because `ensureFinding` used to answer `null` for five different
 * situations, and the caller could not tell them apart. The tick then logged
 * `attempted=0` with no further explanation, which is indistinguishable from
 * "nothing was wrong" on every surface that reads it. That ambiguity is what let
 * a fully stalled loop look healthy for thirteen days: the one number that would
 * have exposed it was the one number nobody could interpret.
 *
 * Two of these are SELF-CLEARING holds — the loop is working as designed and the
 * gap will be retried without anyone doing anything. The rest are not.
 */
export type GapSkipReason =
  /** Policy escalation — a human owns this decision. Correct, and not a stall. */
  | 'awaiting_human'
  /** A person dismissed this gap's finding, and it is no worse. Their decision; not a stall. */
  | 'dismissed_by_person'
  /** A failed fix inside its retry backoff. Self-clears when the rung elapses. */
  | 'retry_backoff'
  /** Retry ladder exhausted — left with the human permanently. */
  | 'retry_exhausted'
  /** Recently auto-fixed and re-detected. Self-clears at the window roll-off. */
  | 'recurrence_suppressed'
  /** Fix demonstrably not holding — one finding opened for review instead. */
  | 'recurrence_escalated'
  /** This tick hit its per-project fix ceiling. The next tick continues. */
  | 'tick_batch_full'
  /**
   * An architecture change is working on the gap's table (lib/evolution-engine/holds.ts).
   * Self-clears when the change is in place: the next tick repairs it.
   */
  | 'architecture_change'
  /** The bookkeeping itself failed. Always worth shouting about. */
  | 'error'

/** Holds that resolve on their own. Anything else means work is genuinely parked. */
const SELF_CLEARING_SKIPS: ReadonlySet<GapSkipReason> = new Set<GapSkipReason>([
  'retry_backoff',
  'recurrence_suppressed',
  // The loop did as much as one pass is allowed to; the remainder is queued for
  // the next minute. Excluded from the stall alarm for the same reason the other
  // two are: nobody needs to do anything for it to clear.
  'tick_batch_full',
  // An architecture change working on the table finishes, and the hold with it.
  'architecture_change',
])

/**
 * Flat rather than a discriminated union on purpose: this project compiles with
 * `strict: false`, under which TypeScript will not narrow `{ok:true}|{ok:false}`
 * reliably, and a union the compiler cannot narrow is just a cast with extra
 * steps. One nullable field each, with the invariant stated here: exactly one of
 * `findingId` / `skip` is ever non-null.
 */
export interface EnsureFindingResult {
  /** The finding for the kernel to act on, or null when the gap was skipped. */
  findingId: string | null
  /** Why it was skipped. Null when `findingId` is set. */
  skip: GapSkipReason | null
}

/**
 * Find an existing actionable HealthFinding for this gap, or create one. The
 * live path then delegates execution entirely to runAutoFix — reusing the
 * deterministic kernel (classification gate, circuit breaker, pre-snapshot,
 * audit ledger, escalate-on-failure). No second execution path is introduced.
 *
 * Returns the reason on every non-actionable outcome so the caller can report
 * WHY a tick did nothing rather than merely that it did nothing.
 */
export async function ensureFinding(
  projectId: string,
  gap: DesiredStateGap,
): Promise<EnsureFindingResult> {
  try {
    const key = gapKey(gap)

    // ── 1) Same gap already actionable? ──────────────────────────────────────
    const open = await prisma.healthFinding.findMany({
      where: { projectId, type: gap.type, status: { in: ['open', 'pending_approval'] } },
      select: { id: true, status: true, details: true },
      take: 50,
    })
    // Prefer an `open` row over a `pending_approval` one for the SAME identity.
    // Both can exist: a fix that failed leaves a pending_approval row, and a
    // later scan path (the observer, a deep scan) can mint a fresh `open` row
    // for the same gap because it does not consult this dedupe. Taking whichever
    // Prisma returned first meant the actionable row was permanently shadowed by
    // the stuck one — prod carried `missing_fk::prompts.user_id` in BOTH states,
    // and the open one was never once attempted.
    const matches = open.filter(
      f => gapIdentity(gap.type, (f.details ?? {}) as Record<string, unknown>) === key,
    )
    const matchOpen = matches.find(f => f.status === 'open') ?? matches[0]
    if (matchOpen) {
      if (matchOpen.status === 'pending_approval') {
        return reopenIfRetryable(matchOpen.id, projectId, gap, matchOpen.details)
      }
      return { findingId: matchOpen.id, skip: null }
    }

    // ── 1b) A person dismissed it ───────────────────────────────────────────
    // Their decision holds until the gap is worse than when they dismissed it
    // (lib/core/finding-decisions.ts). Minting it again here, and repairing it,
    // undid the decision a minute later.
    const dismissed = await prisma.healthFinding.findMany({
      where: { projectId, type: gap.type, status: 'dismissed' },
      select: { severity: true, details: true },
      orderBy: { detectedAt: 'desc' },
      take: 50,
    })
    const decided = dismissed.find(
      f => isPersonDismissal(f.details) && gapIdentity(gap.type, (f.details ?? {}) as Record<string, unknown>) === key,
    )
    if (decided && !worseThanDismissed(gap.severity, decided.severity)) {
      return { findingId: null, skip: 'dismissed_by_person' }
    }

    // ── 2) Recurrence suppression ────────────────────────────────────────────
    // Same `type+location` was auto-fixed inside the recurrence window: don't
    // mint a fresh finding and don't burn another autonomy slot on it. This is
    // the single bug that produced 30 identical "added a missing FK index on
    // 'a table'" rows on the dashboard.
    const since = new Date(Date.now() - RECURRENCE_WINDOW_HOURS * 60 * 60 * 1000)
    const recentFixed = await prisma.healthFinding.findMany({
      where: {
        projectId,
        type: gap.type,
        status: 'auto_fixed',
        fixAppliedAt: { gte: since },
      },
      select: { id: true, details: true, fixAppliedAt: true },
      orderBy: { fixAppliedAt: 'desc' },
      take: 50,
    })
    const recurrences = recentFixed.filter(
      f => gapIdentity(gap.type, (f.details ?? {}) as Record<string, unknown>) === key,
    )

    // Suppressions count toward the escalation threshold, and without this the
    // threshold was UNREACHABLE.
    //
    // `recurrences` counts prior auto_fixed rows — but the suppression branch
    // below deliberately creates no finding and therefore no new auto_fixed row.
    // So the count froze at 1 no matter how many times the gap came back, never
    // reached RECURRENCE_ESCALATE_AFTER, and the escalate-on-flap path was dead
    // code. The observable result on prod: the same five tables were re-"fixed"
    // once every 24 hours (one window roll-off apart) for as long as the gap
    // existed, each pass logged as a successful autonomous fix, and no human was
    // ever told the fix wasn't holding.
    const suppressedCount = await prisma.auditLog.count({
      where: {
        projectId,
        action: 'AUTONOMY_RECURRENCE_SUPPRESSED',
        timestamp: { gte: since },
        // details is a JSON string column; the gap key is matched on the two
        // fields the suppression row records.
        AND: [
          { details: { contains: `"findingType":"${gap.type}"` } },
          { details: { contains: `"gapKey":"${key}"` } },
        ],
      },
    }).catch(() => 0)

    const recurrenceCount = recurrences.length + suppressedCount

    if (recurrenceCount > 0) {
      // Threshold reached → the fix demonstrably isn't holding. Stop auto-acting
      // on it; open ONE pending_approval finding so a human can investigate the
      // detector or the fix path. This is the "escalate on flap" pattern every
      // serious autonomous system uses (K8s pod-restart loops, AWS Auto Scaling
      // cooldown, SRE error-budget burn alerts).
      if (recurrenceCount >= RECURRENCE_ESCALATE_AFTER) {
        const created = await prisma.healthFinding.create({
          data: {
            projectId,
            type: gap.type,
            severity: 'warning',
            details: {
              ...(gap.details as Record<string, unknown>),
              recurrence: {
                priorAutoFixCount: recurrences.length,
                suppressedCount,
                recurrenceCount,
                windowHours: RECURRENCE_WINDOW_HOURS,
                lastFixAt: recurrences[0]?.fixAppliedAt?.toISOString() ?? null,
                note: 'Same gap re-detected after auto-fix — fix did not hold. Escalated for review.',
              },
            } as any,
            status: 'pending_approval',
            autoFixed: false,
          },
          select: { id: true },
        })
        await prisma.auditLog.create({
          data: {
            projectId,
            action: 'AUTONOMY_RECURRENCE_ESCALATED',
            type: 'autonomy',
            metadata: principalsToMetadata(
              await loopPrincipals(prisma, projectId, 'reconciler'),
            ) as any,
            details: JSON.stringify({
              findingId: created.id,
              findingType: gap.type,
              gapKey: key,
              tableName: (gap.details as Record<string, unknown>)?.tableName ?? null,
              priorAutoFixCount: recurrences.length,
              suppressedCount,
              recurrenceCount,
              windowHours: RECURRENCE_WINDOW_HOURS,
            }),
            timestamp: new Date(),
          },
        }).catch(() => {})
        // Not running it on this tick is deliberate — the row is in
        // pending_approval, awaiting the human.
        return { findingId: null, skip: 'recurrence_escalated' }
      }

      // Below escalation threshold → suppress silently. One low-noise audit
      // row so the trust report can later measure "% of fixes that recurred"
      // (the honest quality signal for the loop itself).
      await prisma.auditLog.create({
        data: {
          projectId,
          action: 'AUTONOMY_RECURRENCE_SUPPRESSED',
          type: 'autonomy',
          details: JSON.stringify({
            findingType: gap.type,
            // The identity this suppression is FOR. Recorded because the next
            // tick counts these rows toward the escalation threshold — without
            // the key it could not tell one gap's suppressions from another's.
            gapKey: key,
            tableName: (gap.details as Record<string, unknown>)?.tableName ?? null,
            priorAutoFixCount: recurrences.length,
            suppressedSoFar: suppressedCount,
            recurrenceCount,
            windowHours: RECURRENCE_WINDOW_HOURS,
          }),
          timestamp: new Date(),
        },
      }).catch(() => {})
      return { findingId: null, skip: 'recurrence_suppressed' }
    }

    // ── 3) Fresh gap → mint a finding for the kernel to act on ───────────────
    const created = await prisma.healthFinding.create({
      data: {
        projectId,
        type: gap.type,
        severity: gap.severity,
        details: gap.details as any,
        status: 'open',
        autoFixed: false,
      },
      select: { id: true },
    })
    return { findingId: created.id, skip: null }
  } catch (err: any) {
    console.warn(`[Reconciler:live] ensureFinding failed for ${projectId}/${gap.type}:`, err?.message)
    return { findingId: null, skip: 'error' }
  }
}

/**
 * Park in the Review Queue every gap whose repair runs outside the change
 * ledger (REPAIRS_OUTSIDE_THE_CHANGE_LEDGER in lib/core/fix-actions.ts).
 *
 * The classifier rates those `approval`, so they are Tier 2 and never reach the
 * apply branch. That alone would leave them nowhere: this loop mints a finding
 * only for a gap it acts on, and two of their types have no other writer
 * (`schema_not_registered` and `external_schema_change` are found only by this
 * loop's probes), so a dead data plane or unadopted DDL would have reached no
 * one. Each is handed to the kernel like any gap, and the kernel's approval
 * branch parks it: pending_approval and a HEALTH_FIX_AWAITING_APPROVAL row,
 * with nothing run. Approving it runs the repair once (executeApprovedFix).
 *
 * Safe on every tick: a gap already waiting for a person is matched by
 * ensureFinding and left alone (`awaiting_human`), so it is parked once. It
 * writes findings and changes nothing in the backend, so a change freeze does
 * not hold it back.
 */
async function parkRepairsOutsideTheLedger(
  projectId: string,
  decisions: ReconcileDecision[],
): Promise<number> {
  let parked = 0
  for (const d of decisions) {
    if (d.action !== 'NEEDS_APPROVAL') continue
    const repair = buildFixAction(d.gap.type, d.gap.details as Record<string, unknown>)
    if (!repair || !runsOutsideChangeLedger(repair.action)) continue
    const { findingId } = await ensureFinding(projectId, d.gap)
    if (!findingId) continue
    const res = await runAutoFix(findingId, projectId, {
      actor: { kind: 'autonomous', loop: 'reconciler' },
    }).catch((err: any) => {
      console.warn(`[Reconciler:live] could not park ${d.gap.type} for ${projectId}:`, err?.message)
      return null
    })
    if (res?.outcome === 'pending_approval') parked++
  }
  return parked
}

/**
 * Close the loop for real. Reuses the deterministic kernel for every mutation.
 *
 * Safety properties (in addition to the kernel's own snapshot/rollback/audit):
 *   • CHANGE FREEZE — if telemetry says the project is mid-incident
 *     (state = anomalous), auto-apply is suspended this tick. Mutating a
 *     backend that is already failing is how automation makes outages worse;
 *     every serious SRE system freezes changes during an active anomaly.
 *   • Only WOULD_AUTO_APPLY decisions run — the dial + breaker already filtered
 *     everything else into approval/notify/blocked upstream.
 *
 * Never throws. One project's failure never stalls the cron.
 */
export async function runReconcilerLive(projectId: string): Promise<LiveReconcileResult | null> {
  try {
    const plan = await computeReconciliationPlan(projectId)
    const base = { projectId, level: plan.level, plan }
    // What this pass could and could not check (lib/autonomy/sensor-state).
    await recordSensorState(projectId, plan.report)
    await recordWhatOnlyTheObserverWrites(projectId, plan.report)

    // Withdraw invariant findings the probes no longer support — the same tick
    // that can CREATE findings must also be able to CLOSE them, or a gap whose
    // target disappeared (dropped table) waits in the approval queue forever.
    // Reuses this tick's report: zero extra probe runs.
    await import('@/lib/core/finding-reaper')
      .then(m => m.reapInvariantFindings(projectId, plan.report))
      .catch(() => 0)

    // Repairs that nothing could restore wait for a person, in the queue.
    const parked = await parkRepairsOutsideTheLedger(projectId, plan.decisions)

    // Indexes Backenly built on its own because queries measured slow are
    // judged on those queries, and kept or taken away (./index-trials.ts).
    // Every pass, whatever else it has to do: the calls since the build are
    // counted pass by pass.
    await import('./index-trials')
      .then(m => m.reviewIndexTrials(projectId))
      .catch(err => console.warn(`[Reconciler:live] project=${projectId} index trials not reviewed:`, err?.message ?? err))

    const toApply = plan.decisions.filter(d => d.action === 'WOULD_AUTO_APPLY')
    if (toApply.length === 0) {
      // Why nothing will happen this tick.
      //
      // The shadow path prints its counts; the live path printed nothing, so a
      // deployment where the loop evaluated every project and repaired none was
      // indistinguishable from one with nothing to repair. Measured on staging
      // 2026-09-22: a table with RLS disabled sat through 28 ticks and the only
      // available signal was "0 fixes applied".
      //
      // An UNCHECKED invariant is the case worth shouting about: a probe that
      // errored or was gated reports no violation, which reads exactly like a
      // healthy backend.
      const report = plan.report as unknown as {
        errors?: string[]
        disabled?: Array<{ invariantId?: string; id?: string }>
        violations?: Array<{ type: string; tier: number }>
      }
      console.log(
        `[Reconciler:live] project=${projectId} nothing to apply — ` +
          `counts=${JSON.stringify(plan.counts)} parked=${parked} ` +
          `violations=${JSON.stringify((report.violations ?? []).map(v => `${v.type}:t${v.tier}`))} ` +
          `errors=${JSON.stringify(report.errors ?? [])} ` +
          `disabled=${JSON.stringify((report.disabled ?? []).map(d => d.invariantId ?? d.id ?? 'unknown'))}`,
      )
      return { ...base, frozen: false, attempted: 0, applied: 0, escalated: 0, deferred: 0, parked }
    }

    // ── Change freeze during an active incident ──────────────────────────────
    // The same check every autonomous repair path asks (lib/autonomy/change-freeze.ts).
    if (await heldForIncident(projectId, { loop: 'reconciler', wouldHaveApplied: toApply.length })) {
      return { ...base, frozen: true, attempted: 0, applied: 0, escalated: 0, deferred: 0, parked }
    }

    let applied = 0
    let escalated = 0
    let deferred = 0
    // Mutations whose result nobody could confirm. Tallied separately from
    // `applied` on purpose: folding them in would make the ledger claim work
    // the loop cannot vouch for, which is the bug this counter exists to make
    // visible rather than to hide.
    let unverified = 0
    let attempted = 0

    // Why each un-attempted gap was skipped, tallied by reason. This is what
    // turns `attempted=0` from a mystery into a sentence.
    const skips: Partial<Record<GapSkipReason, number>> = {}

    for (const decision of toApply) {
      // Per-tick bound. The loop may repair a whole backend in one pass, but
      // never without a ceiling — see MAX_FIXES_PER_TICK for why this is the
      // right governor and the build budget was the wrong one.
      if (applied >= maxFixesPerTick()) {
        skips['tick_batch_full'] = (skips['tick_batch_full'] ?? 0) + 1
        continue
      }

      const { findingId, skip } = await ensureFinding(projectId, decision.gap)
      if (!findingId) {
        const reason = skip ?? 'error'
        skips[reason] = (skips[reason] ?? 0) + 1
        continue
      }
      attempted++
      // The kernel re-checks the classifier (defence in depth) and the circuit
      // breaker, captures a pre-snapshot for schema-touching fixes, writes the
      // HEALTH_AUTO_FIXED ledger row, escalates genuine failures, and DEFERS
      // transient timing conditions (lock contention / breaker).
      //
      // `skipCooldown` bypasses checkBuildBudget — NOT the circuit breaker, and
      // NOT the advisory lock. Both still run, per fix, exactly as before.
      //
      // Why: checkBuildBudget enforces MAX_OPS_PER_HOUR = 10 and a 2-minute
      // pause between mutations. Those numbers pace *AI builds* — a human or an
      // agent iterating on a schema — and the autonomy loop was silently
      // inheriting them. The effect was a hard cap of ten autonomous repairs per
      // project per hour, which contradicts every other statement the system
      // makes about itself: the circuit breaker documents healing as unlimited
      // on every plan, seed-billing sets autonomyMaxActionsPerWindow = null on
      // all three tiers, and computeReconciliationPlan above sets autoBudget to
      // "every gap we found" on that basis. The kernel then rejected everything
      // past the tenth with "Hourly mutation budget reached", which classifies
      // as transient and defers — so a project with thirty gaps healed ten of
      // them and then logged attempted=1 deferred=1 every minute for the rest of
      // the hour, which reads as a working loop from every surface.
      //
      // It mattered most where it hurt most. missing_rls is a critical security
      // gap; at one fix per two minutes a freshly built backend with ten
      // unprotected tables stayed readable by every signed-in end-user for
      // twenty minutes after the platform had already detected the problem.
      //
      // The circuit breaker is the ceiling that was actually designed for this:
      // per-project, per-window, fails closed, with a 500/hour anti-storm bound
      // to catch a flapping detector. Combined with the per-tick cap above,
      // every safety property is preserved — classifier gate, pre-fix snapshot,
      // post-fix re-probe, regression check, change-freeze — while a backend
      // converges in a tick or two instead of an afternoon.
      const res = await runAutoFix(findingId, projectId, {
        skipCooldown: true,
        actor: { kind: 'autonomous', loop: 'reconciler' },
      })
      if (res.outcome === 'auto_fixed') {
        applied++
      } else if (res.outcome === 'applied_unverified') {
        // STOP THE TICK. The backend was mutated and the acceptance probe
        // could not say whether it worked, so everything this pass would do
        // next rests on state nobody has confirmed.
        //
        // This is the second half of the fail-open fix and the half that is
        // easy to miss: recording the outcome honestly is not enough if the
        // controller then carries on as though the repair succeeded. Gap B's
        // repair may assume Gap A's is in place, and a probe that could not
        // read the database a moment ago is unlikely to adjudicate the next
        // one either.
        //
        // Not counted in `applied`. The remaining gaps stay open and the next
        // tick re-probes from scratch, which is also how an unverified fix
        // that actually worked gets closed: `reapInvariantFindings` clears it
        // once the gap is genuinely gone.
        unverified++
        break
      } else if (res.outcome === 'deferred') {
        deferred++
        // Still a real stop condition: what remains after the budget is removed
        // is advisory-lock contention and an open breaker, and neither clears
        // by trying the next gap immediately. The remaining gaps stay OPEN and
        // the next tick picks them up.
        break
      } else if (res.outcome === 'escalated' || res.outcome === 'pending_approval') {
        escalated++
      } else if (res.outcome === 'held') {
        // An architecture change is working on this table (lib/evolution-engine/holds.ts):
        // nothing ran, and other tables' repairs go on. Not an attempt.
        attempted--
        skips['architecture_change'] = (skips['architecture_change'] ?? 0) + 1
      }
    }

    await prisma.auditLog.create({
      data: {
        projectId,
        action: 'AUTONOMY_LIVE_RUN',
        type: 'autonomy',
        metadata: principalsToMetadata(
          await loopPrincipals(prisma, projectId, 'reconciler'),
        ) as any,
        details: JSON.stringify({
          level: plan.level,
          attempted,
          applied,
          escalated,
          deferred,
          unverified,
          parked,
          autoBudget: plan.autoBudget,
          // The gaps this tick declined to act on, by reason. Persisted (not
          // just logged) because diagnosing the thirteen-day stall required
          // reading the ledger, and the ledger did not carry the answer.
          gapsFound: toApply.length,
          skipped: skips,
        }),
        timestamp: new Date(),
      },
    }).catch(() => {})

    const skipSummary = Object.entries(skips)
      .map(([reason, n]) => `${reason}=${n}`)
      .join(' ')

    console.log(
      `[Reconciler:live] project=${projectId} level=${plan.level} ` +
      `applied=${applied} escalated=${escalated} deferred=${deferred} attempted=${attempted} parked=${parked}` +
      (skipSummary ? ` skipped(${skipSummary})` : ''),
    )

    // ── The loop watching itself ─────────────────────────────────────────────
    //
    // It found work it was allowed to auto-apply, and acted on none of it, for a
    // reason that will NOT clear on its own. That is the exact shape of the
    // stall that ran for thirteen days and 7,636 ticks while every dashboard
    // read the AUTONOMY_LIVE_RUN rows as activity.
    //
    // A policy escalation is excluded because a human genuinely owns it and the
    // approval queue is already the surface for that — this fires only when the
    // loop is parked on work nobody is waiting on.
    if (attempted === 0 && toApply.length > 0) {
      const stalled = (Object.keys(skips) as GapSkipReason[]).filter(
        r => !SELF_CLEARING_SKIPS.has(r) && r !== 'awaiting_human' && r !== 'dismissed_by_person',
      )
      if (stalled.length > 0) {
        console.warn(
          `[Reconciler:live] STALLED project=${projectId} — ${toApply.length} auto-applicable ` +
          `gap(s), none attempted. Reasons: ${skipSummary}.`,
        )
        await prisma.auditLog.create({
          data: {
            projectId,
            action: 'AUTONOMY_LOOP_STALLED',
            type: 'autonomy',
            details: JSON.stringify({
              gapsFound: toApply.length,
              skipped: skips,
              stalledReasons: stalled,
              level: plan.level,
            }),
            timestamp: new Date(),
          },
        }).catch(() => {})
      }
    }

    return { ...base, frozen: false, attempted, applied, escalated, deferred, parked }
  } catch (err: any) {
    console.warn(`[Reconciler:live] failed for ${projectId}:`, err?.message)
    return null
  }
}

// ── Dispatcher ────────────────────────────────────────────────────────────────

/**
 * The single entry point the cron calls. Three switches, by design:
 *
 *   1. FLAGS.ENABLE_AUTONOMY_RECONCILER — master on/off. Off ⇒ the loop does
 *      not run at all (the explicit, reversible production lever).
 *   2. The owner's plan cadence (autonomyScanIntervalMin) — 1 minute on EVERY
 *      plan including Free (see prisma/seed-billing.ts; the schema default of
 *      360 is a fallback, not a live value). The cron fires every minute and
 *      no plan is throttled below it: "self-healing every minute" is what the
 *      pricing page promises on the Free tier, so the gate must not contradict
 *      it. Free↔Pro is separated by scan BUDGET and actions per window, not by
 *      how often the loop is allowed to look.
 *
 *      The gate stays because the field is per-plan and live-editable — an
 *      Enterprise contract can widen it, and a future plan could throttle —
 *      but with today's values it is a no-op for every real subscriber.
 *      Resolved cadence is a floor: if the plan read fails we clamp to the
 *      SAFE fallback (24h), so a transient DB blip degrades to slow rather
 *      than to unbounded.
 *
 *      This loop is deterministic: runReconciler → auto-fix-engine →
 *      executeAction, none of which call a model. A Pro project reconciling
 *      every minute costs DB work and audit rows, not tokens.
 *   3. The per-project autonomy dial — OFF ⇒ observe only (shadow); any other
 *      level ⇒ the loop executes, bounded by tier + breaker + change-freeze.
 */
export async function runReconciler(
  projectId: string,
): Promise<ReconciliationPlan | LiveReconcileResult | null> {
  // The loop is its own actor, whatever started it. The post-mutation kick and
  // a post-build pass start it from inside an agent's request, even from inside
  // its governed change: run there, its repairs joined that change after it had
  // closed, were recorded nowhere, and carried the agent's key.
  return outsideAnyChange(() => reconcile(projectId))
}

async function reconcile(projectId: string): Promise<ReconciliationPlan | LiveReconcileResult | null> {
  if (!FLAGS.ENABLE_AUTONOMY_RECONCILER) return null

  // Every way in — the fleet schedulers, the post-mutation kick, the HTTP cron
  // route — arrives here, so this is where "is there a backend to watch?" is
  // asked. The schedulers already filtered on it; the kick did not, and
  // neither did anything that calls this directly.
  if (!(await isWatchableProject(projectId))) return null

  // A project whose region this process cannot reach is skipped, and the skip
  // recorded (lib/autonomy/region-skip.ts). Reconciling it here would read its
  // failures as an empty or healthy backend.
  if (!(await canReach(projectId, 'reconciler'))) return null

  // A governed change holds the project's change lock from its checkpoint until
  // it has settled, its automatic recovery included. Read in between, the
  // project shows that change's half-done state as drift: a table a failing
  // migration created looked like a shadow mutation, and the repair wrote
  // generated endpoints for it while the recovery was removing it. Wait for the
  // change to settle (the kick re-arms itself; the schedulers come back). If the
  // lock cannot be read, nothing says the project has settled either.
  if (await changeLockHeld(projectId).catch(() => true)) return null

  // Plan-driven cadence gate. The "tick" is any prior reconciler audit row
  // — live, shadow, change-freeze, or the dispatcher-written TICK marker. The
  // marker is needed because both the shadow path (empty plan) and the live
  // path (nothing to apply) intentionally skip their own audit write to keep
  // the precision dataset signal-dense. Without the marker, those silent runs
  // would never register and the gate would let the next cron tick straight
  // through.
  if (await isWithinCadenceCooldown(projectId)) return null

  // Record the tick BEFORE doing per-mode work so even an exception inside
  // shadow/live still counts toward cadence (preventing a poisoned project
  // from re-entering the loop on every tick).
  await prisma.auditLog
    .create({
      data: {
        projectId,
        action: 'AUTONOMY_TICK',
        type: 'autonomy',
        details: JSON.stringify({}),
        timestamp: new Date(),
      },
    })
    .catch(() => {})

  // The project's database logins reach its tables whatever the dial says. A
  // table made over the read-write login belongs to that login until this runs,
  // and the read-only one cannot read it, so a pg_dump fails. Adopting the
  // change did this too, but waits for a person in Review-only and never runs in
  // Off. It grants only to the logins Backenly issued, and only when one is
  // behind (lib/services/direct-access.ts).
  await refreshLoginAccess(projectId)

  // Subsystem-recurrence measurement. Deliberately placed after the tick marker
  // and before the mode dispatch, so it observes every project the loop visits
  // regardless of whether that project is set to act.
  //
  // Fail-silent and awaited: it must never change whether the loop repairs a
  // backend, and a measurement that takes the loop down with it is worse than
  // no measurement. Both clusterings are evaluated because which one is useful
  // is exactly what the shadow run is for.
  await recordSubsystemRecurrenceShadow(projectId)

  const level = await getProjectAutonomyLevel(projectId)
  if (level === 'OFF' || !FLAGS.ENABLE_AUTONOMY_LIVE_EXECUTION) {
    // Loop is on but this project opted out of action — still observe + record.
    return runReconcilerShadow(projectId)
  }
  return runReconcilerLive(projectId)
}

/**
 * Evaluate subsystem recurrence and write one audit row. Observes only.
 *
 * Exported for the verification script; not part of the reconciler's contract.
 */
export async function recordSubsystemRecurrenceShadow(projectId: string): Promise<void> {
  if (!FLAGS.ENABLE_SUBSYSTEM_RECURRENCE_SHADOW) return
  try {
    const { evaluateSubsystemRecurrence, toShadowTelemetry } = await import('./subsystem-recurrence')
    const [skeleton, attached] = await Promise.all([
      evaluateSubsystemRecurrence(projectId, { kind: 'skeleton' }),
      evaluateSubsystemRecurrence(projectId, { kind: 'attached' }),
    ])
    await prisma.auditLog.create({
      data: {
        projectId,
        action: 'AUTONOMY_SUBSYSTEM_RECURRENCE_SHADOW',
        type: 'autonomy',
        details: JSON.stringify({
          skeleton: toShadowTelemetry(skeleton),
          attached: toShadowTelemetry(attached),
        }),
        timestamp: new Date(),
      },
    })
  } catch (err) {
    // One project's unreadable catalog must not stop the fleet being measured,
    // and must not stop that project being HEALED.
    console.warn(
      `[Reconciler] subsystem-recurrence shadow failed for project=${projectId}:`,
      err instanceof Error ? err.message : err,
    )
  }
}

/**
 * The plan cadence floor in minutes, used when the plan cannot be resolved.
 *
 * This used to be 1,440 — a full day — on the reasoning that an unresolvable
 * plan should "degrade to slow, never to unbounded". That reasoning imported a
 * safety argument into a place where none applies, and it is worth being exact
 * about why, because the same instinct produced the 360-minute schema default
 * and the CONSERVATIVE level fallback alongside it.
 *
 * Cadence is not a safety property. Reconciling too often costs a handful of
 * indexed queries; nothing it decides gets less careful because it was decided
 * sooner. Every actual safety gate — the tier classifier, the circuit breaker,
 * the pre-fix snapshot, the post-fix re-probe, the change-freeze — runs per
 * ATTEMPT and is completely unaffected by how frequently the loop looks.
 *
 * So the degradation was all cost and no protection, and the cost was the
 * product: every plan sells healing every minute, and a transient failure to
 * read a Subscription row silently moved a customer to once a day. Nothing
 * surfaced it, because a slow loop and a fast loop are the same loop from every
 * dashboard.
 *
 * One minute is now the floor in every direction: it matches what all three
 * plans seed, and an unresolvable plan lands on the cadence the product
 * promises rather than on the most cautious number available.
 */
const SAFE_CADENCE_MIN = 1

async function getProjectAutonomyCadenceMin(projectId: string): Promise<number> {
  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { userId: true },
    })
    if (!project?.userId) return SAFE_CADENCE_MIN
    const sub = await prisma.subscription.findFirst({
      where: { userId: project.userId, status: { in: ['ACTIVE', 'FREE', 'GRACE'] } },
      include: { plan: { select: { autonomyScanIntervalMin: true } } },
      orderBy: { createdAt: 'desc' },
    })
    const raw = sub?.plan?.autonomyScanIntervalMin
    return typeof raw === 'number' && raw > 0 ? raw : SAFE_CADENCE_MIN
  } catch {
    return SAFE_CADENCE_MIN
  }
}

async function isWithinCadenceCooldown(projectId: string): Promise<boolean> {
  const cadenceMin = await getProjectAutonomyCadenceMin(projectId)
  // Subtract a small jitter floor so a project whose cadence equals the cron
  // period doesn't drift to double it on clock skew (≈1 min slop). At the
  // current 1-min cadence this clamps to 0, i.e. every tick runs.
  const since = new Date(Date.now() - Math.max(0, cadenceMin - 1) * 60_000)
  const lastTick = await prisma.auditLog
    .findFirst({
      where: {
        projectId,
        // Shared with the dashboard's "checked N ago" reader so the cadence gate
        // and the displayed timestamp cannot disagree about what a tick is.
        action: { in: [...LOOP_TICK_ACTIONS] },
        timestamp: { gte: since },
      },
      orderBy: { timestamp: 'desc' },
      select: { timestamp: true },
    })
    .catch(() => null)
  return !!lastTick
}

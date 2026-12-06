/**
 * THE AUTHORITY DECISION
 * ======================
 *
 * `docs/intent-and-authority-rfc.md` §10. Every proposed autonomous mutation
 * passes through one four-valued decision, recorded whether it permits or
 * refuses.
 *
 *     AUTO_EXECUTE    act now, within the stated bounds
 *     PROPOSE_ONLY    prepare it, surface it, do not act
 *     FREEZE          no mutation and no executable repair proposal; say why
 *     DENY            policy forbids this here, permanently
 *
 * ── Deterministic, not clever ───────────────────────────────────────────────
 *
 * This is policy evaluation over recorded facts. No LLM decides anything here;
 * an LLM may propose the action that gets evaluated, and may read the receipt
 * afterwards to explain it. The RFC's non-goal #1 is that this is not "the AI
 * decides", and the implementation has to make that structurally true.
 *
 * ── An intersection, not a priority race ────────────────────────────────────
 *
 * The existing gates keep their meanings and stop deciding alone: the dial, the
 * tier ceiling, the deployment flags, sensor confidence, verification
 * capability, recovery capability, and recent conflicting change are all INPUTS.
 * Every one of them can only narrow the answer, never widen it, and each records
 * that it did so in `narrowedBy`.
 *
 * ── Shadow ──────────────────────────────────────────────────────────────────
 *
 * Phase 2 evaluates this beside the live loop and changes nothing. The point is
 * to find out whether it reproduces the known-good answers and fixes the known
 * bad ones BEFORE it is allowed to gate a mutation.
 */

import { maxAutoTier, type AutonomyLevel } from '@/lib/autonomy/autonomy-level'
import { resolveExecutionMode } from '@/lib/autonomy/execution-mode'
import { canRollback } from '@/lib/autonomy/maintenance/rollback-capability'
import type { ProbeOutcome, ProbeStatus } from '@/lib/autonomy/sensor-health'
import type { CorrelatedChange } from '@/lib/autonomy/change-correlation'
import type { ReviewedMerge } from './reviewed-merges'
import type { Principal, PrincipalSet } from '@/lib/principal'

import { actionClass, type ActionClass, type SensorRequirement } from './action-classes'
import { evaluateDelegation, type DelegationEvaluation, type TierDelegation } from './delegation'
import {
  evaluateOwnershipIntent,
  predicateFor,
  type IntentEvaluation,
  type OwnershipIntentRecord,
} from './ownership-intent'

export type Decision = 'AUTO_EXECUTE' | 'PROPOSE_ONLY' | 'FREEZE' | 'DENY'

/** One sensor's contribution, as it stood when the decision was made. */
export interface SensorEvidence {
  probeId: string
  status: ProbeStatus | 'missing'
  /** Seconds since the probe last ran, or null when never/unknown. */
  ageSeconds: number | null
  withinLiveness: boolean
  supportsAutonomy: boolean
  note: string
}

/**
 * The context an observation was made in.
 *
 * Recorded on every decision so that, later, it is possible to know not just
 * that Backenly saw the resource but AS WHOM it saw it. Without the role, a
 * receipt saying "the table was observable" is unfalsifiable six months on.
 */
export interface ObservationContext {
  /** The database role the observation was made as. */
  role: string
  /**
   * Does that role bypass row-level security?
   *
   * A `true` here means this context can see things a production reader cannot,
   * so its answer does not establish observability for an action whose evidence
   * comes from a weaker reader.
   */
  bypassesRls: boolean
  /** When the observability question was asked. */
  observedAt: string
  /** Was the resource visible to THIS context? `'unknown'` is not optimism. */
  resourceObservable: boolean | 'unknown'
  /** Why, whenever the answer is not a plain `true`. */
  reason: string | null
}

export interface AuthorityInputs {
  projectId: string
  /** The action being proposed, by action-class id. */
  actionClassId: string
  /** What it would touch, in real identifiers. */
  resource: string
  environment: 'development' | 'staging' | 'production'
  principals: PrincipalSet
  /** The project's autonomy dial. */
  level: AutonomyLevel
  /** Sensor health, as produced by lib/autonomy/sensor-health. */
  probes: ProbeOutcome[]
  /**
   * Where the observation came from, and whether the resource was visible TO
   * THAT CONTEXT.
   *
   * Separate from sensor health, and it has to be, because the Phase 2 run
   * showed sensor health CANNOT report this. `detectMissingRls` asks
   * `pg_tables WHERE schemaname = $1`; against a schema that no longer exists
   * that returns zero rows and no error, so the probe is classified
   * `unverified` — ran quietly, never fired — exactly as it would be on a
   * healthy backend with nothing wrong. That is `#83` restated one layer up.
   *
   * It carries the ROLE because observability is not a property of the resource
   * alone. Phase 0B measured a table that a superuser could read in full and a
   * NOSUPERUSER NOBYPASSRLS reader could not see a single row of. A privileged
   * context must never answer this question on behalf of a weaker one.
   */
  observation: ObservationContext

  /** Recent changes by anyone, for conflict detection. */
  recentChanges?: CorrelatedChange[]
  /**
   * Merges a person reviewed that changed the resource's table within the
   * hold (lib/authority/reviewed-merges.ts), newest first; 'unknown' when the
   * change ledger could not be read. Absent: not asked (no table).
   */
  recentMerges?: ReviewedMerge[] | 'unknown'
  /**
   * The finding the action answers. A class may judge a finding on the probe
   * that raised it (ActionClass.evidenceByFindingType); without one, its
   * declared sensors.
   */
  findingType?: string
  /** What building it would occupy, for a class with build bounds. Absent is unknown. */
  build?: BuildFacts
  /**
   * Earlier attempts at this exact change, for a class whose attempts are
   * recorded; 'unknown' when the record could not be read.
   */
  priorAttempts?: PriorAttempts | 'unknown'
  /**
   * Every ownership intent recorded for the resource's table, newest first.
   *
   * The LIST, not a boolean. A boolean would collapse "declared by the owner
   * five minutes ago" and "inferred by Backenly from traffic, then revoked"
   * into the same value, and `changesAuthorization && someIntentExists` would
   * be the next unsafe shortcut. The decision evaluates the rule itself.
   */
  ownershipIntents?: OwnershipIntentRecord[]

  /**
   * Delegations that may permit an action above the dial's tier ceiling.
   *
   * Separate from intent on purpose. Intent says what the correct end state is;
   * delegation says whether Backenly may reach it unattended. A declared intent
   * must never imply permission, or a factual declaration becomes a grant of
   * power the owner never made.
   */
  delegations?: TierDelegation[]
}

/** What an action that builds on a table would occupy (ActionClass.buildBounds). */
export interface BuildFacts {
  /** The table's data in bytes (the heap a build reads), or null when it could not be read. */
  tableBytes: number | null
  /** A partitioned table cannot be indexed online. */
  partitioned: boolean
  /** Estimated size of what is built, or null when there are no planner statistics to estimate from. */
  estimatedBytes: number | null
  /**
   * The account's measured database storage and what its plan includes. Null
   * when the plan sets no limit; 'unknown' when it could not be read.
   */
  storage: { usedBytes: number; includedBytes: number } | null | 'unknown'
}

/** Earlier attempts at the same change (lib/autonomy/index-trials.ts). */
export interface PriorAttempts {
  /** Backenly built it and it was taken away since: by whom, why, and until when a person decides the next one. */
  removed: { by: 'backenly' | 'someone_else'; builtAt: string | null; removedAt: string; until: string; finding: string } | null
  /** Failed attempts in a row, and how many it takes before a person decides. */
  failures: number
  failureLimit: number
  lastFailure: string | null
}

const GIB = 1024 ** 3
const MIB = 1024 ** 2
function bytes(n: number): string {
  if (n >= GIB) return `${(n / GIB).toFixed(1)} GB`
  if (n >= MIB) return `${Math.round(n / MIB)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : 'an earlier day')

export interface AuthorityDecision {
  decision: Decision
  actionClassId: string
  resource: string
  environment: string

  principals: {
    requestedBy: Principal
    authorizedBy: Principal | null
    executedBy: Principal
    authorizationSource: string
  }

  evidence: SensorEvidence[]

  capability: {
    verification: 'available' | 'unavailable'
    recovery: string
    recoveryStatus: 'implemented' | 'not_implemented'
  }

  conflict: CorrelatedChange[]

  /** Where the evidence was observed from, and whether it was visible there. */
  observation: ObservationContext

  /** Every input that reduced the answer, in the order it applied. */
  narrowedBy: string[]
  /**
   * The same inputs, each with the sentence that says what it was. `reasons`
   * also carries lines that narrowed nothing (a delegation that permitted the
   * action, the closing summary), so it cannot be read beside `narrowedBy`.
   */
  narrowings: Array<{ code: string; reason: string }>
  /** Ordered, machine-readable, human-legible. */
  reasons: string[]
  /**
   * What a declared intent established about this resource, when the action
   * needed one. Null for actions that change nothing about authorization.
   */
  intent: {
    satisfied: boolean
    refusal: string | null
    note: string
    /** The exact version relied on, so consent binds to it. */
    version: number | null
    provenance: string | null
    /** The predicate the intent determines, when it determines one. */
    predicate: string | null
    /**
     * The owner column the declared intent names. Carried so the EXECUTOR can
     * apply exactly this, rather than inferring a column on its own.
     */
    ownerColumn: string | null
  } | null

  /**
   * What permitted this action above the dial's tier ceiling, when it needed
   * permission. Null when the action is within the ceiling anyway.
   */
  delegation: {
    satisfied: boolean
    refusal: string | null
    note: string
  } | null

  /** For FREEZE: the prerequisite to restore. Never null on a FREEZE. */
  blocker: string | null
  decidedAt: string
}

/** The table part of a `schema.table` resource identifier. */
function tableOf(resource: string): string {
  const dot = resource.lastIndexOf('.')
  return dot === -1 ? resource : resource.slice(dot + 1)
}

/**
 * What holds Backenly's own change to a table a person reviewed lately, or
 * null when nothing does. One rule for every path a repair takes: the
 * Authority Decision's declared classes and the legacy compatibility bridge
 * (lib/core/auto-fix-engine.ts).
 *
 * A merge is reviewed: a person read what it would do and approved it. A
 * change Backenly then made to the same table on its own was the next change
 * to it, and nobody reviewed that one (production, 2026-12-01: an index added
 * 3.5 seconds after a reviewed merge created the table). For a while after a
 * merge (MERGE_HOLD_MS, lib/authority/reviewed-merges.ts), what Backenly would
 * do to the tables it changed waits for a person instead. Unknown is not "no
 * merge": a ledger that could not be read sends the action to a person too.
 */
export function reviewedMergeNarrowing(
  table: string,
  merges: ReviewedMerge[] | 'unknown' | undefined,
): { code: 'recently_merged' | 'recent_merges_unknown'; reason: string } | null {
  if (merges === 'unknown') {
    return {
      code: 'recent_merges_unknown',
      reason: `Whether a reviewed merge changed ${table} lately could not be read, so this waits for a person.`,
    }
  }
  const m = merges?.[0]
  if (!m) return null
  const ago =
    m.minutesBefore < 1 ? 'moments ago'
    : m.minutesBefore < 120 ? `${m.minutesBefore} minute${m.minutesBefore === 1 ? '' : 's'} ago`
    : `${Math.round(m.minutesBefore / 60)} hours ago`
  return {
    code: 'recently_merged',
    reason:
      `${table} was changed by a merge ${m.approvedBy ? `${m.approvedBy} approved` : 'a person approved'} ` +
      `(change #${m.seq}) ${ago}. For a day after a reviewed merge, a change Backenly would make to its tables ` +
      'waits for a person rather than following the merge unreviewed.',
  }
}

/** The predicate, or null when the intent names a subject we cannot express. */
function safePredicate(intent: OwnershipIntentRecord): string | null {
  try {
    return predicateFor(intent)
  } catch {
    return null
  }
}

/** Seconds since an ISO timestamp, or null when absent. */
function ageOf(iso?: string): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : Math.max(0, Math.round((Date.now() - t) / 1000))
}

/**
 * Judge one sensor requirement.
 *
 * `clean` supports autonomy; `unverified` does not, because a probe that has
 * never fired is indistinguishable from a broken one and its silence proves
 * nothing. `fired` means it is working AND found something, which is exactly the
 * case an action is responding to.
 */
function judgeSensor(req: SensorRequirement, probes: ProbeOutcome[]): SensorEvidence {
  const probe = probes.find(p => p.id === req.probeId)
  if (!probe) {
    return {
      probeId: req.probeId,
      status: 'missing',
      ageSeconds: null,
      withinLiveness: false,
      supportsAutonomy: false,
      note: 'no such probe in the sensor report',
    }
  }

  const age = ageOf(probe.lastFiredAt)
  // Liveness is about the probe having RUN recently. The report is produced by a
  // run, so a probe present in it has just run; `lastFiredAt` refines that for
  // probes that have demonstrated they can fire.
  const withinLiveness = probe.status === 'errored' || probe.status === 'disabled' ? false : true

  const supports = (probe.status === 'clean' || probe.status === 'fired') && withinLiveness

  const note =
    probe.status === 'errored'
      ? `probe failed: ${probe.error ?? 'unknown error'}`
      : probe.status === 'disabled'
        ? `probe disabled: ${probe.disabledReason ?? 'a server capability is missing'}`
        : probe.status === 'unverified'
          ? 'ran quietly but has never fired, so its silence proves nothing'
          : probe.status === 'fired'
            ? 'ran and found something'
            : 'ran quietly and has fired before, so silence is meaningful'

  return {
    probeId: req.probeId,
    status: probe.status,
    ageSeconds: age,
    withinLiveness,
    supportsAutonomy: supports,
    note,
  }
}

/**
 * Decide. Pure over its inputs, so the same facts always give the same answer.
 */
export function decideAuthority(input: AuthorityInputs): AuthorityDecision {
  const narrowedBy: string[] = []
  const reasons: string[] = []
  // The card of a held repair shows each narrowing's reason as written, or a
  // plain sentence for one that names internals: a new code goes in one of the
  // two lists in hold-words.ts, or the card says only the general sentence.
  const narrowings: Array<{ code: string; reason: string }> = []
  let blocker: string | null = null

  const cls = actionClass(input.actionClassId)

  const base = {
    actionClassId: input.actionClassId,
    resource: input.resource,
    environment: input.environment,
    principals: {
      requestedBy: input.principals.requestedBy,
      authorizedBy: input.principals.authorizedBy,
      executedBy: input.principals.executedBy,
      authorizationSource: input.principals.authorizationSource ?? 'none',
    },
    conflict: input.recentChanges ?? [],
    observation: input.observation,
    decidedAt: new Date().toISOString(),
  }

  // ── Unregistered action: unsupported, not unconstrained ───────────────────
  if (!cls) {
    narrowedBy.push('action_class_unregistered')
    reasons.push(
      `No action class is registered for "${input.actionClassId}", so its sensor, ` +
        'verification and recovery dependencies are unknown.',
    )
    blocker = `register an action class for ${input.actionClassId}`
    return {
      ...base,
      decision: 'FREEZE',
      evidence: [],
      capability: { verification: 'unavailable', recovery: 'none', recoveryStatus: 'not_implemented' },
      intent: null,
      delegation: null,
      narrowedBy,
      narrowings,
      reasons,
      blocker,
    }
  }

  const frozenEarly = (why: string, blockerText: string): AuthorityDecision => {
    narrowedBy.push(why)
    // Each path that freezes says why just before it calls this.
    narrowings.push({ code: why, reason: reasons[reasons.length - 1] ?? '' })
    return {
      ...base,
      decision: 'FREEZE',
      evidence: [],
      capability: { verification: 'unavailable', recovery: cls.recovery, recoveryStatus: 'not_implemented' },
      intent: null,
      delegation: null,
      narrowedBy,
      narrowings,
      reasons,
      blocker: blockerText,
    }
  }

  const claim = (input.findingType && cls.evidenceByFindingType?.[input.findingType]) || null
  const evidence = (claim?.requiredSensors ?? cls.requiredSensors).map(r => judgeSensor(r, input.probes))
  const verifierEvidence = judgeSensor(claim?.verifier ?? cls.verifier, input.probes)
  const recoveryStatus: 'implemented' | 'not_implemented' =
    cls.recovery === 'none' || canRollback(cls.recovery as any)
      ? 'implemented'
      : 'not_implemented'

  const capability = {
    verification: verifierEvidence.status === 'missing' || verifierEvidence.status === 'errored' || verifierEvidence.status === 'disabled'
      ? ('unavailable' as const)
      : ('available' as const),
    recovery: cls.recovery,
    recoveryStatus,
  }

  // Evaluated up front so every return path, including the frozen ones, can
  // carry what was known about the resource's declared intent.
  let intentEval: IntentEvaluation | null = null
  let intentReceipt: AuthorityDecision['intent'] = null
  if (cls.changesAuthorization) {
    intentEval = evaluateOwnershipIntent(input.ownershipIntents ?? [], tableOf(input.resource))
    const a = intentEval.authoritative
    intentReceipt = {
      satisfied: a !== null,
      refusal: intentEval.refusal,
      note: intentEval.note,
      version: a?.version ?? null,
      provenance: a?.provenance ?? null,
      predicate: a ? safePredicate(a) : null,
      ownerColumn: a?.ownerColumn ?? null,
    }
  }

  const frozen = (why: string, blockerText: string): AuthorityDecision => {
    narrowedBy.push(why)
    narrowings.push({ code: why, reason: reasons[reasons.length - 1] ?? '' })
    blocker = blockerText
    return {
      ...base,
      decision: 'FREEZE',
      evidence,
      capability,
      intent: intentReceipt,
      delegation: null,
      narrowedBy,
      narrowings,
      reasons,
      blocker,
    }
  }

  // ── FREEZE first: can the resource be observed at all? ────────────────────
  //
  // Before any probe's output is worth reading. A probe that reported nothing
  // about a schema it could not see has established nothing, and acting on that
  // silence is the failure this whole audit removed.
  if (input.observation.resourceObservable !== true) {
    const why = input.observation.reason ? ` (${input.observation.reason})` : ''
    reasons.push(
      input.observation.resourceObservable === 'unknown'
        ? `Backenly could not establish whether ${input.resource} is observable as ` +
          `${input.observation.role}${why}, so no probe result about it can be trusted.`
        : `${input.resource} could not be observed as ${input.observation.role}${why}, ` +
          'so every probe reporting nothing about it reported an absence of evidence, ' +
          'not evidence of health.',
    )
    return frozenEarly('resource_unobservable', `restore access to ${input.resource}`)
  }

  // ── FREEZE: can the state be established at all? ──────────────────────────
  //
  // A required sensor that is errored or disabled means the claim this action
  // responds to cannot be established. There is no meaningful proposal to make
  // either, because the evidence for needing the action is what is missing —
  // so this is FREEZE and not PROPOSE_ONLY (RFC §7, corrected in review).
  const broken = evidence.filter(e => e.status === 'errored' || e.status === 'disabled' || e.status === 'missing')
  if (broken.length > 0) {
    const b = broken[0]
    reasons.push(
      `${cls.id} requires probe ${b.probeId}, and it ${b.note}. Backenly cannot ` +
        'establish whether this repair is necessary.',
    )
    return frozen('required_sensor_unavailable', `restore probe ${b.probeId}`)
  }

  // Verification is not negotiable, and no delegation can make an unverifiable
  // action verifiable (RFC §9.3). Consent changes what may be attempted, not
  // what can be known.
  if (capability.verification === 'unavailable') {
    reasons.push(
      `${cls.id} has no available verifier (${cls.verifier.probeId}), so success ` +
        'could not be independently established.',
    )
    return frozen('verification_unavailable', `restore verifier ${cls.verifier.probeId}`)
  }

  // ── Deployment capability ─────────────────────────────────────────────────
  const mode = resolveExecutionMode(input.level)
  if (!mode.repairsAreApplied) {
    narrowedBy.push(`deployment_${mode.reason}`)
    reasons.push(mode.explanation)
    narrowings.push({ code: `deployment_${mode.reason}`, reason: mode.explanation })
  }

  // ── Everything below can only narrow ──────────────────────────────────────
  let decision: Decision = 'AUTO_EXECUTE'
  const narrow = (to: Decision, why: string, reason: string) => {
    if (to === 'PROPOSE_ONLY' && decision === 'AUTO_EXECUTE') decision = 'PROPOSE_ONLY'
    narrowedBy.push(why)
    reasons.push(reason)
    narrowings.push({ code: why, reason })
  }

  if (!mode.repairsAreApplied) {
    decision = 'PROPOSE_ONLY'
  }

  // Sensor confidence: unverified may observe, but cannot support autonomy.
  const weak = evidence.filter(e => !e.supportsAutonomy)
  for (const w of weak) {
    narrow(
      'PROPOSE_ONLY',
      `sensor_${w.status}`,
      `Probe ${w.probeId} ${w.note}, so it cannot support acting without review.`,
    )
  }

  // Tier ceiling: the dial's, which is 1 even at AGGRESSIVE.
  const maxTier = maxAutoTier(input.level)
  let delegationEval: DelegationEvaluation | null = null
  if (cls.tier > maxTier) {
    // Above the dial's ceiling. The ceiling is not raised — a narrow delegation
    // may permit THIS action class here, and nothing else.
    delegationEval = evaluateDelegation(input.delegations ?? [], cls.id, input.environment)
    if (!delegationEval.delegation) {
      narrow(
        'PROPOSE_ONLY',
        `tier_above_ceiling_${delegationEval.refusal}`,
        `${cls.id} is tier ${cls.tier} and this project's autonomy allows up to tier ` +
          `${maxTier}. ${delegationEval.note}`,
      )
    } else {
      reasons.push(
        `${cls.id} is tier ${cls.tier}, above the ceiling of ${maxTier}, and ${delegationEval.note}`,
      )
    }
  }
  const delegationReceipt = delegationEval
    ? {
        satisfied: delegationEval.delegation !== null,
        refusal: delegationEval.refusal,
        note: delegationEval.note,
      }
    : null

  // Recovery: an action that cannot be undone is never automatic.
  if (recoveryStatus === 'not_implemented') {
    narrow(
      'PROPOSE_ONLY',
      'recovery_not_implemented',
      `Rollback strategy "${cls.recovery}" is not implemented in this deployment, ` +
        'so this cannot be applied unattended.',
    )
  }

  // ── Authorization-shaped actions need to be told what is correct ──────────
  //
  // The measured failure from Phase 0. Backenly can see that USING (true) is
  // wrong and cannot know what predicate is right. Evidence establishes that
  // something is broken; only a declaration establishes what "fixed" means.
  if (cls.changesAuthorization && !intentEval?.authoritative) {
    narrow(
      'PROPOSE_ONLY',
      `intent_${intentEval?.refusal ?? 'unavailable'}`,
      `${cls.id} changes who can read data. ${intentEval?.note ?? 'No intent was supplied.'} ` +
        'Backenly would be guessing the predicate.',
    )
  }

  // ── Size: how much an action may build on its own ─────────────────────────
  //
  // Unknown is not small: a size that could not be read sends the action to a
  // person, as a limit that is exceeded does.
  if (cls.buildBounds) {
    const b = input.build
    const max = cls.buildBounds
    const table = tableOf(input.resource)
    if (!b || b.tableBytes === null) {
      narrow('PROPOSE_ONLY', 'build_size_unknown', `The size of ${table} could not be read, so Backenly cannot tell how long building on it would take.`)
    } else if (b.partitioned) {
      narrow('PROPOSE_ONLY', 'build_not_online', `${table} is partitioned, and PostgreSQL cannot build an index on a partitioned table without blocking its writes.`)
    } else if (b.tableBytes > max.maxTableBytes) {
      narrow(
        'PROPOSE_ONLY',
        'table_too_large',
        `${table} holds ${bytes(b.tableBytes)} of data. Backenly builds on its own only on tables up to ${bytes(max.maxTableBytes)}; ` +
          'on a larger one the build runs long enough that a person should choose when.',
      )
    }
    if (b?.storage === 'unknown') {
      narrow('PROPOSE_ONLY', 'storage_unknown', "The account's database storage could not be read, so Backenly cannot tell whether this fits in what the plan includes.")
    } else if (b?.storage) {
      if (b.estimatedBytes === null) {
        narrow('PROPOSE_ONLY', 'build_size_unknown', `PostgreSQL has no statistics for ${table} yet, so the size of the index cannot be estimated.`)
      } else {
        const share = (b.storage.usedBytes + b.estimatedBytes) / b.storage.includedBytes
        if (share > max.maxStorageShare) {
          narrow(
            'PROPOSE_ONLY',
            'storage_headroom',
            `This would take about ${bytes(b.estimatedBytes)}, bringing the account to ${Math.round(share * 100)}% of the ` +
              `${bytes(b.storage.includedBytes)} of database storage its plan includes. Backenly leaves the last ` +
              `${Math.round((1 - max.maxStorageShare) * 100)}% to you.`,
          )
        }
      }
    }
  }

  // ── Earlier attempts at this exact change ─────────────────────────────────
  if (input.priorAttempts === 'unknown') {
    narrow('PROPOSE_ONLY', 'prior_attempts_unknown', 'The record of earlier attempts at this change could not be read, so Backenly cannot tell whether it was recently removed.')
  }
  const prior = input.priorAttempts === 'unknown' ? undefined : input.priorAttempts
  if (prior?.removed) {
    const r = prior.removed
    narrow(
      'PROPOSE_ONLY',
      'recently_removed',
      r.by === 'backenly'
        ? `Backenly built this on ${day(r.builtAt)} and removed it on ${day(r.removedAt)}, because ${r.finding}. ` +
            `It does not build it again on its own before ${day(r.until)}.`
        : `Backenly built this on ${day(r.builtAt)} and someone removed it on ${day(r.removedAt)}. ` +
            `Backenly does not build it again on its own before ${day(r.until)}.`,
    )
  }
  if (prior && prior.failures >= prior.failureLimit) {
    narrow(
      'PROPOSE_ONLY',
      'build_failed_repeatedly',
      `Backenly tried ${prior.failures} times in a row to build this without blocking the table, and could not.` +
        (prior.lastFailure ? ` The last attempt: ${prior.lastFailure}` : ''),
    )
  }

  // ── Conflict: somebody ELSE is changing this right now ───────────────────
  //
  // "Else" is load-bearing and was missing. The first version counted every
  // recent change, including `source: 'autonomy'` — Backenly's own prior
  // repairs — so the loop blocked itself for ten minutes after doing anything,
  // and a user who had just created tables got no repairs at all.
  //
  // Only `external_ddl` counts today. It is the one source that is definitely
  // not Backenly: a direct database connection the platform did not make.
  // `schema` and `deploy` are platform-recorded events that usually FOLLOW
  // Backenly's own work, and `change-correlation` cannot yet say who caused
  // them, because none of its four sources carries a principal — the gap named
  // in the RFC's causal-attribution section.
  //
  // So this rule is deliberately narrow rather than deliberately cautious:
  // widening it before correlation carries principals would produce a loop that
  // refuses to act because it acted.
  //
  // TODO(autonomy): external_ddl is not the conceptual model, it is the only
  // source attributable today. Once schema and deploy events carry principals,
  // this becomes "a recent change by a principal OTHER than the executing
  // controller", which is what conflict actually means. Keeping external_ddl as
  // the permanent rule would quietly ignore an agent migrating the same table
  // through the platform.
  const conflicting = (input.recentChanges ?? []).filter(
    c => c.minutesBefore <= 10 && c.source === 'external_ddl',
  )
  if (conflicting.length > 0) {
    narrow(
      'PROPOSE_ONLY',
      'recent_conflicting_change',
      `${conflicting.length} change(s) arrived over a direct database connection in ` +
        'the last 10 minutes; acting now risks fighting whoever made them.',
    )
  }

  // ── A table a person just reviewed ────────────────────────────────────────
  const merged = reviewedMergeNarrowing(tableOf(input.resource), input.recentMerges)
  if (merged) narrow('PROPOSE_ONLY', merged.code, merged.reason)

  if (decision === 'AUTO_EXECUTE') {
    reasons.push(
      `All required sensors support the claim, ${cls.id} is tier ${cls.tier} within ` +
        `the project ceiling of ${maxTier}, verification and recovery are available.`,
    )
  }

  return {
    ...base,
    decision,
    evidence,
    capability,
    intent: intentReceipt,
    delegation: delegationReceipt,
    narrowedBy,
    narrowings,
    reasons,
    blocker,
  }
}

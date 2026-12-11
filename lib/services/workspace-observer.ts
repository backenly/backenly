/**
 * WORKSPACE OBSERVER
 * ==================
 * The central health-check loop for the platform's "Runs Itself" pillar.
 *
 * Runs once a day (scheduled in instrumentation.ts) AND is triggered
 * immediately by schema changes, fix attempts, and deployment failures via
 * the event bus (lib/events/bus.ts). Only projects with something built are
 * ever scanned; see lib/projects/backend-presence.ts.
 *
 * Per project it:
 *   1. Loads the latest WorkspaceSchemaSnapshot
 *   2. Captures current live state from PostgreSQL (RLS, FKs, orphan tables,
 *      API drift, webhook health, auth error rate)
 *   3. Classifies each finding as safe-to-auto-fix or risky (needs approval)
 *   4. Leaves safe fixes to the repair loop, which applies them as governed
 *      changes (lib/autonomy/reconciler.ts)
 *   5. Writes HealthFinding records for everything found
 *   6. Sends a PlatformNotification for critical findings
 */

import { prisma } from '@/lib/db/prisma'
import { detectSubsystemRecurrence } from '@/lib/autonomy/subsystem-recurrence'
import { detectIntentDrift } from '@/lib/autonomy/intent-conformance'
import { detectFailingFunctions } from '@/lib/autonomy/function-failures'
import { detectFunctionsMissingIntegrations } from '@/lib/autonomy/function-integrations'
import { detectGuessedConstraints } from '@/lib/autonomy/guessed-constraints'
import { detectSchemaDesignDefects } from '@/lib/autonomy/schema-design'
import { probeQueryFailed } from '@/lib/core/drift-detector'
import { queryWorkspaceSchema } from './workspaceDatabase'
import {
  loadOwnershipCatalog,
  inferRlsPlanFromCatalog,
  severityForPlan,
  exposureReason,
} from './rls-ownership'
import { notReservedTableSql, isReservedWorkspaceTable } from '@/lib/security/workspace-schema'
import { createPlatformNotification } from '@/lib/notifications/platform'
import { summariseFinding } from '@/lib/core/finding-summaries'
import { criticalAlertIssues } from '@/lib/autonomy/critical-alert'
import {
  detectFkColumnsMissingConstraints,
  detectTablesWithNoApiDefinition,
  detectShadowMutations,
  detectMissingFkIndexes,
  checkAuthIntegrity,
  detectApiCoverageGaps,
  detectOverPermissiveRls,
  detectSensitiveColumnsAnyoneCanRead,
} from '@/lib/core/drift-detector'
import { checkIntegrationHealth } from '@/lib/core/integration-health'
import { verifyWorkflows } from '@/lib/core/workflow-verifier'
import {
  runContractVerification,
  probePlatformIngress,
  attributeAcrossRegions,
  settleTenantContract,
  reprobeSurface,
  failureKey,
  FLEET_FAULT_MIN_SHARE,
  type ProbeResult,
  type ProjectProbeOutcome,
} from '@/lib/services/contract-verifier'
import { isDataPlaneOutage } from '@/lib/core/fix-actions'
import { reportPlatformFault, type PlatformFaultReport } from '@/lib/autonomy/platform-faults'
import { reapUnattributableFindings, withdrawFindings } from '@/lib/core/finding-reaper'
import { readContractLiveness, recordContractSweepResult } from '@/lib/autonomy/data-plane-liveness'
import { writeFixHistory, findPreviousFix, buildResolutionText } from '@/lib/memory/fix-history'
import { isPersonDismissal, worseThanDismissed } from '@/lib/core/finding-decisions'
import { generateFixPlansFromRawFindings, type FixPlan } from '@/lib/core/fix-plan-generator'
import { runBuiltInVerification, type VerificationExecutionResult } from '@/lib/verification/verification-executor'
import { FLAGS } from '@/lib/config/flags'
import { watchableProjectsWhere, isWatchableProject } from '@/lib/projects/backend-presence'
import { canReach, skipUnreachable } from '@/lib/autonomy/region-skip'
import { projectRegion } from '@/lib/data-plane/regional'
import { partitionServed } from '@/lib/data-plane/serving'
import { findingDetailsKeptHere, quotesKeptHere } from '@/lib/data-plane/residency'
import type { CloudRegionId } from '@/lib/regions'

// ─── Types ───────────────────────────────────────────────────────────────────

// Re-export from shared types so existing imports keep working
export type { FindingType, FindingSeverity, FindingStatus, RawFinding } from '@/lib/core/types'
import type { FindingType, FindingSeverity, FindingStatus, RawFinding } from '@/lib/core/types'

export interface ObserverResult {
  projectId: string
  scannedAt: string
  findingsDetected: number
  autoFixed: number
  pendingApproval: number
  critical: number
  errors: string[]
  /** Phase 12 — populated when ENABLE_AUTO_FIX_PLANNER is on */
  fixPlans?: FixPlan[]
  /** Phase 13 — populated when ENABLE_VERIFICATION_EXECUTION + ENABLE_SAFE_VERIFICATION_MODE are on */
  verificationResult?: VerificationExecutionResult
  /**
   * Set when nothing was checked here. `served-elsewhere`: another region's
   * worker checks and repairs the project on its own schedule. `unreachable`:
   * this process cannot reach the project's region, and the skip is recorded
   * (lib/autonomy/region-skip.ts).
   */
  skipped?: 'served-elsewhere' | 'unreachable'
  /** The region whose worker checks the project, when it is served elsewhere. */
  region?: CloudRegionId
}

// ─── Main Entry Point ─────────────────────────────────────────────────────────

/**
 * Run the full observer pipeline for every project whose runtime is reachable.
 * Called by the daily cron (00:10 UTC, instrumentation.ts) and by
 * runObserverForProject for event-driven runs.
 *
 * Deliberately NOT gated on `isDeployed`. That flag is platform bookkeeping —
 * it records whether the user ran the deploy flow. It does not gate serving:
 * `/api/v1/{projectId}/auth/*` and `/db/*` answer for any project with tables
 * and an anonKey, deployed or not (only the `/v1/{projectId}` info route and
 * healthz consult it). Gating the observer on it meant a project could take
 * real end-user signups while never being probed again after its first
 * event-driven scan — the platform serving traffic it had stopped watching.
 * Probing must cover exactly what serves, so the gate is "something was
 * built" (watchableProjectsWhere), the same one every entry point asks.
 */
export async function runWorkspaceObserver(): Promise<{
  processed: number
  results: ObserverResult[]
  errors: string[]
}> {
  // Only projects this process can reach; the rest are recorded as skipped
  // (lib/autonomy/region-skip.ts) rather than observed as empty.
  const projects = await skipUnreachable(
    await prisma.project.findMany({
      where: watchableProjectsWhere(),
      select: { id: true, userId: true },
    }),
    'workspace-observer',
  )

  const results: ObserverResult[] = []
  const topLevelErrors: string[] = []

  // Process concurrently with a concurrency cap to avoid overwhelming the DB
  const CONCURRENCY = 5
  for (let i = 0; i < projects.length; i += CONCURRENCY) {
    const batch = projects.slice(i, i + CONCURRENCY)
    const settled = await Promise.allSettled(
      batch.map((p) => runObserverForProject(p.id))
    )
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        results.push(outcome.value)
      } else {
        topLevelErrors.push(String(outcome.reason?.message ?? outcome.reason))
      }
    }
  }

  return { processed: projects.length, results, errors: topLevelErrors }
}

/**
 * Contract-only sweep: probe every watchable project's live API surfaces and
 * persist the results. Runs far more often than the full observer.
 *
 * Split out because the two have opposite cost profiles. The full observer
 * does deep schema, RLS, drift and workflow analysis — dozens of workspace
 * queries per project, minutes of work, fine once a day. It is deterministic:
 * nothing in this module or its dependencies calls a model, so its cost is DB
 * time, not tokens. (An earlier version of this note said "LLM-backed"; that
 * was never true of this path and it misled a cost investigation.)
 * The contract probes are five HTTP calls, ~1s per project, and
 * they are the only detector that answers "is this backend answering its
 * users right now?". At daily cadence a total outage could run 24 hours
 * before anything noticed; that is the gap that let a signup outage last
 * sixty days. Cheap checks belong on a cheap-check schedule.
 *
 * This is the ONLY writer and resolver of `contract_surface_broken`, and it
 * judges nobody until it has seen everybody:
 *
 *   1. withdraw rows that no longer describe a tenant fault
 *   2. check the ingress once; if it is not there, report the platform and stop
 *   3. probe every watchable project
 *   4. attribute each failure (lib/services/contract-verifier.ts)
 *   5. report platform faults to the operator, heal the shared data plane if
 *      that is what failed, and settle each project with only its own failures
 *
 * It never notifies a tenant. A contract failure reaches the owner through the
 * Autonomy queue, and only when it is theirs.
 */
export async function runContractSweep(options: {
  /**
   * Narrow the pass to these projects (still only the watchable ones). For an
   * operator re-checking specific projects, and for tests. Fleet attribution
   * then compares within this set only.
   */
  projectIds?: string[]
  /**
   * Spread the projects' starts over this long (lib/scheduler/paced.ts).
   * Default: CONTRACT_SWEEP_WINDOW_MS for the fleet pass; none for a pass over
   * named projects, which an operator or a test is waiting on.
   */
  windowMs?: number
} = {}): Promise<{
  processed: number
  broken: number
  errors: string[]
  platformFaults: PlatformFaultReport[]
}> {
  const errors: string[] = []
  const platformFaults: PlatformFaultReport[] = []
  let broken = 0

  await reapUnattributableFindings().catch((err: any) => {
    errors.push(`[reap] ${err?.message ?? String(err)}`)
  })

  // Only projects this process can reach; the rest are recorded as skipped
  // (lib/autonomy/region-skip.ts) rather than probed and filed as broken.
  const projects = await skipUnreachable(
    await prisma.project.findMany({
      where: options.projectIds
        ? { id: { in: options.projectIds }, ...watchableProjectsWhere() }
        : watchableProjectsWhere(),
      select: { id: true },
    }),
    'contract-sweep',
  )
  if (projects.length === 0) return { processed: 0, broken, errors, platformFaults }

  const ingress = await probePlatformIngress()
  if (!ingress.ok) {
    // Nothing is probed, resolved or heartbeated. Liveness goes stale and
    // reads "unknown" after the heartbeat window, which is the truth.
    const fault: PlatformFaultReport = {
      kind: 'ingress_unreachable',
      detail: ingress.detail,
      origin: ingress.origin,
      projectIds: projects.map(p => p.id),
    }
    reportPlatformFault(fault)
    platformFaults.push(fault)
    return { processed: 0, broken, errors, platformFaults }
  }

  // Each project's probes start at their own moment across the window, two
  // projects at most at once. The probes enter the web process that answers
  // every request, and five projects at a time, back to back from second 40,
  // slowed every request it answered for as many seconds as the fleet took
  // (production QA, 2026-12-03: seconds 40-49, /api/health/live at 195 ms
  // against 70). Attribution still compares the projects of one pass, and a
  // failure that would be filed against a tenant is re-checked at one moment
  // against projects that answered (recheckTenantFailures), so spreading the
  // probes never turns a short platform fault into tenant faults. Projects a
  // pass could not start go first the next minute.
  const { allSettledPaced } = await import('@/lib/scheduler/paced')
  const windowMs = options.windowMs ?? (options.projectIds ? 0 : CONTRACT_SWEEP_WINDOW_MS)
  const outcomes: ProjectProbeOutcome[] = []
  const probed = await allSettledPaced(
    projects,
    async (p) => ({ projectId: p.id, results: await runContractVerification(p.id) }),
    {
      pass: options.projectIds ? 'contract-sweep-named' : 'contract-sweep',
      key: (p) => p.id,
      windowMs,
      concurrency: CONTRACT_SWEEP_CONCURRENCY,
    },
  )
  let notStarted = 0
  for (const outcome of probed) {
    if (outcome.status === 'fulfilled') outcomes.push(outcome.value)
    else if (outcome.status === 'rejected') errors.push(String(outcome.reason?.message ?? outcome.reason))
    else notStarted++
  }
  if (notStarted > 0) {
    console.warn(`[ContractSweep] ${notStarted} of ${projects.length} projects not probed this minute; they go first in the next`)
  }

  // Faults are attributed fleet-wide and within each region, because each
  // region has its own data plane (attributeAcrossRegions). A project whose
  // region cannot be looked up is not settled this pass: placing it in the
  // wrong region would attribute its failures against the wrong plane.
  const regionOf = new Map<string, CloudRegionId>()
  for (const { projectId } of outcomes) {
    try {
      regionOf.set(projectId, await projectRegion(projectId))
    } catch (err: any) {
      errors.push(`[${projectId}] ${err?.message ?? String(err)}`)
    }
  }
  const placed = outcomes.filter(o => regionOf.has(o.projectId))
  const attribution = attributeAcrossRegions(placed, id => regionOf.get(id) as CloudRegionId)
  await recheckTenantFailures(attribution, placed, regionOf).catch((err: any) => {
    errors.push(`[recheck] ${err?.message ?? String(err)}`)
  })

  for (const f of attribution.platformFaults) {
    const fault: PlatformFaultReport = {
      kind: f.kind,
      detail: f.detail,
      surface: f.surface,
      status: f.status,
      projectIds: f.projectIds,
      origin: ingress.origin,
      ...(f.region ? { region: f.region } : {}),
    }
    reportPlatformFault(fault)
    platformFaults.push(fault)
  }

  // A data plane serves one region. When it fails for that region's projects,
  // the repair is a platform action taken once for the region, not a finding
  // per tenant. healDataPlane is single-flighted per region and re-verifies
  // against that region's PostgREST probe before it restarts anything.
  const regionsDown = new Set<CloudRegionId>()
  for (const f of attribution.platformFaults) {
    const dataPlane =
      f.kind === 'surface_failing_fleetwide' &&
      isDataPlaneOutage({ surface: f.surface, httpStatus: f.status === 'timeout' ? null : f.status ?? null })
    if (dataPlane) for (const id of f.projectIds) regionsDown.add(regionOf.get(id) as CloudRegionId)
  }
  for (const region of regionsDown) {
    try {
      const { healDataPlane, describeHeal } = await import('@/lib/postgrest/supervisor')
      const heal = await healDataPlane(null, region)
      if (!heal.healthy) errors.push(`[data-plane heal ${region}] ${describeHeal(heal)}`)
    } catch (err: any) {
      errors.push(`[data-plane heal ${region}] ${err?.message ?? String(err)}`)
    }
  }

  // Settling writes this pass's records: database work, a few projects at a time.
  const SETTLE_CONCURRENCY = 5
  for (let i = 0; i < placed.length; i += SETTLE_CONCURRENCY) {
    const batch = placed.slice(i, i + SETTLE_CONCURRENCY)
    const settled = await Promise.allSettled(
      batch.map(async ({ projectId, results }) => {
        const findings = await settleTenantContract(
          projectId,
          results,
          attribution.tenantBroken.get(projectId) ?? [],
          attribution.answeredBySurface,
        )
        // What the previous pass found broken, read before this pass's
        // heartbeat replaces it.
        const previous = await readContractLiveness(projectId).catch(() => null)

        // The heartbeat, written on every pass whose outcome is KNOWN.
        //
        // Before it existed a clean sweep recorded nothing, so "no open
        // contract_surface_broken finding" was ambiguous between "verified
        // answering" and "never checked", and reading the second as the first
        // is how detectMissingRls reported green while dead. A surface the
        // platform could not settle this pass is unknown, not healthy, so that
        // project gets no heartbeat and its liveness goes stale rather than
        // green. Written before the findings so a failure while writing them
        // still leaves an accurate record of when the probe last ran.
        if (!attribution.unknown.has(projectId)) {
          await recordContractSweepResult(
            projectId,
            findings.map(f => String((f.details as Record<string, unknown>)?.surface ?? 'unknown')),
          )
        }

        for (const finding of findings) {
          // Most broken surfaces are symptoms whose cause is outside this
          // project's schema (process down, route unmounted, proxy
          // misconfigured), and those go straight to a human rather than
          // getting an invented repair.
          //
          // The data-plane shape carries a real `fix` (see contract-verifier),
          // and this sweep is the path that runs OFTEN — hardcoding
          // `pending_approval` here meant the frequent probe could only ever
          // file the finding, never act on it, so the one detector that notices
          // an outage within a minute was also the one that could not heal it.
          if (finding.autoFixable && finding.fix) {
            try {
              await finding.fix()
              await writeFinding(projectId, finding, 'auto_fixed', true, new Date())
            } catch (err: any) {
              finding.details.fixError = err?.message ?? String(err)
              await writeFinding(projectId, finding, 'pending_approval', false)
            }
          } else if (previous?.brokenSurfaces?.includes(String(finding.details?.surface ?? ''))) {
            // A person is asked only about a surface that failed this pass and
            // the one before. One failing pass is often a moment, not a fault:
            // right after a restore, a surface failed once and answered a
            // minute later, and its finding came and went in the queue
            // (production QA, 2026-11-09). The heartbeat above already records
            // this pass's failure, so a fault that lasts is filed on the next
            // pass. The data-plane repair above does not wait: it re-checks
            // against its own probe before acting, and a failed repair is filed.
            await writeFinding(projectId, finding, 'pending_approval', false)
          }
        }
        return findings.length
      }),
    )
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') broken += outcome.value
      else errors.push(String(outcome.reason?.message ?? outcome.reason))
    }
  }

  if (broken > 0 || errors.length > 0 || platformFaults.length > 0) {
    console.warn(
      `[ContractSweep] ${projects.length} projects | ${broken} tenant surfaces broken | ` +
      `${platformFaults.length} platform faults | ${errors.length} scan errors`,
    )
  }

  return { processed: placed.length, broken, errors, platformFaults }
}

/** How long the fleet pass spreads its projects' starts over: well inside the minute. */
export const CONTRACT_SWEEP_WINDOW_MS = 45_000

/** Projects probed at once by the contract sweep. Each sends four or five requests to this process. */
export const CONTRACT_SWEEP_CONCURRENCY = 2

/** Projects that answered a surface, probed again beside a failure on it (recheckTenantFailures). */
const RECHECK_CONTROLS = 3

/**
 * Re-check, at one moment, every failure this pass would file against a tenant.
 *
 * The pass probes its projects across the minute, so a platform fault shorter
 * than the pass shows on the projects probed while it lasted, which can be
 * fewer than the fleet share and would then read as theirs. Each such failure
 * is probed again on its project together with up to RECHECK_CONTROLS projects
 * of the same region that answered that surface in this pass:
 *   - the project answers now: it was a moment, not a fault, and is dropped;
 *   - the controls fail the same way too, or nothing could connect: the
 *     platform's, reported as such and settled for no one;
 *   - only the project still fails: the tenant's, as before.
 * With no project to compare against (one project in its region) the failure
 * stays the tenant's, as attribution has always had it.
 */
async function recheckTenantFailures(
  attribution: ReturnType<typeof attributeAcrossRegions>,
  placed: ProjectProbeOutcome[],
  regionOf: Map<string, CloudRegionId>,
): Promise<void> {
  if (attribution.tenantBroken.size === 0) return
  const answered = new Map<string, string[]>()
  for (const { projectId, results } of placed) {
    for (const r of results) {
      if (!r.ok) continue
      const k = `${regionOf.get(projectId)}|${r.surface}`
      answered.set(k, [...(answered.get(k) ?? []), projectId])
    }
  }
  const markUnknown = (projectId: string, surface: ProbeResult['surface']) => {
    const set = attribution.unknown.get(projectId) ?? new Set()
    set.add(surface)
    attribution.unknown.set(projectId, set)
  }

  for (const [projectId, failures] of [...attribution.tenantBroken]) {
    const kept: ProbeResult[] = []
    for (const failure of failures) {
      const controls = (answered.get(`${regionOf.get(projectId)}|${failure.surface}`) ?? [])
        .filter((id) => id !== projectId)
        .slice(0, RECHECK_CONTROLS)
      const [again, ...others] = await Promise.all([
        reprobeSurface(projectId, failure.surface),
        ...controls.map((id) => reprobeSurface(id, failure.surface)),
      ])
      if (!again || again.ok) continue
      const sameFailure = others.filter((o) => o && !o.ok && failureKey(o) === failureKey(again)).length
      const platform =
        again.transport === 'unreachable' ||
        (controls.length > 0 && sameFailure >= Math.max(1, Math.ceil(controls.length * FLEET_FAULT_MIN_SHARE)))
      if (platform) {
        markUnknown(projectId, failure.surface)
        attribution.platformFaults.push({
          kind: 'surface_failing_fleetwide',
          surface: failure.surface,
          status: again.status ?? (again.transport === 'timeout' ? 'timeout' : undefined),
          projectIds: [projectId, ...controls],
          probed: controls.length + 1,
          detail:
            `${failure.surface} failed with ${again.status ?? again.transport ?? 'no status'} on ${sameFailure + 1} of ` +
            `${controls.length + 1} projects re-checked at one moment`,
          ...(regionOf.get(projectId) ? { region: regionOf.get(projectId) } : {}),
        })
        continue
      }
      kept.push(failure)
    }
    if (kept.length > 0) attribution.tenantBroken.set(projectId, kept)
    else attribution.tenantBroken.delete(projectId)
  }
}

/**
 * Run the observer for a single project.
 * Safe to call repeatedly — findings are de-duplicated by type+status.
 */
export async function runObserverForProject(projectId: string): Promise<ObserverResult> {
  const result: ObserverResult = {
    projectId,
    scannedAt: new Date().toISOString(),
    findingsDetected: 0,
    autoFixed: 0,
    pendingApproval: 0,
    critical: 0,
    errors: [],
  }

  // A project is checked and repaired only by the region that serves it
  // (lib/autonomy/region-skip.ts). The scheduled passes keep to their own
  // projects before they get here, but a mutation's event, the event bus and
  // the console reach this function for any project, so the rule is kept here,
  // where every caller passes: nothing here detects or repairs a project
  // another region serves. One this process cannot reach is skipped and
  // recorded, as the scheduled passes do.
  const { served } = await partitionServed([{ id: projectId }])
  if (served.length === 0) {
    const region = await projectRegion(projectId)
    console.log(`[WorkspaceObserver] project=${projectId} is checked by its own region's worker (${region}); nothing was scanned here`)
    return { ...result, skipped: 'served-elsewhere', region }
  }
  if (!(await canReach(projectId, 'observer'))) return { ...result, skipped: 'unreachable' }

  // Nothing built means nothing can be wrong. This gate, like the region's, is
  // here rather than at the callers because five of them reach this function
  // (the dashboard's first-load kick, Re-scan, the event bus, the cron route
  // and the daily sweep) and the one that did not check is the one that
  // emailed a customer about a project they had only named. Not stamping
  // lastObservedAt is deliberate: "never checked" is the truth.
  if (!(await isWatchableProject(projectId))) return result

  // One scan per project at a time in this process. The dashboard's first-load
  // kick, Re-scan, the event bus and the settled-build pass can all land
  // together, and two concurrent scans race writeFinding's find-then-create
  // into duplicate rows.
  if (observing.has(projectId)) {
    result.errors.push('a scan of this project is already running')
    return result
  }
  observing.add(projectId)
  try {
    return await observeProject(projectId, result)
  } finally {
    observing.delete(projectId)
  }
}

const observing = new Set<string>()

// ─── Defects the data opens ──────────────────────────────────────────────────
//
// The loop evaluates every invariant each minute, and records only what it
// would repair itself; a notify-only gap reaches people when a pass here sees
// it. A build or a migration asks for that pass (lib/autonomy/event-trigger.ts,
// the event bus). The schema design probe's gaps open with no event at all:
// they appear when autovacuum analyses a table, a minute or so after its rows
// were written, by the app or a seed script, through no tool. Left to the
// daily run, a defect the loop could see within minutes was recorded nowhere
// for up to a day. So the loop hands its gaps here, and when one of these types
// has no finding a pass records it.
const RECORDED_ON_THE_LOOPS_WORD = new Set<string>(['schema_design_defect'])

/** How long a project waits between passes asked for this way, whatever the loop keeps seeing. */
export const LOOP_ASKED_PASS_EVERY_MS = 10 * 60_000
const loopAskedAt = new Map<string, number>()

/**
 * Run a pass for the gaps the loop saw that no finding records yet: no live
 * row, and no dismissal by a person (a dismissed finding stays dismissed, and
 * asking again would only find it held). Resolves to whether a pass ran.
 */
export async function observeGapsTheLoopSaw(
  projectId: string,
  gaps: ReadonlyArray<{ type: string; details: Record<string, unknown> }>,
): Promise<boolean> {
  const seen = gaps.filter((g) => RECORDED_ON_THE_LOOPS_WORD.has(g.type))
  if (seen.length === 0) return false

  // Imported lazily: desired-state imports this module.
  const { gapIdentity } = await import('@/lib/autonomy/desired-state')
  const rows = await prisma.healthFinding.findMany({
    where: { projectId, type: { in: [...RECORDED_ON_THE_LOOPS_WORD] }, status: { in: ['open', 'pending_approval', 'dismissed'] } },
    select: { type: true, status: true, details: true },
  })
  const recorded = new Set(
    rows
      .filter((r) => r.status !== 'dismissed' || isPersonDismissal(r.details))
      .map((r) => gapIdentity(r.type, (r.details ?? {}) as Record<string, unknown>)),
  )
  if (seen.every((g) => recorded.has(gapIdentity(g.type, g.details)))) return false

  // A pass that ran and still left one unrecorded (its probe failed, say) is
  // not repeated every minute.
  const asked = loopAskedAt.get(projectId)
  if (asked !== undefined && Date.now() - asked < LOOP_ASKED_PASS_EVERY_MS) return false
  if (loopAskedAt.size >= 10_000) loopAskedAt.clear()
  loopAskedAt.set(projectId, Date.now())
  const result = await runObserverForProject(projectId)
  return !result.skipped
}

async function observeProject(projectId: string, result: ObserverResult): Promise<ObserverResult> {

  // Gather all raw findings in parallel — each detector is isolated
  const detectors = [
    // ── Existing checks ──────────────────────────────────────────────────────
    detectMissingRls(projectId),
    // The mirror image of detectMissingRls: RLS on with zero policies denies
    // everyone. One probe cannot answer both questions — see the note on the
    // detector.
    detectRlsDeniesEverything(projectId),
    detectApiDrift(projectId),
    detectBrokenWebhooks(projectId),
    detectOrphanTables(projectId),
    detectAuthSpike(projectId),
    detectDeployFailure(projectId),
    // ── 3.1 Schema Drift ─────────────────────────────────────────────────────
    detectFkColumnsMissingConstraints(projectId),
    detectTablesWithNoApiDefinition(projectId),
    detectShadowMutations(projectId),
    detectMissingFkIndexes(projectId),
    // ── 3.2 Auth Integrity ────────────────────────────────────────────────────
    checkAuthIntegrity(projectId),
    // ── 3.3 Integration Health ────────────────────────────────────────────────
    checkIntegrationHealth(projectId),
    // ── 3.4 Workflow Correctness ──────────────────────────────────────────────
    verifyWorkflows(projectId),
    // ── 3.5 API Coverage ─────────────────────────────────────────────────────
    detectApiCoverageGaps(projectId),
    // The runtime contract is NOT probed here. runContractSweep is its only
    // writer and resolver, because only a pass that has seen every project can
    // tell a tenant's broken surface from the platform's. Probing it here as
    // well is what emailed a customer about an outage that was ours.
    // Daily, not per-minute, and deliberately so: this reports that repairs
    // across one area have stopped holding, which is a slow-moving structural
    // signal. It also has no executable fix (notify_only / Tier 3), so the
    // reconciler would never mint a finding for it -- ensureFinding is reached
    // only from the WOULD_AUTO_APPLY branch. The observer is the path that
    // persists non-auto findings, which is what this is.
    detectSubsystemRecurrence(projectId),
    // A column the developer asked for that the database no longer has, or has
    // as a different kind of thing. The per-minute loop evaluates this invariant
    // but, like every notify_only gap, never mints a finding for it, so without
    // this line it was detected every minute and recorded nowhere: nobody was
    // told, and the investigator, which reads findings, never saw one.
    detectIntentDrift(projectId),
    // A function that keeps failing on its own runs. notify_only for the same
    // reason: without this line the loop saw it every minute, no row was
    // written, and Overview's "broken guarantees" stayed at 0.
    detectFailingFunctions(projectId),
    // A function whose code uses an integration the project has not connected.
    // It runs and gets nothing, often without failing, so the run log alone
    // never shows it.
    detectFunctionsMissingIntegrations(projectId),
    // A rule Backenly added from a name, which the request did not ask for.
    // Approval-gated, so the loop never mints a finding for it: this is where
    // it reaches the Review Queue, as a removal a person approves or declines.
    detectGuessedConstraints(projectId),
    // Columns named like credentials or personal data in a table anyone with
    // the publishable key can read in full. Notify-only, so recorded here.
    detectSensitiveColumnsAnyoneCanRead(projectId),
    // An always-true write policy on a table with no owner column: the loop
    // probes it (rls_policies_are_not_wide_open) but, being the owner's
    // question, never mints a finding for it. The ones the loop repairs are
    // left to the loop.
    detectOverPermissiveRls(projectId).then((found) => found.filter((f) => !f.autoFixable)),
    // Column types and constraints the data contradicts: money in a float, an
    // email column unique in practice with nothing enforcing it, a status
    // column with no CHECK. Notify-only, since every fix migrates an existing
    // column, so the loop evaluates it every minute and this is where it is
    // recorded. A finding names values from the data (a sampled amount, the
    // statuses in use) only where the project's data is kept with it.
    quotesKeptHere(projectId).then((quoteValues) => detectSchemaDesignDefects(projectId, { quoteValues })),
  ]

  const settled = await Promise.allSettled(detectors)
  const allFindings: RawFinding[] = []

  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') {
      allFindings.push(...outcome.value)
    } else {
      result.errors.push(String(outcome.reason?.message ?? outcome.reason))
    }
  }

  result.findingsDetected = allFindings.length

  // Criticals still unresolved after this pass, with when each was first seen.
  // Only these can reach the owner's inbox (see notifyCritical).
  const outstandingCritical: Array<{ finding: RawFinding; firstDetectedAt: Date }> = []

  // Record each finding: the repair loop repairs the safe ones, a person the rest
  for (const finding of allFindings) {
    // A person dismissed this finding: it stays dismissed, and nothing about
    // it is counted, filed or emailed, unless it is now worse than when they
    // dismissed it (lib/core/finding-decisions.ts).
    if (await heldDismissed(projectId, finding).catch(() => false)) continue

    // Pillar 5.3: If this finding type was previously fixed and has re-appeared,
    // escalate severity rather than repeating the same auto-fix loop. A fix a
    // person undid does not count: the problem is back because they chose so.
    const previousFix = await findPreviousFix(projectId, finding.type, finding.details).catch(() => null)
    if (previousFix && finding.severity !== 'critical') {
      finding.severity = 'critical'
      finding.autoFixable = false
      finding.details = {
        ...finding.details,
        escalated: true,
        // Said to the owner in the critical-issue email (lib/autonomy/critical-alert.ts).
        escalationReason: previousFix.automatic
          ? 'Backenly fixed this before and it came back, so it is waiting for you rather than being fixed again.'
          : 'This was fixed before, with your approval, and it came back, so it is waiting for you rather than being fixed again.',
      }
    }

    if (finding.severity === 'critical') result.critical++

    let status: FindingStatus

    // The observer repairs nothing. Every repair it could make (RLS on an
    // exposed table, a policy for a deny-all table, an index on a reference
    // column) is an invariant the repair loop probes with these same detectors
    // (lib/autonomy/desired-state.ts), and the loop applies it through
    // runAutoFix: a governed change in the change ledger, under the master flag,
    // the dial, the circuit breaker and the change freeze during an incident.
    // Repairing here as well was a second path with none of those. The settled
    // pass a minute after a build created an index while the loop was frozen
    // for an incident, the index was in no change record, and restoring the
    // build was then refused because its table had changed since.
    //
    // So the finding stays open for the loop, and when the flags or the dial
    // hold the repair back it says why. Imported lazily: desired-state imports
    // this module.
    if (finding.autoFixable) {
      const [{ repairRefusal }, { deriveTier }] = await Promise.all([
        import('@/lib/authority/gate'),
        import('@/lib/autonomy/desired-state'),
      ])
      status = 'open'
      const refusal = await repairRefusal(projectId, deriveTier(finding.type, finding.details))
      if (refusal) finding.details = { ...finding.details, notAppliedBecause: refusal }
    } else if (finding.autoFixable === false) {
      status = 'pending_approval'
      result.pendingApproval++
    } else {
      status = 'open'
    }

    const written = await writeFinding(projectId, finding, status, false)
    if (finding.severity === 'critical' && !written.held) {
      outstandingCritical.push({ finding, firstDetectedAt: written.firstDetectedAt })
    }
  }

  // Resolve workflow findings whose workflow is no longer broken. The verifier
  // reports CURRENT state each scan, so any open/pending workflow_broken row
  // for a workflow absent from this scan's results is stale — without this
  // reap, a queued workflow finding survived forever once the workflow healed
  // (or once a detector false-positive was corrected). Best-effort.
  try {
    const brokenNow = new Set(
      allFindings
        .filter((f) => f.type === 'workflow_broken')
        .map((f) => String((f.details as { workflow?: unknown })?.workflow ?? '')),
    )
    const workflowRows = await prisma.healthFinding.findMany({
      where: { projectId, type: 'workflow_broken', status: { in: ['open', 'pending_approval'] } },
      select: { id: true, details: true },
    })
    // Withdrawn, not marked fixed: Backenly did not repair these, so they must
    // not appear as "Backenly fixed …" (lib/autonomy/resolution.ts).
    await withdrawFindings(
      workflowRows.filter((f) => !brokenNow.has(String((f.details as { workflow?: unknown } | null)?.workflow ?? ''))),
      'workflow_reaper',
    )
  } catch { /* best-effort — a failed cleanup must never fail the scan */ }

  // Reap stale missing_fk findings by POSITIVELY verifying each one against the
  // live schema — never by absence from this scan (the FK probe swallows query
  // errors into an empty result, so "absent" can't be trusted to mean "gone").
  // A queued missing_fk row is closed only when we can prove it no longer holds:
  //   • the FK constraint now exists
  //   • the column no longer exists (table was reshaped)
  //   • the column has no resolvable target (external/polymorphic id,
  //     e.g. stripe_session_id — never a FK)
  //   • the column's type cannot be linked to the key it would point at
  //     (user_id text beside users.id uuid): PostgreSQL refuses that key, so
  //     it was never one to offer, and approving it could only fail
  // Each is withdrawn, never marked fixed: a repair the loop or an approval ran
  // has already closed its finding, so a row still open here was settled by
  // something else (lib/autonomy/resolution.ts). Anything still genuinely
  // missing its FK is left untouched. Best-effort.
  try {
    const openFk = await prisma.healthFinding.findMany({
      where: { projectId, type: 'missing_fk', status: { in: ['open', 'pending_approval'] } },
      select: { id: true, details: true },
    })
    if (openFk.length > 0) {
      const wsSchema = `workspace_${projectId}`
      // One pass over the live schema: which (table,column) pairs exist, and
      // which already carry a FK constraint.
      const [colRows, fkRows] = await Promise.all([
        queryWorkspaceSchema(projectId,
          `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1`,
          wsSchema).catch(() => ({ rows: [] })),
        queryWorkspaceSchema(projectId,
          `SELECT tc.table_name, kcu.column_name
             FROM information_schema.table_constraints tc
             JOIN information_schema.key_column_usage kcu
               ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema AND tc.table_name = kcu.table_name
            WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1`,
          wsSchema).catch(() => ({ rows: [] })),
      ])
      const located = (rows: any): string[] => (rows?.rows ?? rows ?? []).map((r: any) => `${r.table_name}.${r.column_name}`)
      const colSet = new Set<string>(located(colRows))
      const fkSet = new Set<string>(located(fkRows))
      const { buildWorkspaceTableNameMap, loadWorkspaceColumnTypes, missingKeyOfferIsSettled } =
        await import('@/lib/ai/fk-repair')
      const tableMap = await buildWorkspaceTableNameMap(projectId).catch(() => new Map<string, string>())
      // Null when the types could not be read: then no finding is closed on
      // their account.
      const columnTypes = await loadWorkspaceColumnTypes(projectId).catch(() => null)

      const settled: typeof openFk = []
      for (const f of openFk) {
        const d = (f.details ?? {}) as { tableName?: unknown; columnName?: unknown }
        const table = typeof d.tableName === 'string' ? d.tableName : ''
        const column = typeof d.columnName === 'string' ? d.columnName : ''
        if (!table || !column) continue
        if (missingKeyOfferIsSettled({ table, column, keyed: fkSet, columns: colSet, tableNameMap: tableMap, columnTypes })) {
          settled.push(f)
        }
      }
      await withdrawFindings(settled, 'fk_reaper')
    }
  } catch { /* best-effort — a failed cleanup must never fail the scan */ }

  // Self-heal stale false positives. `users` (auth-managed via /auth/*) and
  // reserved internal tables are never eligible for a generic REST API or an
  // orphan-table flag (the platform itself creates `users` on first signup),
  // so any lingering finding on them — written before the detectors excluded
  // them — must be closed here. Nothing re-detects them to resolve them
  // otherwise, so they'd show "Critical: No REST API — users" forever. Scoped to
  // exactly those table names, so it can never close a real finding. Best-effort.
  try {
    const staleApiFindings = await prisma.healthFinding.findMany({
      where: {
        projectId,
        type: { in: ['missing_api_definition', 'missing_api_crud', 'orphan_table'] },
        status: { in: ['open', 'pending_approval'] },
      },
      select: { id: true, details: true },
    })
    // Withdrawn as retired detections, so they are never read as a person's
    // dismissal (lib/core/finding-decisions.ts).
    await withdrawFindings(
      staleApiFindings.filter((f) => {
        const name = (f.details as { tableName?: unknown } | null)?.tableName
        return typeof name === 'string'
          && (name.toLowerCase() === 'users' || isReservedWorkspaceTable(name))
      }),
      'detector_retired',
    )
  } catch { /* best-effort — a failed cleanup must never fail the scan */ }

  // Self-heal AI functions stuck in status='error'. lastError only clears on
  // the next successful run, but broken functions stop being invoked — so a
  // function that crashed on a since-fixed platform bug (e.g. the route-module
  // runner's missing params arg) stays red forever without this. Route modules
  // whose stored code re-validates clean and whose error matches a known
  // runner-contract bug are restored outright (no LLM); genuinely broken code
  // is regenerated through the validated fixers, LLM-budget-capped per scan.
  //
  // Rewriting a project's function is an autonomous repair like any other, so
  // it asks what every repair asks: the deployment's flags and the owner's
  // dial (repairRefusal, tier 1: it changes behaviour) and the incident freeze
  // (lib/autonomy/change-freeze.ts). It used to run whatever the dial said,
  // even at Off. A function is not schema, so the change ledger has no record
  // of it; the function keeps its own.
  try {
    const errored = await prisma.aiFunction.count({ where: { projectId, status: 'error', lastError: { not: null } } })
    if (errored > 0) {
      const [{ repairRefusal }, { heldForIncident }] = await Promise.all([
        import('@/lib/authority/gate'),
        import('@/lib/autonomy/change-freeze'),
      ])
      const refusal = await repairRefusal(projectId, 1)
      if (refusal) {
        console.log(`[WorkspaceObserver] not healing ${errored} errored function(s) for ${projectId}: ${refusal}`)
      } else if (!(await heldForIncident(projectId, { loop: 'maintenance', via: 'function_heal', wouldHaveApplied: errored }))) {
        const { healErroredAiFunctions } = await import('@/lib/services/ai-functions/executor')
        const healed = await healErroredAiFunctions(projectId)
        if (healed.restored > 0 || healed.regenerated > 0) {
          result.autoFixed += healed.restored + healed.regenerated
          console.log(
            `[WorkspaceObserver] healed AI functions for ${projectId}: ` +
            `${healed.restored} restored, ${healed.regenerated} regenerated, ${healed.failed} unfixable`
          )
        }
      }
    }
  } catch { /* best-effort — a failed heal must never fail the scan */ }

  // Tell the owner about criticals that are still theirs to deal with. Only
  // those first seen CRITICAL_ALERT_CONFIRM_MS ago are sent, and by then the
  // repair loop, which runs every minute, has repaired any it is allowed to.
  if (outstandingCritical.length > 0) {
    await notifyCritical(projectId, outstandingCritical)
  }

  // Phase 12 — generate fix plans from all collected findings when planner is on
  if (FLAGS.ENABLE_AUTO_FIX_PLANNER && allFindings.length > 0) {
    result.fixPlans = generateFixPlansFromRawFindings(allFindings)
  }

  // Phase 13 — run structural verification after fixes; update findings based on results
  if (FLAGS.ENABLE_VERIFICATION_EXECUTION && FLAGS.ENABLE_SAFE_VERIFICATION_MODE) {
    try {
      const verificationResult = await runBuiltInVerification(projectId)
      result.verificationResult = verificationResult

      // Persist newly failed verifications as open HealthFinding records
      for (const failed of verificationResult.failed) {
        await writeFinding(
          projectId,
          {
            type: 'verification_failed',
            severity: failed.severity === 'critical' ? 'critical'
              : failed.severity === 'high' ? 'warning'
              : 'warning',
            details: {
              scenarioId: failed.scenarioId,
              scenarioName: failed.name,
              category: failed.category,
              reason: failed.reason,
              failedChecks: failed.checks.filter(c => !c.passed).map(c => c.message),
              source: 'verification_executor',
            },
            autoFixable: false,
          },
          'open',
          false,
          undefined,
        )
      }

      // Withdraw verification_failed findings whose scenario now passes. A
      // verification finding is a claim about CURRENT structure — once the
      // check passes (the build fixed it, a detector false-positive was
      // corrected, or the user acted), keeping the row open shows the user a
      // problem that no longer exists. Without this, verification findings
      // were a one-way ratchet: written on failure, never closed on success.
      // Withdrawn, not marked fixed: a scenario passing is not Backenly
      // repairing anything (lib/autonomy/resolution.ts).
      if (verificationResult.passed.length > 0) {
        try {
          const passedScenarioIds = new Set(
            verificationResult.passed.map((s) => s.scenarioId),
          )
          const openVerifications = await prisma.healthFinding.findMany({
            where: {
              projectId,
              type: 'verification_failed',
              status: { in: ['open', 'pending_approval'] },
            },
            select: { id: true, details: true },
          })
          await withdrawFindings(
            openVerifications.filter((f) => {
              const sid = (f.details as { scenarioId?: unknown } | null)?.scenarioId
              return typeof sid === 'string' && passedScenarioIds.has(sid)
            }),
            'verification_reaper',
          )
        } catch { /* best-effort — a failed cleanup must never fail the scan */ }
      }

      // Withdraw the auth and RLS findings a check now disproves. Includes
      // pending_approval rows: a finding whose evidence no longer exists must
      // leave the approval queue, not wait forever for a human to approve a fix
      // for a problem that is already gone.
      //
      // Each is closed by the check of exactly its claim. This used to close
      // them by CATEGORY: any passing auth scenario (the JWT secret was set)
      // closed "users table missing" in the same pass that found the table
      // missing, and the one RLS scenario, which only looks at tables with a
      // user_id column, closed missing_rls on every table, as "Backenly fixed
      // it". The deploy gate, which looks at every table, still failed, so the
      // Autonomy page said resolved while Deploy said one check was failing.
      try {
        const passedScenarioIds = new Set(verificationResult.passed.map((s) => s.scenarioId))
        const disproved: string[] = []
        if (passedScenarioIds.has('builtin_auth_users_table')) disproved.push('auth_users_table_missing')
        if (passedScenarioIds.has('builtin_auth_jwt_config')) disproved.push('auth_jwt_missing')
        if (disproved.length > 0) {
          await withdrawFindings(
            await prisma.healthFinding.findMany({
              where: { projectId, type: { in: disproved }, status: { in: ['open', 'pending_approval'] } },
              select: { id: true, details: true },
            }),
            'verification_reaper',
          )
        }
        // missing_rls, table by table: protected when the catalog shows RLS on
        // with at least one permissive policy, which is what the detector and
        // the deploy gate ask of it.
        const openRls = await prisma.healthFinding.findMany({
          where: { projectId, type: 'missing_rls', status: { in: ['open', 'pending_approval'] } },
          select: { id: true, details: true },
        })
        if (openRls.length > 0) {
          const rows = await queryWorkspaceSchema(
            projectId,
            `SELECT c.relname FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND c.relrowsecurity
                AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polpermissive)`,
            `workspace_${projectId}`,
          )
          const protectedTables = new Set(
            (((rows as any)?.rows ?? rows ?? []) as Array<{ relname: string }>).map((r) => r.relname),
          )
          await withdrawFindings(
            openRls.filter((f) => {
              const table = (f.details as { tableName?: unknown } | null)?.tableName
              return typeof table === 'string' && protectedTables.has(table)
            }),
            'verification_reaper',
          )
        }
      } catch { /* best-effort — a failed cleanup must never fail the scan */ }
    } catch (err: any) {
      result.errors.push(`[verification] ${err?.message ?? String(err)}`)
    }
  }

  // Withdraw stale advisory findings (arch proposals, performance heuristics,
  // desired-state invariants, migration-agent drift) whose evidence no longer
  // supports them. This is the ONLY reap that runs on the user-facing Re-scan
  // (PATCH /health) — the other writers reap on their own cron cadences (6h /
  // plan cadence, 24h on Free, once daily), which left condition-cleared
  // findings visible for up to a day after a manual re-scan.
  // Deterministic SQL only, no LLM — cheap and safe on every scan.
  try {
    const { reapStaleFindings } = await import('@/lib/core/finding-reaper')
    const reaped = await reapStaleFindings(projectId)
    const total = reaped.arch + reaped.retired + reaped.invariants + reaped.drift
    if (total > 0) {
      console.log(
        `[WorkspaceObserver] reaped stale findings for ${projectId}: ` +
        `arch=${reaped.arch} retired=${reaped.retired} ` +
        `invariants=${reaped.invariants} drift=${reaped.drift}`,
      )
    }
  } catch { /* best-effort — a failed reap must never fail the scan */ }

  // Withdraw stale findings from THIS scan's own 14 detectors (orphan_table,
  // api_drift, broken_webhook, auth_spike, deploy_failure, integration health,
  // contract violations) — reuses allFindings, the fresh results this exact
  // tick already computed, so it costs nothing extra. Before this, only
  // 'workflow_broken' (handled above) had any way to self-resolve; every one
  // of these other types could sit open/pending forever once its underlying
  // condition cleared (webhook fixed outside the platform, flagged table
  // dropped, integration reconnected) with no user action able to close it.
  try {
    const { reapObserverFindings } = await import('@/lib/core/finding-reaper')
    const { gapIdentity } = await import('@/lib/autonomy/desired-state')
    const detectedIdentities = new Set(
      allFindings.map((f) => gapIdentity(f.type, f.details as Record<string, unknown>)),
    )
    await reapObserverFindings(projectId, detectedIdentities, result.errors.length === 0)
  } catch { /* best-effort — a failed reap must never fail the scan */ }

  // Stamp scan completion whether or not anything was found. This is the ONLY
  // honest "last checked" signal — findings only get written when something is
  // detected, so a healthy project's newest HealthFinding.detectedAt drifts
  // days into the past while scans keep passing. Best-effort: a failed stamp
  // must not fail the scan itself.
  await prisma.project
    .update({ where: { id: projectId }, data: { lastObservedAt: new Date() } })
    .catch((err: any) => {
      result.errors.push(`[lastObservedAt] ${err?.message ?? String(err)}`)
    })

  console.log(
    `[WorkspaceObserver] project=${projectId} | found=${result.findingsDetected} | ` +
    `autoFixed=${result.autoFixed} | pending=${result.pendingApproval} | critical=${result.critical}` +
    (result.fixPlans ? ` | fixPlans=${result.fixPlans.length}` : '') +
    (result.verificationResult
      ? ` | verification: ${result.verificationResult.passed.length}✓ ${result.verificationResult.failed.length}✗ ${result.verificationResult.skipped.length}–`
      : '')
  )

  return result
}

// ─── Finding Writer ───────────────────────────────────────────────────────────

/**
 * Some finding types carry several INDEPENDENT instances at once, and keying a
 * finding on `type` alone silently collapses them into one row (see
 * writeFinding): this names, per type, the details that tell its instances
 * apart. Every other type is identified as the repair loop identifies its gaps
 * (gapIdentity, lib/autonomy/desired-state.ts).
 */
const FINDING_DISCRIMINATOR: Record<string, string | string[]> = {
  verification_failed: 'scenarioId',
  contract_surface_broken: 'surface',
  // One row per SUBSYSTEM, keyed on the membership snapshot rather than the
  // fingerprint. Two things follow from that choice, and both are wanted:
  // a backend with two failing areas keeps two independent rows, and a
  // component whose membership changes gets a NEW row while the old one is
  // reaped — which is exactly the continuity reset the fingerprint cannot
  // provide, since a table joining the component can move it.
  subsystem_repeat_failure: 'membershipHash',
  // One row per drifted column (`table.column`): two missing columns are two
  // repairs, and each one's proposal is bound to its own finding.
  intent_drift: 'location',
  // One row per function: two failing functions are two fixes.
  function_failing: 'functionId',
  function_integration_missing: 'functionId',
  // The gaps the repair loop repairs: one row per gap, keyed as the loop keys
  // its own (gapIdentity, lib/autonomy/desired-state.ts), so the row the
  // observer records is the one the loop acts on. Keyed by type alone, one
  // gap's details were written over another gap's row.
  missing_fk_index: ['tableName', 'columnName'],
  missing_rls: 'tableName',
  // One row per rule: two rules refusing writes are two decisions.
  unrequested_unique_refusing_writes: ['tableName', 'columnName'],
  // One row per rule: keeping one and removing another are two decisions.
  guessed_constraint: ['tableName', 'constraintName'],
  rls_denies_everything: 'tableName',
  // One row per table: a policy open to everyone on two tables is two
  // decisions, and so is a table of sensitive columns anyone can read.
  rls_expression_invalid: 'tableName',
  sensitive_columns_exposed: 'tableName',
}

/**
 * The most recent finding with this one's identity in one of `statuses`, as
 * writeFinding matches the live row: by the type's discriminator, or by
 * gapIdentity. Newest first.
 */
async function sameFindings(
  projectId: string,
  finding: RawFinding,
  statuses: string[],
): Promise<Array<{ id: string; status: string; severity: string; details: unknown }>> {
  const details = (finding.details ?? {}) as Record<string, unknown>
  const discriminator = ([] as string[])
    .concat(FINDING_DISCRIMINATOR[finding.type] ?? [])
    .map((key) => ({ key, value: details[key] as string | undefined }))
  const keyed = discriminator.length > 0 && discriminator.every((d) => d.value !== undefined)
  const select = { id: true, status: true, severity: true, details: true } as const
  const where = { projectId, type: finding.type, status: { in: statuses } }
  if (keyed || FINDING_DISCRIMINATOR[finding.type]) {
    return prisma.healthFinding.findMany({
      where: {
        ...where,
        ...(keyed ? { AND: discriminator.map((d) => ({ details: { path: [d.key], equals: d.value as string } })) } : {}),
      },
      select,
      orderBy: { detectedAt: 'desc' },
      take: 20,
    })
  }
  const { gapIdentity } = await import('@/lib/autonomy/desired-state')
  const gap = gapIdentity(finding.type, details)
  const rows = await prisma.healthFinding.findMany({ where, select, orderBy: { detectedAt: 'desc' }, take: 100 })
  return rows.filter((r) => gapIdentity(finding.type, (r.details ?? {}) as Record<string, unknown>) === gap)
}

/**
 * Whether a person's dismissal holds this finding back: they dismissed the
 * same finding, it has no live row, and it is no worse than when they did.
 * Something worse is filed again, carrying when it was dismissed.
 */
async function heldDismissed(projectId: string, finding: RawFinding): Promise<boolean> {
  const rows = await sameFindings(projectId, finding, ['open', 'pending_approval', 'dismissed'])
  if (rows.some((r) => r.status !== 'dismissed')) return false
  const dismissed = rows.find((r) => isPersonDismissal(r.details))
  if (!dismissed) return false
  if (!worseThanDismissed(finding.severity, dismissed.severity)) return true
  finding.details = {
    ...finding.details,
    previouslyDismissedAt: (dismissed.details as Record<string, unknown>).dismissedAt,
  }
  return false
}

async function writeFinding(
  projectId: string,
  finding: RawFinding,
  status: FindingStatus,
  autoFixed: boolean,
  fixAppliedAt?: Date
): Promise<{ firstDetectedAt: Date; held?: boolean }> {
  finding.details = await findingDetailsKeptHere(projectId, finding.type, finding.details as Record<string, unknown>)

  // A finding a person dismissed is not filed again unless it got worse; the
  // observer's own loop holds it back before counting it, and this holds it
  // back for every other writer (the contract sweep, verification). A repair
  // that ran is still recorded.
  if (status !== 'auto_fixed' && (await heldDismissed(projectId, finding).catch(() => false))) {
    return { firstDetectedAt: new Date(), held: true }
  }

  // Upsert: if an open finding of the same type already exists, update it.
  //
  // Some types carry several INDEPENDENT instances at once, and keying the
  // upsert on `type` alone silently collapses them into one row — the last
  // writer wins and every earlier instance disappears:
  //   verification_failed    → one row per scenario
  //   contract_surface_broken→ one row per surface (auth/db/storage/…)
  // contract-verifier already auto-resolves per-surface (details.surface), so
  // without the matching discriminator here a healthz failure and a storage
  // failure would fight over a single row and recovery would clear the wrong
  // one. Add a type to FINDING_DISCRIMINATOR whenever a detector can emit
  // concurrent, separately-resolvable instances.

  const discriminator = ([] as string[])
    .concat(FINDING_DISCRIMINATOR[finding.type] ?? [])
    .map((key) => ({ key, value: (finding.details as Record<string, unknown>)[key] as string | undefined }))
  const keyed = discriminator.length > 0 && discriminator.every((d) => d.value !== undefined)

  const live = { projectId, type: finding.type, status: { in: ['open', 'pending_approval'] } }
  const select = { id: true, status: true, details: true } as const
  // Every other type: the row for this gap, as the repair loop and the reaper
  // identify it (gapIdentity, lib/autonomy/desired-state.ts). Keyed by type
  // alone, each `missing_fk` gap (and each orphan table, each broken webhook…)
  // was written over the one open row of its type: on a row waiting for a
  // person the new details were merged over the old, so a card titled "orders
  // has a relation with no foreign key constraint" kept the explanation written
  // about reviews.user_id (production QA, 2026-11-16). Imported lazily:
  // desired-state imports this module.
  const existing = keyed || FINDING_DISCRIMINATOR[finding.type]
    ? await prisma.healthFinding.findFirst({
        where: {
          ...live,
          ...(keyed ? { AND: discriminator.map((d) => ({ details: { path: [d.key], equals: d.value as string } })) } : {}),
        },
        select,
      })
    : await (async () => {
        const { gapIdentity } = await import('@/lib/autonomy/desired-state')
        const gap = gapIdentity(finding.type, finding.details as Record<string, unknown>)
        const rows = await prisma.healthFinding.findMany({ where: live, select, orderBy: { detectedAt: 'desc' } })
        return rows.find((r) => gapIdentity(finding.type, (r.details ?? {}) as Record<string, unknown>) === gap) ?? null
      })()

  // `detectedAt` moves on every write, so it cannot say how long a problem
  // has persisted. `firstDetectedAt` is carried across updates for that: it is
  // what lets an alert wait until a finding has been seen on more than one
  // pass instead of paging on a single observation.
  const now = new Date()
  const carried = (existing?.details as Record<string, unknown> | null)?.firstDetectedAt
  const firstDetectedAt =
    typeof carried === 'string' && Number.isFinite(Date.parse(carried)) ? new Date(carried) : now
  finding.details = { ...finding.details, firstDetectedAt: firstDetectedAt.toISOString() }

  if (existing) {
    // A row waiting for a person stays theirs, with what the repair loop wrote
    // on it. The loop moved it there (its repair failed, or did not hold), and
    // the observer seeing the gap again, or escalating it itself, is no reason
    // to hand it back or wipe that record: reopened, it was retried at once,
    // and with its details replaced the loop's retry backoff started over.
    const waiting = existing.status === 'pending_approval'
    await prisma.healthFinding.update({
      where: { id: existing.id },
      data: {
        severity: finding.severity,
        details: (waiting ? { ...((existing.details ?? {}) as Record<string, unknown>), ...finding.details } : finding.details) as any,
        status: waiting && status === 'open' ? 'pending_approval' : status,
        autoFixed,
        fixAppliedAt: fixAppliedAt ?? null,
        detectedAt: new Date(),
      },
    })
  }
  const findingId = existing
    ? existing.id
    : (await prisma.healthFinding.create({
        data: {
          projectId,
          type: finding.type,
          severity: finding.severity,
          details: finding.details as any,
          status,
          autoFixed,
          fixAppliedAt: fixAppliedAt ?? null,
        },
        select: { id: true },
      })).id

  // Pillar 5.3: Write fix history — ONLY for findings that were actually
  // auto-fixed. A pending_approval finding is merely queued: writing history
  // here fabricated "User resolved: …" activity rows for actions the user
  // never took, and poisoned checkEscalation (the queued finding matched as a
  // "previous fix", so it escalated itself on the next scan). The approve
  // route writes the real user-resolution history when the user acts.
  if (status === 'auto_fixed') {
    const text = buildResolutionText(
      finding.type as FindingType,
      finding.details as Record<string, unknown>,
      true,
    )
    // History is kept for every repair that ran (recurrence escalation reads
    // it), but only a re-checked repair may call itself fixed.
    const verified = (finding.details as Record<string, unknown>).verification === 'confirmed'
    const resolution = verified ? text : text.replace(/^Auto-fixed:/, 'Applied, not verified:')
    await writeFixHistory(projectId, {
      findingType: finding.type as FindingType,
      findingSeverity: finding.severity as FindingSeverity,
      status,
      details: finding.details as Record<string, unknown>,
      resolution,
      automatic: true,
      findingId,
    })
  }

  return { firstDetectedAt }
}

// ─── Notification ─────────────────────────────────────────────────────────────

/**
 * How long a critical must have existed before it may be emailed. A finding
 * seen on one pass only is an observation, not yet a problem worth a page:
 * it has to still be there on a later pass.
 */
export const CRITICAL_ALERT_CONFIRM_MS = 10 * 60 * 1000

/** At most one health email per project in this window. */
export const CRITICAL_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * The project's alert slots, one per channel (lib/notifications/slots.ts).
 *
 * The old guard looked for a recent in-app notification and then inserted
 * one. That was a race (two scans in flight both passed the check), it
 * depended on the in-app row existing (an owner with in-app alerts off got an
 * email on every scan), and any unrelated `system` notice for the project
 * silenced a real outage. Each slot is a compare-and-set on one row, which
 * exactly one concurrent writer wins.
 *
 * One slot per channel, because a claim is given back when its channel fails:
 * the email slot used to be claimed before sending and kept whatever happened,
 * so one mail failure silenced a project's critical alerts for a day. The
 * email slot keeps the key the single slot had; the in-app one starts from it.
 */
const CRITICAL_EMAIL_SLOT = 'last_critical_email'
const CRITICAL_NOTICE_SLOT = 'last_critical_notice'

/**
 * Email the owner about criticals that are still theirs to deal with.
 *
 * Every rule here exists because a customer was paged for something that was
 * not theirs, or not real:
 *   - only findings still unresolved after this pass (the caller passes those)
 *   - only findings first seen at least CRITICAL_ALERT_CONFIRM_MS ago
 *   - at most one email per project per CRITICAL_ALERT_WINDOW_MS, claimed
 *     atomically
 *   - sent as `health_alert`, so it has its own preference and is never
 *     silenced by, or confused with, account notices
 *
 * Platform faults never reach here: the contract sweep reports them to the
 * operator and files nothing (lib/autonomy/platform-faults.ts).
 */
export async function notifyCritical(
  projectId: string,
  outstanding: Array<{ finding: RawFinding; firstDetectedAt: Date }>,
): Promise<void> {
  try {
    const now = new Date()
    const confirmed = outstanding.filter(
      o => now.getTime() - o.firstDetectedAt.getTime() >= CRITICAL_ALERT_CONFIRM_MS,
    )
    if (confirmed.length === 0) return

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { userId: true, name: true },
    })
    if (!project?.userId) return

    const { claimProjectSlot, releaseProjectSlot, slotLastClaimed } = await import('@/lib/notifications/slots')
    // Read before the email slot is claimed: an in-app slot created now starts
    // from the last alert, which the single slot recorded for both channels.
    const lastAlert = (await slotLastClaimed(projectId, CRITICAL_EMAIL_SLOT)) ?? new Date(0)
    const email = await claimProjectSlot(projectId, CRITICAL_EMAIL_SLOT, CRITICAL_ALERT_WINDOW_MS, now)
    const inApp = await claimProjectSlot(projectId, CRITICAL_NOTICE_SLOT, CRITICAL_ALERT_WINDOW_MS, now, lastAlert)
    if (!email && !inApp) return

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://backenly.com'
    const count = confirmed.length
    const summaries = confirmed.map(o => summariseFinding(o.finding.type, o.finding.details))
    // The email lists them as the review queue does, and says since when the
    // oldest has waited when this is a reminder (lib/autonomy/critical-alert.ts).
    const issues = criticalAlertIssues(confirmed.map(o => o.finding))
    const firstDetectedAt = new Date(Math.min(...confirmed.map(o => o.firstDetectedAt.getTime())))

    const outcome = await createPlatformNotification({
      userId: project.userId,
      channels: { inApp, email },
      type: 'health_alert',
      title: `${count} critical issue${count > 1 ? 's' : ''} in "${project.name}"`,
      body:
        count > 1
          ? 'Backenly found problems it could not resolve on its own. They are waiting for you on the Autonomy page.'
          : 'Backenly found a problem it could not resolve on its own. It is waiting for you on the Autonomy page.',
      metadata: {
        projectId,
        projectName: project.name,
        count,
        types: confirmed.map(o => o.finding.type),
        summaries,
        issues,
        firstDetectedAt: firstDetectedAt.toISOString(),
        actionUrl: `${appUrl}/app/projects/${projectId}/autonomy`,
      },
    })

    // A channel that failed gives its claim back, so the next pass tries it
    // again; the other channel keeps its claim and is not repeated.
    if (email && outcome?.email === 'failed') {
      await releaseProjectSlot(projectId, CRITICAL_EMAIL_SLOT, now)
      console.warn(`[WorkspaceObserver] project=${projectId}: the critical-issue email was not sent; the next pass tries again`)
    }
    if (inApp && outcome?.inApp === 'failed') {
      await releaseProjectSlot(projectId, CRITICAL_NOTICE_SLOT, now)
      console.warn(`[WorkspaceObserver] project=${projectId}: the critical-issue notice was not saved; the next pass tries again`)
    }
  } catch (err: any) {
    // Non-fatal — notification failure must never break the observer loop
    console.warn(`[WorkspaceObserver] project=${projectId}: critical alert not sent:`, err?.message ?? String(err))
  }
}

// ─── Detectors ───────────────────────────────────────────────────────────────

/**
 * Detect tables that have a user_id column but no RLS enabled.
 * Auto-fixable: the repair loop applies the derived policy, governed.
 */
// Exported so the declarative desired-state spec (lib/autonomy/desired-state.ts)
// can reuse the canonical RLS probe read-only. Calling this never mutates, and
// its findings carry no fix of their own: the repair loop repairs them.
/**
 * The tables whose latest Backenly RLS template is all-access: their owner (or
 * an agent acting for them) chose to leave every row open. Template rows are
 * upserted per table and template, so the latest by updatedAt is the choice in
 * force.
 */
export async function tablesOwnerOpened(projectId: string, tables: string[]): Promise<Set<string>> {
  const rows = await prisma.permissionPolicy.findMany({
    where: { projectId, tableName: { in: tables }, enabled: true, policyName: { startsWith: 'backenly_' } },
    select: { tableName: true, policyName: true, updatedAt: true },
  })
  const latest = new Map<string, { policyName: string; updatedAt: Date }>()
  for (const row of rows) {
    const current = latest.get(row.tableName)
    if (!current || row.updatedAt > current.updatedAt) latest.set(row.tableName, row)
  }
  return new Set([...latest].filter(([, row]) => row.policyName === 'backenly_all_access').map(([table]) => table))
}

export async function detectMissingRls(projectId: string): Promise<RawFinding[]> {
  const schemaName = `workspace_${projectId}`

  // Any CLIENT-REACHABLE table without RLS — not just ones with an ownership
  // column.
  //
  // This used to require user_id/userId/owner_id, on the reasoning that a table
  // without one is not "user data". That reasoning died with the ApiDefinition
  // gate (2eedc085). Exposure is now decided by grants alone, so a `products`
  // table with no ownership column and RLS off is readable in full by anyone
  // holding an API key — and the old query would not have said a word about it.
  //
  // Mirrors backenly_pgrst_cutover_blockers check #2, which refuses a cutover
  // for the same condition. Same rule, two moments: that one at migration time,
  // this one continuously.
  const rows = await queryWorkspaceSchema(
    projectId,
    `
    SELECT t.tablename,
           EXISTS (
             SELECT 1 FROM information_schema.columns c
             WHERE c.table_schema = $1 AND c.table_name = t.tablename
               AND c.column_name IN ('user_id', 'userId', 'owner_id', 'author_id', 'created_by')
           ) AS has_owner_column
    FROM pg_tables t
    JOIN pg_class pc
      ON pc.relname = t.tablename
      AND pc.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)
    WHERE t.schemaname = $1
      AND NOT pc.relrowsecurity
      AND t.tablename <> 'users'
      AND ${notReservedTableSql('t.tablename')}
      AND (
        -- Reachability. Guarded because the PostgREST roles may not exist in a
        -- dev or CI database, and has_table_privilege() ERRORS on an unknown
        -- role — which, now that this probe throws instead of swallowing, would
        -- take the whole autonomy loop down rather than one invariant.
        NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('anon', 'authenticated'))
        OR has_table_privilege('anon', pc.oid, 'SELECT')
        OR has_table_privilege('authenticated', pc.oid, 'SELECT')
      )
    ORDER BY t.tablename
    `,
    // One $1 placeholder → exactly one bind param. Passing schemaName twice
    // made Postgres reject the bind ("supplies 2 parameters, requires 1"),
    // a swallowing catch turned that into [], and this detector silently never
    // fired — the missing-RLS invariant probe was dead in every environment.
    schemaName
  ).catch(probeQueryFailed('detectMissingRls'))

  // No swallow. "I could not look" must never be reported as "I looked and
  // found nothing" — that is precisely how this probe stayed dead for months.

  const found: Array<{ tablename: string; has_owner_column: boolean }> =
    (rows?.rows ?? rows ?? []) as any

  // A table its owner opened on purpose is not missing anything. The all-access
  // template turns RLS off and records the choice (backenly_all_access); while
  // that is the table's latest Backenly template, the detector leaves the table
  // alone, as reconcileAutoRls already does, rather than re-locking it on every
  // pass. A later template (which turns RLS back on) outranks it.
  const opened = found.length ? await tablesOwnerOpened(projectId, found.map((h) => h.tablename)) : new Set<string>()
  const hits = found.filter((h) => !opened.has(h.tablename))

  if (!hits.length) return []

  // Ownership is decided by the schema, not by whether one hardcoded column
  // name happens to be present. `has_owner_column` above only asks "is there a
  // column called user_id / owner_id / …", which answers neither of the two
  // cases that matter:
  //
  //   order_items  — no such column, yet every row belongs to one customer
  //                  through orders. Was reported as an un-fixable critical and
  //                  escalated to a human with `column "user_id" does not exist`.
  //   products     — no such column, and world-readable is CORRECT. Was reported
  //                  as `critical | missing_rls`, which is how a queue teaches
  //                  its reader to ignore it.
  //
  // One catalog read, then a plan per table. See lib/services/rls-ownership.ts.
  const catalog = await loadOwnershipCatalog(projectId)

  return hits.map(({ tablename: tableName }) => {
    const plan = inferRlsPlanFromCatalog(catalog, tableName)
    return {
      type: 'missing_rls' as FindingType,
      severity: severityForPlan(plan) as FindingSeverity,
      details: {
        tableName,
        schemaName,
        reason: exposureReason(tableName, plan),
        // Carried so the approve modal, the agent journal and buildFixAction all
        // describe the SAME repair the repair loop will actually run.
        rlsTemplate: plan.template,
        rlsBasis: plan.basis,
        rlsRationale: plan.reason,
      },
      // Auto-fixable whenever a policy is DERIVABLE — which now includes every
      // indirectly-owned table and every reference table, not just the ones
      // carrying a literal user_id. Still never true for `undecidable`: enabling
      // RLS with no derivable policy makes the table read EMPTY, replacing a data
      // exposure with an outage. Those go to a human, who decides the rule.
      // No inline fix: the repair loop applies the policy as a governed change.
      autoFixable: plan.kind !== 'undecidable',
    }
  })
}

/**
 * Detect tables where RLS is ON and there are NO policies — default-deny.
 *
 * ── Why this is a separate probe from detectMissingRls ──────────────────────
 *
 * `detectMissingRls` asks `NOT pc.relrowsecurity`: RLS switched OFF, i.e. the
 * table is EXPOSED. This asks the opposite question — RLS on, policy count zero
 * — and the answer is an OUTAGE, not an exposure. PostgreSQL's rule is
 * default-deny, so a table in this state returns zero rows to every end-user
 * request and accepts no writes, while the API answers 200 and health stays
 * green. Nothing errors, so nothing was ever reported.
 *
 * That is not hypothetical: a live project carried a FORCE-RLS `connections`
 * table with zero policies across a failed approval and an entire release. Every
 * surface said the project was fine, the app's feature silently returned nothing,
 * and the loop that advertises RLS-gap detection never mentioned the most
 * detectable gap available to it.
 *
 * Severity is critical: unlike a missing index this is a hard functional break,
 * and unlike a missing policy it is not a security trade-off — there is no
 * reading under which "denies everyone" is the intended configuration of a table
 * a client is meant to reach.
 */
export async function detectRlsDeniesEverything(projectId: string): Promise<RawFinding[]> {
  const schemaName = `workspace_${projectId}`

  const rows = await queryWorkspaceSchema(
    projectId,
    `
    SELECT t.tablename,
           pc.relforcerowsecurity AS forced
    FROM pg_tables t
    JOIN pg_class pc
      ON pc.relname = t.tablename
      AND pc.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)
    WHERE t.schemaname = $1
      AND pc.relrowsecurity
      AND ${notReservedTableSql('t.tablename')}
      AND NOT EXISTS (
        SELECT 1 FROM pg_policies p
        WHERE p.schemaname = $1 AND p.tablename = t.tablename
      )
      -- Reachability, guarded exactly as detectMissingRls guards it: a table no
      -- client role can reach is not serving anyone, so denying them is moot.
      AND (
        NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('anon', 'authenticated'))
        OR has_table_privilege('anon', pc.oid, 'SELECT')
        OR has_table_privilege('authenticated', pc.oid, 'SELECT')
      )
    ORDER BY t.tablename
    `,
    schemaName,
  ).catch(probeQueryFailed('detectRlsDeniesEverything'))

  const hits: Array<{ tablename: string; forced: boolean }> = (rows?.rows ?? rows ?? []) as any
  if (!hits.length) return []

  const catalog = await loadOwnershipCatalog(projectId)

  return hits.map(({ tablename: tableName, forced }) => {
    const plan = inferRlsPlanFromCatalog(catalog, tableName)
    return {
      type: 'rls_denies_everything' as FindingType,
      severity: 'critical' as FindingSeverity,
      details: {
        tableName,
        schemaName,
        reason:
          `Row-level security is enabled${forced ? ' (FORCED)' : ''} on "${tableName}" and the table has ZERO ` +
          `policies. PostgreSQL denies by default, so every end-user read returns no rows and every write is ` +
          `rejected — the table is dead to your app, not protected. ` +
          (plan.kind === 'undecidable'
            ? `Backenly cannot derive the right policy here (${plan.reason}), so a human has to say what the ` +
              `rule is — or disable RLS on the table if it is meant to be open.`
            : `The schema implies "${plan.template}" (${plan.basis}): ${plan.reason}`),
        rlsTemplate: plan.template,
        rlsBasis: plan.basis,
        rlsRationale: plan.reason,
        forceRowSecurity: !!forced,
      },
      // Same rule as missing_rls: repair only when a policy is DERIVABLE.
      // Installing a wrong policy here would replace an outage with a different
      // outage, so undecidable ownership goes to the human who knows the intent.
      // No inline fix: the repair loop installs the policy as a governed change.
      autoFixable: plan.kind !== 'undecidable',
    }
  })
}

/**
 * Detect tables that exist in the database but have no ApiDefinition (orphaned).
 */
export async function detectOrphanTables(projectId: string): Promise<RawFinding[]> {
  const schemaName = `workspace_${projectId}`

  // Exported (2026-07-30) so the desired-state catalogue can re-run it after a
  // REGISTER_TABLE fix. orphan_table is applied automatically but had no probe
  // registered, so `recheckGap` could never confirm the adoption held — and
  // adoption is the single most likely fix on a platform that hands out a direct
  // connection string and invites psql.
  //
  // `probeQueryFailed` rather than `.catch(() => ({ rows: [] }))`: swallowing the
  // error turned "I could not look" into "I looked and found nothing", which is
  // exactly how detectMissingRls stayed silently dead for months.
  const liveRows = await queryWorkspaceSchema(
    projectId,
    `SELECT tablename FROM pg_tables WHERE schemaname = $1 AND ${notReservedTableSql('tablename')}`,
    schemaName
  ).catch(probeQueryFailed('detectOrphanTables'))

  const liveTables: string[] = (liveRows?.rows ?? liveRows ?? []).map((r: any) => r.tablename)
  if (!liveTables.length) return []

  const knownTables = await prisma.table.findMany({
    where: { projectId },
    select: { name: true },
  })
  const knownNames = new Set(knownTables.map((t) => t.name))

  // `users` is auth-managed: the platform itself creates it lazily on the
  // first signup (ensureAuthUsersTable), so it is never a table the user made
  // outside the platform — flagging it as an orphan is self-flagging.
  const orphans = liveTables.filter((t) => !knownNames.has(t) && t.toLowerCase() !== 'users')

  return orphans.map((tableName) => ({
    type: 'orphan_table' as FindingType,
    severity: 'info' as FindingSeverity,
    details: { tableName, reason: 'Table exists in DB but not registered in platform' },
    autoFixable: false, // Risky — cannot safely drop or auto-register without human intent
  }))
}

/**
 * RETIRED 2026-07-30 — this detector could never emit a finding, on any project,
 * at any point in its life.
 *
 * It loaded ApiDefinition rows and then read `def.columns ?? def.fields` to
 * decide whether the stored definition referenced columns the live schema no
 * longer has. Neither field exists on the model — ApiDefinition carries
 * operations, endpoints, validation and config, and never carried a column
 * list. So `defColumns` was always [], `staleColumns` was always [], and the
 * `if (staleColumns.length > 0)` branch was unreachable.
 *
 * Two independent reasons it reported nothing, which is why it survived: the
 * cast to `any` on line 1021 removed the type error that would have caught the
 * wrong field names, and the PostgREST cutover later emptied the table it read
 * anyway. Either alone is enough to silence it. Together they made a detector
 * that looked maintained and had never once fired.
 *
 * `api_drift` is retired vocabulary regardless: under PostgREST the API is the
 * schema, so an API cannot reference a column the schema does not have. There
 * is nothing here to reinstate.
 */
async function detectApiDrift(_projectId: string): Promise<RawFinding[]> {
  return []
}

/**
 * Detect AppTrigger webhooks that have recent dead-letter delivery failures.
 */
async function detectBrokenWebhooks(projectId: string): Promise<RawFinding[]> {
  const deadTriggers = await prisma.triggerDeliveryLog.groupBy({
    by: ['triggerId'],
    where: {
      projectId,
      status: 'DEAD',
      createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    },
    _count: { id: true },
  }).catch(() => [])

  return deadTriggers.map((t) => ({
    type: 'broken_webhook' as FindingType,
    severity: 'critical' as FindingSeverity,
    details: {
      triggerId: t.triggerId,
      failureCount: t._count.id,
      reason: 'Webhook trigger has dead-letter failures in the last 24 hours',
    },
    autoFixable: false, // Webhook URL fix requires human action
  }))
}

/** Password sign-in, under both of its paths (the second is an alias AI builders generate). */
const SIGN_IN_PATHS = ['/auth/signin', '/auth/login']
/** Refused for a wrong email or password (401), or by the sign-in limits after too many failures (429). */
const FAILED_SIGN_IN = [401, 429]
const SIGN_IN_WINDOW_MINUTES = 10
/** Fewest failed sign-ins in the window worth a finding. */
const SIGN_IN_FAILURE_FLOOR = 20
/** The window a run must keep up over, at the same rate, to be critical. */
const SUSTAINED_MINUTES = 60

/**
 * Detect a wave of failed sign-ins: most password sign-ins failing, more of
 * them than a person mistyping.
 *
 * Counts only what a guessing or credential-stuffing run produces: password
 * sign-ins refused for a wrong email or password, or by the sign-in limits
 * once the failures from an address or against an account ran out
 * (lib/security/end-user-signin-limit.ts). It counted every 4xx on any /auth/
 * path, so an agent's ordinary negative tests (wrong passwords, a duplicate
 * sign-up, a weak password, signed-out checkouts reading /auth/me) raised
 * "Critical · possible brute-force" after six of them (production QA,
 * 2026-11-16). Those are an app working as designed.
 *
 * A floor and a share. At least SIGN_IN_FAILURE_FLOOR failed sign-ins in ten
 * minutes, and no more successful ones: a stuffing run is almost all
 * failures, and a busy app's typos are a small share of its sign-ins.
 * Counting per address and per account (Auth0's brute-force protection: ten
 * failures against one account from one address) is what the sign-in limits
 * already do at the door; the request log keeps no client address, so this is
 * the project-wide view of the same thing.
 *
 * A warning, and critical only when the run has kept up for an hour at the
 * same rate. There is nothing in the backend to repair, so it is notify-only
 * (lib/core/fix-classifier.ts).
 */
export async function detectAuthSpike(projectId: string): Promise<RawFinding[]> {
  const count = (minutes: number, statusCode: number[] | { gte: number; lte: number }) =>
    prisma.apiRequestLog.count({
      where: {
        projectId,
        path: { in: SIGN_IN_PATHS },
        statusCode: Array.isArray(statusCode) ? { in: statusCode } : statusCode,
        timestamp: { gte: new Date(Date.now() - minutes * 60_000) },
        // Production only: refused branch keys and preview auth tests are not an attack.
        branchId: null,
      },
    }).catch(() => 0)

  const [failed, succeeded] = await Promise.all([
    count(SIGN_IN_WINDOW_MINUTES, FAILED_SIGN_IN),
    count(SIGN_IN_WINDOW_MINUTES, { gte: 200, lte: 299 }),
  ])
  if (failed < SIGN_IN_FAILURE_FLOOR || failed <= succeeded) return []

  const [failedHour, succeededHour] = await Promise.all([
    count(SUSTAINED_MINUTES, FAILED_SIGN_IN),
    count(SUSTAINED_MINUTES, { gte: 200, lte: 299 }),
  ])
  const sustained =
    failedHour >= SIGN_IN_FAILURE_FLOOR * (SUSTAINED_MINUTES / SIGN_IN_WINDOW_MINUTES) && failedHour > succeededHour

  return [{
    type: 'auth_spike',
    severity: sustained ? 'critical' : 'warning',
    details: {
      failedSignIns: failed,
      successfulSignIns: succeeded,
      // Read by the finding's summary and the fix history.
      errorCount: failed,
      windowMinutes: SIGN_IN_WINDOW_MINUTES,
      ...(sustained ? { failedSignInsLastHour: failedHour } : {}),
      reason:
        `${failed} of ${failed + succeeded} password sign-ins failed in the last ${SIGN_IN_WINDOW_MINUTES} minutes` +
        (sustained ? `, and ${failedHour} in the last hour` : ''),
    },
    autoFixable: false,
  }]
}

/**
 * Detect recent deployment failures that have not been resolved.
 */
async function detectDeployFailure(projectId: string): Promise<RawFinding[]> {
  const recentFailure = await prisma.deployment.findFirst({
    where: {
      projectId,
      status: 'failed',
      createdAt: { gte: new Date(Date.now() - 6 * 60 * 60 * 1000) },
    },
    select: { id: true, errorMessage: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  }).catch(() => null)

  if (!recentFailure) return []

  return [{
    type: 'deploy_failure',
    severity: 'critical',
    details: {
      deploymentId: recentFailure.id,
      error: recentFailure.errorMessage ?? 'Unknown error',
      failedAt: recentFailure.createdAt,
      reason: 'A deployment failed in the last 6 hours and has not been resolved',
    },
    autoFixable: false,
  }]
}

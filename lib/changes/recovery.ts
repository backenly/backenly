/**
 * RECOVERY
 * ========
 *
 * Restoring the state before a governed change: automatically, when the change
 * failed and the restore is provably lossless; by a person's decision
 * otherwise. docs/CHANGE_RECOVERY.md has the whole picture; the pieces are:
 *
 *   plan      lib/changes/plan.ts      what to run, in what order (pure)
 *   impact    lib/changes/impact.ts    what it would do to data written since
 *   proof     the plan, run in a transaction that is then rolled back
 *   execute   the plan again, for real: tables locked first, impact measured
 *             again under the lock and held to what was approved, values
 *             checked before commit, then the result checked against the
 *             checkpoint, independently of the plan
 *
 * A restore is itself a governed change (kind = 'recovery'), with its own
 * checkpoint and vault, so the state it replaces is protected the same way and
 * a restore can be reapplied. The console never calls that a rollback of a
 * rollback; it says "Reapply this change".
 *
 * ── Only one recovery at a time, and only once ──────────────────────────────
 *
 * The right to recover a change is claimed by compare-and-set on its status
 * (lib/changes/lifecycle.ts), with a lease. A duplicate request, a retried
 * job, a second tab: each loses the claim and reports what the winner did. A
 * process that dies mid-recovery leaves the lease to expire, and
 * `reconcileChanges` then reads the catalog to record what actually happened.
 * It never re-runs a recovery on its own.
 *
 * ── Who may ─────────────────────────────────────────────────────────────────
 *
 *   automatic  Backenly, right after a change failed, only when lossless
 *   manual     a person with admin rights, from the console; a restore that is
 *              not lossless needs them to approve exactly what it would do
 *   approved   a person approving a request (an agent's, or Backenly's own
 *              escalation) in the existing approvals flow
 *
 * The routes and the approval flow decide who the person is. An agent's key can
 * request a restore and never run one.
 */

import type { PoolClient } from 'pg'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import type { RemovedEndpoint } from '@/lib/services/domain-endpoints'
import { readCatalog, type CatalogSnapshot } from './catalog'
import { describeChange } from './describe'
import {
  acknowledgementOf,
  fingerprintOf,
  impactCovered,
  measureImpact,
  type AcknowledgedImpact,
  type Impact,
  type ResultData,
} from './impact'
import { checkpointIntact, tableChecksum } from './integrity'
import {
  AbandonChange,
  currentChange,
  withChangeAttribution,
  withGovernedChange,
  type StoredSnapshot,
} from './ledger'
import { refreshSchemaViews, tablesTouched } from './freshness'
import { claimRecovery, recordEvent, recordTiming, releaseRecovery, RECOVERY_LEASE_MS, transition } from './lifecycle'
import { ChangeInProgressError, readCatalogOn, withChangeLock } from './lock'
import { describeReaders, vaultReaders, type VaultReader } from './dependents'
import {
  afterCommitResources,
  applyResources,
  assessResources,
  compensateResources,
  opKeys,
  opsOf,
  verifyResources,
  adapterFor,
  type ResourceAssessment,
  type ResourceOp,
  type ResourceSnapshot,
} from './resources'
import { createVaultStatements, qualified, vaultSchemaName } from './names'
import { planRestore, verifyAgainstCheckpoint, type PlanConflict, type PlannedStep, type RestorePlan } from './plan'
import { rollbackWindowDays, windowEndsAt } from './policy'
import { IN_EFFECT, RECOVERY_OWED, restoreRequestChangeId, type ChangePreservation, type ChangeStatus, type ChangeStep, type PreservedEntry, type TableChange } from './types'
import { catalogStructure, definitionsFromRegion, keptText, quotesKeptHere } from './residency'
import type { ChangeVerification, VerificationCheck } from './verify'
import { changeLabel } from './words'
import { rlsSessionParams, rlsSessionSql, type RlsIdentity } from '@/lib/services/rls-session'

/** Who a restore runs as inside the workspace: Backenly, which every policy's service-role clause admits. */
const PLATFORM_CONTEXT: RlsIdentity = { userId: '', isServiceRole: true, userRole: 'service' }

// ── Loading ──────────────────────────────────────────────────────────────────

interface LoadedChange {
  id: string
  projectId: string
  seq: number
  kind: string
  title: string
  summary: string
  status: string
  source: string
  apiKeyId: string | null
  actorUserId: string | null
  /** Several changes made for one request (ledger attribution). */
  groupId: string | null
  createdAt: Date
  recoversId: string | null
  recoveredById: string | null
  recoveryClaim: string | null
  recoveryLeaseUntil: Date | null
  footprint: TableChange[]
  checkpoint: StoredSnapshot
  resultState: CatalogSnapshot & { data?: ResultData }
  preserved: ChangePreservation | null
  intact: boolean
  /**
   * For a change kept outside the home region: the key its record's digests
   * were made with, once its definitions were read from the region and
   * matched them (lib/changes/residency.ts). Null otherwise.
   */
  catalogKey: string | null
  /** Its definitions are kept in its region, which holds none that match its record. */
  definitionsMissing: boolean
  /** Its record was sealed when it closed (a change interrupted before then never was). */
  sealed: boolean
  /** What it did to the rest of the backend, item by item (lib/changes/resources). */
  resourceOps: ResourceOp[]
  /** Why it stopped, for one that stopped part-way. */
  error: string | null
  /** What was asked for and what took effect, in order: a failed step names its statement and why. */
  steps: ChangeStep[] | null
  /** Its protected verification, for one that was verified. */
  verification: ChangeVerification | null
}

async function load(projectId: string, changeId: string): Promise<LoadedChange | null> {
  const row = await prisma.backendChange.findFirst({ where: { id: changeId, projectId } })
  if (!row) return null
  const stored = ((row.checkpoint as any)?.database ?? null) as StoredSnapshot | null
  // A change outside the home region keeps its definitions there, and its
  // record their digests: a restore works from the region's copy, and only
  // when every definition in it digests to what the record holds.
  const inRegion = (row.checkpoint as { definitionsInRegion?: boolean } | null)?.definitionsInRegion === true
  const definitions = inRegion ? await definitionsFromRegion(projectId, row) : null
  const checkpoint = definitions ? { ...definitions.checkpoint, platform: stored?.platform } : stored
  const resultState = definitions?.resultState
    ? { ...definitions.resultState, data: (row.resultState as { data?: ResultData } | null)?.data }
    : (row.resultState as unknown as LoadedChange['resultState'] | null)
  const footprint = (row.footprint as unknown as TableChange[] | null) ?? []
  return {
    id: row.id,
    projectId: row.projectId,
    seq: row.seq,
    kind: row.kind,
    title: row.title,
    summary: row.summary ?? describeChange(footprint),
    status: row.status,
    source: row.source,
    apiKeyId: row.apiKeyId,
    actorUserId: row.actorUserId,
    groupId: row.groupId,
    createdAt: row.createdAt,
    recoversId: row.recoversId,
    recoveredById: row.recoveredById,
    recoveryClaim: row.recoveryClaim,
    recoveryLeaseUntil: row.recoveryLeaseUntil,
    footprint,
    checkpoint: checkpoint ?? { schema: '', capturedAt: '', tables: {} },
    resultState: resultState ?? { schema: '', capturedAt: '', tables: {} },
    preserved: (row.preserved as unknown as ChangePreservation | null) ?? null,
    intact: !!checkpoint && checkpointIntact(row) && (!inRegion || definitions !== null),
    catalogKey: definitions?.key ?? null,
    definitionsMissing: inRegion && definitions === null,
    sealed: !!row.checkpointHash,
    resourceOps: opsOf(
      (row.checkpoint as { resources?: ResourceSnapshot } | null)?.resources,
      (row.resultState as { resources?: ResourceSnapshot } | null)?.resources,
    ),
    error: row.error ?? null,
    steps: Array.isArray(row.steps) ? (row.steps as unknown as ChangeStep[]) : null,
    verification: (row.verification as unknown as ChangeVerification | null) ?? null,
  }
}

/**
 * The restore read back and compared with the checkpoint. Outside the home
 * region the comparison runs on both catalogs' structure: the outcome is the
 * same, since equal definitions digest equal under one key, and the details,
 * which the records keep, name what differs without quoting a definition.
 */
function checkedAgainstCheckpoint(
  change: LoadedChange,
  live: CatalogSnapshot,
  keptObjects: Parameters<typeof verifyAgainstCheckpoint>[3],
): ReturnType<typeof verifyAgainstCheckpoint> {
  const key = change.catalogKey
  return key
    ? verifyAgainstCheckpoint(change.footprint, catalogStructure(change.checkpoint, key), catalogStructure(live, key), keptObjects)
    : verifyAgainstCheckpoint(change.footprint, change.checkpoint, live, keptObjects)
}

/**
 * Where the data a restore needs is now. A change's own vault, unless later
 * restores in its chain moved it: restoring #12 brings a table back out of
 * #12's vault, reapplying #12 moves it into that reapply's vault, and the next
 * restore of #12 has to look there. Newest first.
 */
async function candidateEntries(projectId: string, change: LoadedChange): Promise<PreservedEntry[]> {
  const found: Array<{ seq: number; entries: PreservedEntry[] }> = [{ seq: change.seq, entries: change.preserved?.entries ?? [] }]
  let frontier = [change.id]
  for (let depth = 0; depth < 20 && frontier.length > 0; depth++) {
    const next = await prisma.backendChange.findMany({
      where: { projectId, kind: 'recovery', recoversId: { in: frontier } },
      select: { id: true, seq: true, preserved: true },
    })
    for (const r of next) found.push({ seq: r.seq, entries: (r.preserved as unknown as ChangePreservation | null)?.entries ?? [] })
    frontier = next.map((r) => r.id)
  }
  // Most recently moved first, so a name resolves to where its data is now.
  return found.sort((a, b) => b.seq - a.seq).flatMap((f) => f.entries)
}

/**
 * A vault table's checksum taken the way its entry says it was: in Backenly's
 * own session for a table counted that way (archiveTable), which every policy
 * Backenly writes admits; otherwise with no claims, as every table was counted
 * before 2026-12-10, so a record from then still checks against what it holds.
 * The session lives in a read-only transaction of its own, rolled back: every
 * caller runs outside a transaction.
 */
async function vaultChecksum(client: PoolClient, e: PreservedEntry): Promise<{ rows: number; checksum: string }> {
  if (e.kind !== 'table' || e.countedAs !== 'platform') return tableChecksum(client, e.vault, e.vaultTable)
  await client.query('BEGIN READ ONLY')
  try {
    await client.query(rlsSessionSql(), rlsSessionParams(PLATFORM_CONTEXT))
    return await tableChecksum(client, e.vault, e.vaultTable)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
  }
}

/** The entries whose vault table is still there and unaltered; and what is not. */
async function intactEntries(client: PoolClient, entries: PreservedEntry[]): Promise<{ intact: PreservedEntry[]; altered: string[] }> {
  if (entries.length === 0) return { intact: [], altered: [] }
  const schemas = [...new Set(entries.map((e) => e.vault))]
  const res = await client.query<{ nspname: string; relname: string }>(
    `SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p')`,
    [schemas],
  )
  const present = new Set(res.rows.map((r) => `${r.nspname}.${r.relname}`))
  const intact: PreservedEntry[] = []
  const altered: string[] = []
  for (const e of entries) {
    if (!e.vaultTable || !present.has(`${e.vault}.${e.vaultTable}`)) continue
    if (e.checksum) {
      const now = await vaultChecksum(client, e)
      if (now.checksum !== e.checksum || (e.rows !== null && now.rows !== e.rows)) {
        altered.push(e.kind === 'column' ? `${e.table}.${e.column}` : e.table)
        continue
      }
    }
    intact.push(e)
  }
  return { intact, altered }
}

// ── Eligibility ──────────────────────────────────────────────────────────────

/**
 * automatic  Backenly, right after a change failed its checks
 * repair     Backenly, undoing one of its own repairs its verifier rejected
 *            (lib/core/auto-fix-engine.ts): the change passed protected
 *            verification and still did not fix what it was meant to
 * manual     a person, from the console
 * approved   a person approving a request
 *
 * Backenly's own (automatic, repair) run only when lossless and leave the
 * change recovered; a person's leave it restored.
 */
export type RecoveryMode = 'automatic' | 'repair' | 'manual' | 'approved'

const byBackenly = (mode: RecoveryMode) => mode === 'automatic' || mode === 'repair'

export interface Availability {
  available: boolean
  /** Plain sentence, when it is not. */
  reason?: string
  code?:
    | 'NOT_RESTORABLE'
    | 'IN_PROGRESS'
    | 'EXPIRED'
    | 'CHECKPOINT_INVALID'
    | 'NOTHING_TO_RESTORE'
    | 'FAILED_CHANGE_REAPPLY'
    | 'NOT_REVERSIBLE'
    | 'PART_OF_ARCHITECTURE_CHANGE'
  expiresAt?: string
}

/**
 * The group of every change an architecture change makes, its undo included
 * (lib/structural-evolution: execute.ts, rollback.ts). Such a change is one
 * step of a whole: its new table and the syncs that keep it equal to its parent
 * are added, and removed, together, and the engine's own undo first proves that
 * removing them loses nothing. Restoring one step alone would leave the two
 * tables apart — the parent's writes no longer mirrored, or a mirror with no
 * table — so a person is pointed to that undo instead.
 */
export const ARCHITECTURE_CHANGE_GROUP = 'evolution:'

/**
 * Marks the engine's own undo within that group (`evolution:<plan>:undo`), so
 * History can tell a change that is still in place from one undone in full,
 * which leaves nothing of it behind (lib/changes/range.ts).
 */
export const ARCHITECTURE_UNDO_SUFFIX = ':undo'

/**
 * The group of a change Backenly made to switch off code a project planted in
 * its own schema over a direct database connection: a trigger disabled, a
 * function no shared role may run (lib/security/planted-objects.ts, run by
 * scripts/neutralize-planted-objects.ts). On a database shared by several
 * projects that code ran with access to all of them, and a person who could
 * restore the change is the person who planted it. So nothing puts one back:
 * not a restore of it, not a restore to a point before it, and not an automatic
 * recovery. It is on the History, attributed to Backenly, and stays.
 */
export const SECURITY_CHANGE_GROUP = 'security:'

/** The statuses a restore may start from, by mode. */
function restorableFrom(mode: RecoveryMode): ChangeStatus[] {
  if (mode === 'automatic') return ['verification_failed', 'partially_applied']
  return [...IN_EFFECT, ...RECOVERY_OWED] as ChangeStatus[]
}

/**
 * Can a restore be offered at all? Cheap: no catalog read. The preview proves
 * the rest. `targetStatus` is, for a recovery record, the status of the change
 * it restored, and `targetVerified` whether protected verification confirmed
 * that change when it was made. Reapplying puts a change back as healthy on the
 * strength of that verification, so a change it did not confirm (it failed its
 * checks, could not be checked, or failed part-way) is not reapplied: asked for
 * again, it is checked again.
 */
export function availabilityOf(
  change: {
    kind: string
    status: string
    footprint: TableChange[]
    createdAt: Date
    intact: boolean
    sealed?: boolean
    resourceOps?: ResourceOp[]
    groupId?: string | null
  },
  /** Null when the plan could not be read: then no restore is refused for its age. */
  windowDays: number | null,
  opts: { now?: Date; mode?: RecoveryMode; targetStatus?: string | null; targetVerified?: boolean } = {},
): Availability {
  const mode = opts.mode ?? 'manual'
  const ends = windowEndsAt(change.createdAt, windowDays)
  if (change.kind === 'snapshot_restore') {
    return { available: false, code: 'NOT_RESTORABLE', reason: 'A snapshot restore replaced the whole database. To go back, restore an earlier snapshot from Database → Snapshots.' }
  }
  if (change.kind === 'tenancy_migration') {
    return { available: false, code: 'NOT_RESTORABLE', reason: "Backenly moved this project's data, unchanged, into a database of its own. There is nothing to restore: every table is as it was." }
  }
  if (change.status === 'recovering' || change.status === 'applying' || change.status === 'verifying') {
    return { available: false, code: 'IN_PROGRESS', reason: 'Backenly is still working on this change.' }
  }
  if (change.groupId?.startsWith(SECURITY_CHANGE_GROUP)) {
    return {
      available: false,
      code: 'NOT_RESTORABLE',
      reason: 'Backenly switched off database code here that could reach other projects. History does not switch it back on.',
    }
  }
  if (mode !== 'automatic' && change.groupId?.startsWith(ARCHITECTURE_CHANGE_GROUP)) {
    return {
      available: false,
      code: 'PART_OF_ARCHITECTURE_CHANGE',
      reason: 'This is one step of an architecture change. Undo the whole change from the Autonomy page instead.',
    }
  }
  if (!restorableFrom(mode).includes(change.status as ChangeStatus)) {
    return { available: false, code: 'NOT_RESTORABLE', reason: change.status === 'failed' ? 'This change did not alter anything.' : 'This change is no longer in effect.' }
  }
  if (change.kind === 'recovery' && opts.targetStatus !== 'restored') {
    return opts.targetStatus === 'recovered'
      ? { available: false, code: 'FAILED_CHANGE_REAPPLY', reason: 'That change failed and was recovered. Ask for it again instead of reapplying it.' }
      : { available: false, code: 'NOT_RESTORABLE', reason: 'Only the latest restore of a change can be reapplied, from that change.' }
  }
  if (change.kind === 'recovery' && opts.targetVerified !== true) {
    return { available: false, code: 'FAILED_CHANGE_REAPPLY', reason: 'That change was not verified when it was made. Ask for it again, so it is checked, instead of reapplying it.' }
  }
  const ops = change.resourceOps ?? []
  if (change.footprint.length === 0 && ops.length === 0) return { available: false, code: 'NOTHING_TO_RESTORE', reason: 'This change did not alter anything.' }
  // Only what cannot come back (a revoked key, a replaced secret): there is no
  // restore to offer, and the reason is the answer.
  if (change.footprint.length === 0) {
    const reasons = ops.map((op) => adapterFor(op.resource).irreversible(op, ops))
    if (reasons.every((r) => r && !r.partial)) return { available: false, code: 'NOT_REVERSIBLE', reason: reasons.map((r) => r!.reason).join(' ') }
  }
  if (!change.intact) {
    return {
      available: false,
      code: 'CHECKPOINT_INVALID',
      // A change that stopped before it closed was never sealed: not tampered with, never finished.
      reason: change.sealed === false
        ? 'This change stopped before it finished, so it has no sealed restore point to restore from.'
        : 'Its restore point did not pass its integrity check.',
    }
  }
  if (ends && !byBackenly(mode) && ends.getTime() < (opts.now ?? new Date()).getTime()) {
    return { available: false, code: 'EXPIRED', reason: `Restore points are kept for ${windowDays} days on this plan, and this one has expired.`, expiresAt: ends.toISOString() }
  }
  return ends ? { available: true, expiresAt: ends.toISOString() } : { available: true }
}

// ── Running a plan ───────────────────────────────────────────────────────────

class RecoveryStepError extends Error {
  constructor(readonly index: number, readonly step: PlannedStep | null, readonly cause: string) {
    super(step ? `Recovery stopped at step ${index + 1} (${step.describe}): ${cause}` : `Recovery check failed: ${cause}`)
    this.name = 'RecoveryStepError'
  }
}

class ImpactRefusal extends Error {
  constructor(readonly code: 'NEEDS_APPROVAL' | 'IMPACT_CHANGED' | 'BLOCKED', readonly impact: Impact) {
    super(code)
    this.name = 'ImpactRefusal'
  }
}

/**
 * The restore would leave something outside its vault reading what it moved
 * in: a view over a table the change created, a policy on another table that
 * reads it (lib/changes/dependents.ts). A conflict like a later change to the
 * same table, found by running the plan, since only PostgreSQL knows every
 * dependency.
 */
class VaultReadersConflict extends Error {
  readonly conflicts: PlanConflict[]
  /** What the readers belong to, for naming the later changes that made them. */
  readonly owners: string[]
  constructor(readers: VaultReader[]) {
    super(describeReaders(readers))
    this.name = 'VaultReadersConflict'
    this.conflicts = readers.map((r) => ({ table: r.reads.replace(/^\S+ /, ''), reason: `${r.dependent} reads ${r.reads} and was created after this change` }))
    this.owners = [...new Set(readers.map((r) => r.owner).filter((o): o is string => !!o))]
  }
}

const runner = (client: PoolClient) => ({ query: (sql: string, params?: unknown[]) => client.query(sql, params as unknown[]) })

/**
 * Run the plan in one transaction. Tables are locked before anything is
 * measured, so no write can land between the measurement and the statements;
 * `gate` sees the impact under that lock and may refuse. The in-transaction
 * checks run last and must all find nothing wrong, or nothing commits.
 * `commit: false` is the proof: the same everything, then ROLLBACK.
 */
async function runPlan(
  client: PoolClient,
  plan: RestorePlan & { schema: string },
  opts: {
    commit: boolean
    vault: string | null
    measure: () => Promise<Impact>
    gate: (impact: Impact) => void
    /**
     * Runs once every statement and check has passed, before COMMIT: the rest
     * of the backend's part of the restore, in its own transaction on the
     * platform database. If it throws, nothing commits.
     */
    beforeCommit?: () => Promise<void>
    /** Filled with the tables the restore brought back from the vault (runPlanSteps). */
    broughtBack?: BroughtBack[]
  },
): Promise<Impact> {
  await client.query('BEGIN')
  try {
    // As Backenly, seeing every row: what it measures, the keys it puts back
    // and the checks it runs are about the whole table, not about the rows an
    // end user may see. Every workspace table has FORCE ROW LEVEL SECURITY,
    // which binds this connection too (it is the tables' owner and does not
    // bypass RLS), and with no claims set every owner-scoped policy hides every
    // row. PostgreSQL's bulk check of a foreign key added to existing rows
    // (RI_Initial_Check, on ADD CONSTRAINT and on VALIDATE) runs under those
    // policies, unlike the per-row check, so restoring a dropped `reviews`
    // failed with `violates foreign key constraint "fk_reviews_user"` while
    // every user it referenced existed (production, 2026-11-09). The service
    // role is the context the platform's own policies give owner tooling
    // (lib/postgrest/rls-translation.ts), as queryWorkspaceAsOwner uses it.
    // Transaction-local: it ends with this transaction.
    await client.query(rlsSessionSql(), rlsSessionParams(PLATFORM_CONTEXT))
    // Bounded waits: a restore that queues behind a long transaction holds
    // every request behind it, so it gives up instead and says why.
    await client.query(`SET LOCAL lock_timeout = '5s'`)
    await client.query(`SET LOCAL statement_timeout = '${opts.commit ? '10min' : '2min'}'`)
    const impact = await runPlanSteps(client, plan, opts)
    if (opts.beforeCommit) {
      try {
        await opts.beforeCommit()
      } catch (err: any) {
        throw new RecoveryStepError(-1, null, `the rest of the backend could not be put back: ${err?.message ?? err}`)
      }
    }
    await client.query(opts.commit ? 'COMMIT' : 'ROLLBACK')
    return impact
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  }
}

/**
 * Everything a restore does inside its transaction, once the transaction and
 * its context are open: lock, measure, gate, move into the vault, run every
 * statement, prove nothing reads the vault, run the checks. Shared by one
 * restore (runPlan) and by the proof of a whole sequence (proveSequence),
 * which runs several of these in one transaction.
 */
async function runPlanSteps(
  client: PoolClient,
  plan: RestorePlan & { schema: string },
  opts: { vault: string | null; measure: () => Promise<Impact>; gate: (impact: Impact) => void; broughtBack?: BroughtBack[] },
): Promise<Impact> {
  for (const t of plan.lockTables) {
    await client.query(`LOCK TABLE ${qualified(plan.schema, t)} IN ACCESS EXCLUSIVE MODE`)
  }
  const impact = await opts.measure()
  opts.gate(impact)
  if (opts.vault) for (const sql of createVaultStatements(opts.vault)) await client.query(sql)
  for (let index = 0; index < plan.steps.length; index++) {
    try {
      await client.query(plan.steps[index].sql)
    } catch (err: any) {
      throw new RecoveryStepError(index, plan.steps[index], err?.message ?? String(err))
    }
  }
  if (opts.vault) {
    const readers = await vaultReaders(async <R>(sql: string, params: unknown[]) => (await client.query(sql, params)).rows as R[], opts.vault)
    if (readers.length > 0) throw new VaultReadersConflict(readers)
  }
  for (const check of plan.checks) {
    const r = await client.query<{ n: string }>(check.sql)
    if (Number(r.rows[0]?.n ?? 0) !== 0) throw new RecoveryStepError(-1, null, `${check.describe} — ${r.rows[0]?.n} did not.`)
  }
  // What came back out of the vault, counted where it now is, in this
  // transaction and its context, so the number is what the restore put back
  // whatever its record says (one written before 2026-12-10 can say 0 rows).
  if (opts.broughtBack) {
    for (const r of plan.restores) {
      if (r.from !== 'vault' || r.column) continue
      const n = await client.query<{ n: string }>(`SELECT count(*)::bigint AS n FROM ${qualified(plan.schema, r.table)}`)
      opts.broughtBack.push({ table: r.table, rows: Number(n.rows[0]?.n ?? 0) })
    }
  }
  return impact
}

// ── Proving a sequence ───────────────────────────────────────────────────────

export type SequenceProof =
  | { ok: true; ms: number }
  | {
      ok: false
      /** The record that would stop it (a change, or the restore a reapply undoes). */
      recordId: string
      seq: number
      code: 'NEEDS_APPROVAL' | 'BLOCKED' | 'UNAVAILABLE'
      reason: string
    }

/** Statements that would open or end a transaction. */
const TRANSACTION_CONTROL = /^\s*(begin|start\s+transaction|commit|end|abort|rollback(?!\s+to\b)|prepare\s+transaction)\b/i

/**
 * The client a proof's steps get: the same connection and transaction, but a
 * statement that would end the transaction (and so make the proof's restores
 * real) or open another is refused instead of run.
 */
function inProof(client: PoolClient): PoolClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop !== 'query') return Reflect.get(target, prop, receiver)
      return (text: unknown, ...rest: unknown[]) => {
        const sql = typeof text === 'string' ? text : (text as { text?: unknown } | null)?.text
        if (typeof sql === 'string' && TRANSACTION_CONTROL.test(sql)) {
          return Promise.reject(new Error(`A proof may not run "${sql.trim().split(/\s+/)[0]}": it would end or open a transaction.`))
        }
        return (target.query as (...a: unknown[]) => unknown)(text, ...rest)
      }
    },
  })
}

/**
 * Prove restoring every one of `recordIds`, in order, before running any.
 *
 * Restore to a point (lib/changes/range.ts) runs one restore after another,
 * each proved just before it runs. A step that could not run was therefore
 * found only after the steps before it had run and been recorded: on
 * production (2026-11-09) "Restore to v1" undid #46, then stopped at #45, and
 * left the backend between v1 and where it was.
 *
 * So every step is proved first, in one transaction that is rolled back:
 * each step is planned against the schema the steps before it leave, and runs
 * exactly as its restore would (as Backenly, every row visible, with its
 * measurement and gate), so a step whose conflict only the steps before it
 * clear is proved as it will run. The first that would stop the sequence is
 * named, with why, and nothing runs. What it proves is the database; the rest
 * of the backend each step puts back (keys, functions, storage, …) is checked
 * when that step runs, against what the steps before it left, as before.
 *
 * A change only a credential rule keeps (NOT_REVERSIBLE) is passed over, as
 * restoreTo passes over it.
 */
export async function proveSequence(projectId: string, recordIds: string[]): Promise<SequenceProof> {
  const windowDays = await rollbackWindowDays(projectId)
  const changes: LoadedChange[] = []
  for (const id of recordIds) {
    const change = await load(projectId, id)
    if (!change) return { ok: false, recordId: id, seq: -1, code: 'UNAVAILABLE', reason: 'One of the changes could not be read.' }
    const availability = availabilityOf(change, windowDays, await targetOf(change))
    if (!availability.available) {
      if (availability.code === 'NOT_REVERSIBLE') continue
      return { ok: false, recordId: id, seq: change.seq, code: 'UNAVAILABLE', reason: availability.reason ?? `#${change.seq} cannot be restored.` }
    }
    changes.push(change)
  }
  if (changes.length === 0) return { ok: true, ms: 0 }

  const started = Date.now()
  return withChangeLock(projectId, async (client) => {
    const { resolveWorkspaceSchema } = await import('@/lib/services/workspace-pool')
    const schema = await resolveWorkspaceSchema(projectId)
    const last = await prisma.backendChange.findFirst({ where: { projectId }, orderBy: { seq: 'desc' }, select: { seq: true } })
    // Kept data is checked as previewRecovery checks it, before the
    // transaction and its context: each checksum is compared the way it was
    // taken. Each step's vault is its own, so the steps before it leave it as is.
    const kept: Array<{ intact: PreservedEntry[]; altered: string[] }> = []
    for (const change of changes) kept.push(await intactEntries(client, await candidateEntries(projectId, change)))
    // Everything below runs inside ONE transaction that is rolled back, so no
    // step may end it: a COMMIT there would make the proof's restores real.
    // readCatalogOn, for one, opens and commits its own transaction; the
    // catalog is read on this transaction instead, and the client the steps
    // get refuses any statement that would end or open one.
    const tx = inProof(client)
    const readLive = async () => {
      const prev = (await tx.query<{ search_path: string }>('SHOW search_path')).rows[0]?.search_path ?? '"$user", public'
      // Pinned to pg_catalog while it reads, as readCatalogOn does, so every
      // definition comes back schema-qualified.
      await tx.query(`SELECT set_config('search_path', 'pg_catalog', true)`)
      try {
        return await readCatalog({ query: async (sql, params) => (await tx.query(sql, params as unknown[])).rows }, schema)
      } finally {
        await tx.query(`SELECT set_config('search_path', $1, true)`, [prev])
      }
    }
    await client.query('BEGIN')
    try {
      // The context and limits runPlan gives one restore's proof.
      await client.query(rlsSessionSql(), rlsSessionParams(PLATFORM_CONTEXT))
      await client.query(`SET LOCAL lock_timeout = '5s'`)
      await client.query(`SET LOCAL statement_timeout = '2min'`)
      for (const [n, change] of changes.entries()) {
        const stop = (code: 'NEEDS_APPROVAL' | 'BLOCKED', reason: string): SequenceProof => ({ ok: false, recordId: change.id, seq: change.seq, code, reason })
        const { intact, altered } = kept[n]
        if (altered.length > 0) {
          return stop('BLOCKED', `The data kept for ${altered.join(', ')} has been altered since it was kept, so it cannot be trusted.`)
        }
        // Each step gets the vault its own restore record would.
        const vault = vaultSchemaName(projectId, (last?.seq ?? 0) + 1 + n)
        const live = await readLive()
        const plan = { ...planRestore({ schema, footprint: change.footprint, checkpoint: change.checkpoint, resultState: change.resultState, preserved: intact, live, vault }), schema }
        if (plan.conflicts.length > 0) return stop('BLOCKED', plan.conflicts.map((c) => c.reason).join('; '))
        try {
          await runPlanSteps(tx, plan, {
            vault: plan.archives.length > 0 ? vault : null,
            measure: () => measureImpact(runner(tx), { schema, footprint: change.footprint, checkpoint: change.checkpoint, resultState: change.resultState, preserved: intact }),
            gate: (impact) => {
              if (impact.blockers.length > 0) throw new ImpactRefusal('BLOCKED', impact)
              if (impact.needsApproval || plan.unrecoverable.length > 0) throw new ImpactRefusal('NEEDS_APPROVAL', impact)
            },
          })
        } catch (err: any) {
          if (err instanceof ImpactRefusal) {
            return err.code === 'BLOCKED'
              ? stop('BLOCKED', err.impact.blockers[0] ?? `Restoring #${change.seq} is blocked.`)
              : stop('NEEDS_APPROVAL', err.impact.items.find((i) => i.needsApproval)?.detail ?? plan.unrecoverable[0] ?? `Restoring #${change.seq} needs your approval.`)
          }
          if (err instanceof VaultReadersConflict) return stop('BLOCKED', err.conflicts.map((c) => c.reason).join('; '))
          const cause = err instanceof RecoveryStepError ? err.cause : err?.message ?? String(err)
          return stop('BLOCKED', `The restore would fail against today's data: ${cause}`)
        }
      }
      return { ok: true, ms: Date.now() - started }
    } finally {
      await client.query('ROLLBACK').catch(() => {})
    }
  }, { waitMs: 10_000 })
}

// ── Preview ──────────────────────────────────────────────────────────────────

export type RecoverySafety = 'lossless' | 'needs_approval' | 'blocked' | 'unavailable'
export type RecoveryStrategy = 'reverse_migration' | 'manual'

export interface RecoveryCheckRow {
  id: 'restore_point' | 'current_state' | 'plan' | 'data'
  ok: boolean
  label: string
  detail: string
}

/** A table a restore brings back out of the vault, with the rows it comes back with. */
export interface BroughtBack {
  table: string
  rows: number
}

/** "orders with its 240 rows and order_items with no rows". Null when nothing comes back. */
export function describeBroughtBack(items: BroughtBack[]): string | null {
  if (items.length === 0) return null
  const parts = items.map((b) => `${b.table} ${b.rows === 0 ? 'with no rows' : `with its ${b.rows} ${b.rows === 1 ? 'row' : 'rows'}`}`)
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

export interface RecoveryPreview {
  changeId: string
  seq: number
  summary: string
  /** restore: the state before this change. reapply: undo a restore, bringing the change back. */
  action: 'restore' | 'reapply'
  safety: RecoverySafety
  strategy: RecoveryStrategy
  /** Why it is not lossless, in one plain sentence. */
  reason: string | null
  /** Why it is unavailable, as a code, when it is. */
  unavailableCode: Availability['code'] | null
  checks: RecoveryCheckRow[]
  impact: Impact | null
  /** What approving would cover, when it needs approval. */
  acknowledgement: AcknowledgedImpact | null
  /** The tables it brings back from the vault, counted in its proof. Empty when the proof did not finish. */
  broughtBack: BroughtBack[]
  conflicts: PlanConflict[]
  /** Later changes to the same tables: restoring those first clears a conflict. */
  blockedBy: Array<{ id: string; seq: number; summary: string }>
  unrecoverable: string[]
  expiresAt: string | null
  /** For View details only. */
  details: {
    steps: Array<{ sql: string; describe: string }>
    /** What it puts back outside the database, one sentence each (lib/changes/resources). */
    resourceSteps: string[]
    proof: { ok: boolean; ms: number; failedStep?: number; error?: string } | null
  }
}

/**
 * Later changes still in effect that touched one of the same tables, or one of
 * `also`: what the objects reading this change's tables belong to.
 */
async function laterOverlapping(projectId: string, change: LoadedChange, also: string[] = [], keys: string[] = []) {
  const names = new Set([...change.footprint.flatMap((c) => [c.before, c.after]), ...also].filter((n): n is string => !!n))
  const items = new Set(keys)
  // Changes only: a restore or reapply in the way is acted on from the change
  // it belongs to, and the history lists no record of its own for it.
  const later = await prisma.backendChange.findMany({
    where: { projectId, kind: 'change', seq: { gt: change.seq }, status: { in: [...IN_EFFECT, ...RECOVERY_OWED] } },
    orderBy: { seq: 'desc' },
    select: { id: true, seq: true, summary: true, title: true, footprint: true, ...(items.size > 0 ? { checkpoint: true, resultState: true } : {}) },
    take: 50,
  })
  const touchesItems = (l: { checkpoint?: unknown; resultState?: unknown }) =>
    items.size > 0 &&
    opKeys(opsOf((l.checkpoint as { resources?: ResourceSnapshot } | null)?.resources, (l.resultState as { resources?: ResourceSnapshot } | null)?.resources))
      .some((k) => items.has(k))
  return later
    .filter((l) => ((l.footprint as unknown as TableChange[] | null) ?? []).some((c) => names.has(c.before ?? '') || names.has(c.after ?? '')) || touchesItems(l))
    .map((l) => ({ id: l.id, seq: l.seq, summary: changeLabel(l) }))
}

/** The rest of the backend's part of a restore, as approval items: what does not come back. */
function withResourceItems(impact: Impact, resources: ResourceAssessment): Impact {
  if (resources.irreversible.length === 0) return impact
  const items = [
    ...impact.items,
    ...resources.irreversible.map((i) => ({
      effect: 'restore_incomplete' as const,
      table: `${i.op.resource}:${i.op.key}`,
      count: 1,
      needsApproval: true,
      detail: i.reason,
    })),
  ]
  return { ...impact, items, needsApproval: true, fingerprint: fingerprintOf(items) }
}

/** The proof of the rest of the backend's part: applied in a transaction that is then rolled back. */
async function rehearseResources(projectId: string, ops: ResourceOp[]): Promise<void> {
  const rehearsal = new Error('rehearsal')
  try {
    await prisma.$transaction(async (tx) => {
      await applyResources(tx, projectId, ops)
      throw rehearsal
    })
  } catch (err) {
    if (err !== rehearsal) throw err
  }
}

/**
 * For a recovery record, the change it restored as availabilityOf reads it: its
 * status, and whether protected verification confirmed it. Only the restore
 * that is how a change ended can be reapplied: one that restored another
 * restore (a reapply) or that a later restore of the same change superseded
 * would act on the schema while the change it names stayed reported as it was,
 * so for those there is no target.
 */
async function targetOf(change: LoadedChange): Promise<{ targetStatus: string | null; targetVerified: boolean }> {
  if (change.kind !== 'recovery' || !change.recoversId) return { targetStatus: null, targetVerified: false }
  const t = await prisma.backendChange.findUnique({
    where: { id: change.recoversId },
    select: { status: true, kind: true, recoveredById: true, verification: true },
  })
  if (!t || t.kind !== 'change' || t.recoveredById !== change.id) return { targetStatus: null, targetVerified: false }
  return { targetStatus: t.status, targetVerified: (t.verification as { outcome?: string } | null)?.outcome === 'confirmed' }
}

export async function previewRecovery(projectId: string, changeId: string): Promise<RecoveryPreview | null> {
  await reconcileChange(projectId, changeId).catch(() => {})
  const change = await load(projectId, changeId)
  if (!change) return null
  const windowDays = await rollbackWindowDays(projectId)
  const availability = availabilityOf(change, windowDays, await targetOf(change))
  const base: RecoveryPreview = {
    changeId: change.id,
    seq: change.seq,
    summary: change.summary,
    action: change.kind === 'recovery' ? 'reapply' : 'restore',
    safety: 'unavailable',
    strategy: 'manual',
    reason: availability.reason ?? null,
    unavailableCode: availability.available ? null : availability.code ?? null,
    checks: [],
    impact: null,
    acknowledgement: null,
    broughtBack: [],
    conflicts: [],
    blockedBy: [],
    unrecoverable: [],
    expiresAt: availability.expiresAt ?? null,
    details: { steps: [], resourceSteps: [], proof: null },
  }
  if (!availability.available) {
    base.checks = [{ id: 'restore_point', ok: false, label: 'Restore point available', detail: availability.reason ?? 'Not available.' }]
    return base
  }

  return withChangeLock(projectId, async (client) => {
    const { resolveWorkspaceSchema } = await import('@/lib/services/workspace-pool')
    const schema = await resolveWorkspaceSchema(projectId)
    const live = await readCatalogOn(client, schema)
    const { intact, altered } = await intactEntries(client, await candidateEntries(projectId, change))
    if (altered.length > 0) {
      return {
        ...base,
        reason: `The data kept for ${altered.join(', ')} has been altered since it was kept, so it cannot be trusted.`,
        checks: [{ id: 'restore_point', ok: false, label: 'Restore point available', detail: `Kept data failed its integrity check: ${altered.join(', ')}.` }],
      }
    }
    // The restore's vault will be its own change's: the next number.
    const last = await prisma.backendChange.findFirst({ where: { projectId }, orderBy: { seq: 'desc' }, select: { seq: true } })
    const vault = vaultSchemaName(projectId, (last?.seq ?? 0) + 1)
    const plan = { ...planRestore({ schema, footprint: change.footprint, checkpoint: change.checkpoint, resultState: change.resultState, preserved: intact, live, vault }), schema }
    const resources = await assessResources(projectId, change.resourceOps)
    plan.conflicts.push(...resources.conflicts)
    const out: RecoveryPreview = {
      ...base,
      strategy: 'reverse_migration',
      conflicts: plan.conflicts,
      unrecoverable: plan.unrecoverable,
      details: { steps: plan.steps.map((s) => ({ sql: s.sql, describe: s.describe })), resourceSteps: resources.steps, proof: null },
    }
    const restorePoint: RecoveryCheckRow = { id: 'restore_point', ok: true, label: 'Restore point available', detail: 'Its checkpoint and kept data passed their integrity checks.' }
    const protectedNow: RecoveryCheckRow = { id: 'current_state', ok: true, label: 'Current state protected', detail: 'The current state is saved first, and anything this removes is kept, so it can be brought back.' }

    if (plan.conflicts.length > 0) {
      out.blockedBy = await laterOverlapping(projectId, change, [], opKeys(change.resourceOps))
      out.safety = 'blocked'
      out.reason = plan.conflicts.map((c) => c.reason).join('; ')
      out.checks = [restorePoint, protectedNow, { id: 'plan', ok: false, label: 'Recovery plan verified', detail: out.reason }]
      return out
    }

    // The proof: everything the real restore does, rolled back.
    const started = Date.now()
    let impact: Impact | null = null
    const back: BroughtBack[] = []
    try {
      impact = await runPlan(client, plan, {
        commit: false,
        vault: plan.archives.length > 0 ? vault : null,
        broughtBack: back,
        measure: async () => withResourceItems(
          await measureImpact(runner(client), { schema, footprint: change.footprint, checkpoint: change.checkpoint, resultState: change.resultState, preserved: intact }),
          resources,
        ),
        gate: (i) => { if (i.blockers.length > 0) throw new ImpactRefusal('BLOCKED', i) },
        // The rest of the backend's part too, rolled back with the rest.
        beforeCommit: resources.apply.length > 0 ? () => rehearseResources(projectId, resources.apply) : undefined,
      })
      out.details.proof = { ok: true, ms: Date.now() - started }
      out.broughtBack = back
    } catch (err: any) {
      if (err instanceof VaultReadersConflict) {
        out.conflicts = err.conflicts
        out.blockedBy = await laterOverlapping(projectId, change, err.owners)
        out.safety = 'blocked'
        out.reason = err.conflicts.map((c) => c.reason).join('; ')
        out.details.proof = { ok: false, ms: Date.now() - started, error: out.reason }
        out.checks = [restorePoint, protectedNow, { id: 'plan', ok: false, label: 'Recovery plan verified', detail: out.reason }]
        return out
      }
      if (err instanceof ImpactRefusal) {
        impact = err.impact
        out.details.proof = { ok: false, ms: Date.now() - started, error: impact.blockers.join(' ') }
      } else if (err instanceof RecoveryStepError) {
        out.details.proof = { ok: false, ms: Date.now() - started, ...(err.step ? { failedStep: err.index } : {}), error: err.cause }
      } else {
        out.details.proof = { ok: false, ms: Date.now() - started, error: err?.message ?? String(err) }
      }
    }
    out.impact = impact
    const proofOk = out.details.proof?.ok === true
    const blocked = !proofOk || (impact?.blockers.length ?? 0) > 0
    const needsApproval = !!impact?.needsApproval || plan.unrecoverable.length > 0
    out.safety = blocked ? 'blocked' : needsApproval ? 'needs_approval' : 'lossless'
    out.acknowledgement = impact && out.safety === 'needs_approval' ? acknowledgementOf(impact) : null
    out.reason = blocked
      ? (impact?.blockers[0] ?? `The restore would fail against today's data: ${out.details.proof?.error ?? 'unknown error'}`)
      : needsApproval
        ? (impact?.items.find((i) => i.needsApproval)?.detail ?? plan.unrecoverable[0] ?? null)
        : null
    // What is known about data written since, and only that. A restore that
    // failed its proof before its effect on data was measured says nothing
    // about data: the plan check already says why it is blocked. The data check
    // used to fail whenever the restore was blocked, beside the sentence that
    // no data would be removed (production QA, 2026-11-09: a red cross on "No
    // expected data loss" for a restore refused by a foreign key).
    const NO_LOSS = 'No data written since this change would be removed or overwritten.'
    const dataCheck: RecoveryCheckRow | null = impact
      ? {
          id: 'data' as const,
          ok: impact.blockers.length === 0 && !needsApproval,
          label: 'No expected data loss',
          detail: impact.blockers[0] ?? (needsApproval ? (out.reason ?? '') : NO_LOSS),
        }
      : blocked
        ? null
        : { id: 'data' as const, ok: !needsApproval, label: 'No expected data loss', detail: needsApproval ? (out.reason ?? '') : NO_LOSS }
    out.checks = [
      restorePoint,
      protectedNow,
      { id: 'plan', ok: proofOk && !blocked, label: 'Recovery plan verified', detail: proofOk ? `Checked end to end without changing anything (${out.details.proof!.ms} ms).` : (out.reason ?? 'The plan could not be verified.') },
      ...(dataCheck ? [dataCheck] : []),
    ]
    return out
  }, { waitMs: 10_000 })
}

// ── Executing ────────────────────────────────────────────────────────────────

export type RecoveryOutcome =
  | {
      ok: true
      changeId: string
      status: 'recovered' | 'restored'
      recoveryId: string
      recoverySeq: number
      verification: ChangeVerification
      impact: Impact
      /** The tables it brought back from the vault, counted before it committed. */
      broughtBack: BroughtBack[]
    }
  | {
      ok: false
      code:
        | 'NOT_FOUND' | 'NOT_AVAILABLE' | 'IN_PROGRESS' | 'CONFLICT' | 'NEEDS_APPROVAL'
        | 'IMPACT_CHANGED' | 'BLOCKED' | 'INTEGRITY' | 'RECOVERY_FAILED' | 'CHANGE_IN_PROGRESS'
      error: string
      changeId: string
      status: string
      impact?: Impact
      acknowledgement?: AcknowledgedImpact
      conflicts?: PlanConflict[]
      blockedBy?: Array<{ id: string; seq: number; summary: string }>
      failedStep?: { index: number; sql: string; describe: string }
      recoveryId?: string | null
    }

export interface RecoveryOptions {
  mode: RecoveryMode
  /** The person who decided it. Null for an automatic recovery. */
  actorUserId?: string | null
  /** For a restore that is not lossless: exactly what the person approved. */
  acknowledged?: AcknowledgedImpact | null
  /** The approval request it executes, for the record. */
  approvalId?: string | null
}

export async function recoverChange(projectId: string, changeId: string, opts: RecoveryOptions): Promise<RecoveryOutcome> {
  const started = Date.now()
  if (opts.mode !== 'automatic') await reconcileChange(projectId, changeId).catch(() => {})
  const change = await load(projectId, changeId)
  if (!change) return { ok: false, code: 'NOT_FOUND', error: 'Change not found.', changeId, status: 'missing' }
  const fail = (code: Extract<RecoveryOutcome, { ok: false }>['code'], error: string, extra: Partial<Extract<RecoveryOutcome, { ok: false }>> = {}): RecoveryOutcome =>
    ({ ok: false, code, error, changeId, status: change.status, ...extra })

  const windowDays = await rollbackWindowDays(projectId)
  const availability = availabilityOf(change, windowDays, { mode: opts.mode, ...(await targetOf(change)) })
  if (!availability.available) {
    return fail(availability.code === 'IN_PROGRESS' ? 'IN_PROGRESS' : availability.code === 'CHECKPOINT_INVALID' ? 'INTEGRITY' : 'NOT_AVAILABLE', availability.reason ?? 'Not available.')
  }

  const claim = await claimRecovery(change.id, restorableFrom(opts.mode))
  if (!claim) {
    const now = await prisma.backendChange.findUnique({ where: { id: change.id }, select: { status: true } })
    return { ok: false, code: 'IN_PROGRESS', error: 'This change is already being recovered, or was just recovered.', changeId, status: now?.status ?? change.status }
  }
  const principals = {
    requestedBy: byBackenly(opts.mode) ? { kind: 'backenly', reason: opts.mode === 'repair' ? 'repair_rejected' : 'verification' } : opts.actorUserId ? { kind: 'user', userId: opts.actorUserId } : { kind: 'unknown' },
    authorizedBy: byBackenly(opts.mode) ? { kind: 'backenly', policy: 'lossless_only' } : opts.actorUserId ? { kind: 'user', userId: opts.actorUserId, source: opts.mode === 'approved' ? 'explicit_approval' : 'dashboard' } : null,
    executedBy: { kind: 'backenly' },
  }
  await recordEvent(change.id, projectId, 'recovery_started', { mode: opts.mode, from: claim.from, claim: claim.claim, ...(opts.approvalId ? { approvalId: opts.approvalId } : {}), ...principals })

  const reapply = change.kind === 'recovery'
  const title = reapply
    ? `Reapply #${targetSeqOf(change)}`
    : opts.mode === 'automatic'
      ? `Automatic recovery of #${change.seq}`
      : opts.mode === 'repair'
        ? `Undo Backenly's repair #${change.seq}`
        : `Restore the state before #${change.seq}`
  const summary = reapply ? `Reapplied the change restored by #${change.seq}` : `Restored the state before #${change.seq}`
  const attr = opts.mode === 'automatic'
    ? { source: 'system' as const, actorUserId: null, apiKeyId: null }
    : opts.mode === 'repair'
      ? { source: 'autonomy' as const, actorUserId: null, apiKeyId: null }
    : { source: opts.mode === 'approved' ? ('approval' as const) : ('dashboard' as const), actorUserId: opts.actorUserId ?? null }

  let committed = false
  let measured: Impact | null = null
  const broughtBack: BroughtBack[] = []
  let restoreRecord: { id: string; seq: number } | null = null
  try {
    const { change: closed } = await withChangeAttribution(attr, () =>
      withGovernedChange({ projectId, kind: 'recovery', recoversId: change.id, title, summary, autoRecover: false }, async () => {
        const open = currentChange(projectId)!
        restoreRecord = { id: open.id, seq: open.seq }
        const { intact, altered } = await intactEntries(open.client, await candidateEntries(projectId, change))
        if (altered.length > 0) throw new AbandonChange({ code: 'INTEGRITY', reason: `The data kept for ${altered.join(', ')} was altered after it was kept.` })
        const plan = { ...planRestore({ schema: open.schema, footprint: change.footprint, checkpoint: change.checkpoint, resultState: change.resultState, preserved: intact, live: open.before, vault: open.vault }), schema: open.schema }
        const resources = await assessResources(projectId, change.resourceOps)
        plan.conflicts.push(...resources.conflicts)
        if (plan.conflicts.length > 0) throw new AbandonChange({ code: 'CONFLICT', conflicts: plan.conflicts, keys: opKeys(change.resourceOps) })

        const acknowledged = opts.acknowledged && Object.keys(opts.acknowledged).length > 0 ? opts.acknowledged : null
        // The platform database commits the rest of the backend's part just
        // before the workspace commits the schema's; if the second fails, the
        // first is put back as the change had left it.
        let resourcesCommitted = false
        try {
          measured = await runPlan(open.client, plan, {
            commit: true,
            vault: plan.archives.length > 0 ? open.vault : null,
            broughtBack,
            beforeCommit: resources.apply.length > 0
              ? async () => {
                  await prisma.$transaction((tx) => applyResources(tx, projectId, resources.apply))
                  resourcesCommitted = true
                }
              : undefined,
            measure: async () => withResourceItems(
              await measureImpact(runner(open.client), { schema: open.schema, footprint: change.footprint, checkpoint: change.checkpoint, resultState: change.resultState, preserved: intact }),
              resources,
            ),
            gate: (impact) => {
              if (impact.blockers.length > 0) throw new ImpactRefusal('BLOCKED', impact)
              const needsApproval = impact.needsApproval || plan.unrecoverable.length > 0
              if (!needsApproval) return
              if (byBackenly(opts.mode) || !acknowledged) throw new ImpactRefusal('NEEDS_APPROVAL', impact)
              if (!impactCovered(impact, acknowledged)) throw new ImpactRefusal('IMPACT_CHANGED', impact)
            },
          })
        } catch (e) {
          if (resourcesCommitted) {
            await prisma.$transaction((tx) => compensateResources(tx, projectId, resources.apply)).catch((err) =>
              console.error(`[Recovery] project=${projectId}: the rest of the backend was restored and the schema was not, and putting it back failed:`, err instanceof Error ? err.message : err))
          }
          // Refused before anything ran: withdrawn, not a failed recovery.
          if (e instanceof ImpactRefusal) throw new AbandonChange({ code: 'IMPACT', refusal: e })
          // Rolled back: something outside the change reads what it would move aside.
          if (e instanceof VaultReadersConflict) throw new AbandonChange({ code: 'CONFLICT', conflicts: e.conflicts, owners: e.owners })
          throw e
        }
        committed = true
        if (plan.archives.length > 0) open.vaultCreated = true
        await afterCommitResources(projectId, resources.apply)

        // What the restore kept, with real counts and checksums, so reapplying
        // brings it back and can trust it.
        for (const a of plan.archives) {
          const sum = await tableChecksum(open.client, a.vault, a.vaultTable).catch(() => null)
          a.rows = sum?.rows ?? null
          a.checksum = sum?.checksum ?? null
        }
        open.preserved.push(...plan.archives)

        // The independent check: read back from the catalog, compare to the checkpoint.
        const after = await readCatalogOn(open.client, open.schema)
        const against = checkedAgainstCheckpoint(change, after, plan.keptObjects)
        const checks: VerificationCheck[] = against.checks.map((c, i) => ({
          id: `checkpoint_${i}`,
          label: c.table,
          outcome: c.ok ? 'confirmed' : 'contradicted',
          detail: c.detail,
        }))
        checks.push({ id: 'values', label: 'Kept values back on their rows', outcome: 'confirmed', detail: `${plan.checks.length} value check${plan.checks.length === 1 ? '' : 's'} passed before commit` })
        // The rest of the backend, read back the same way.
        const partial = new Set(resources.irreversible.filter((i) => i.partial).map((i) => `${i.op.resource}:${i.op.key}`))
        const resourceChecks = await verifyResources(projectId, resources.apply, partial)
        for (const c of resourceChecks) checks.push({ id: c.id, label: c.label, outcome: c.ok ? 'confirmed' : 'contradicted', detail: c.detail })
        for (const i of resources.irreversible) {
          checks.push({ id: `kept_${i.op.resource}_${i.op.key}`, label: (i.op.after ?? i.op.before)!.label, outcome: 'confirmed', detail: `left as the change made it, as approved: ${i.reason}` })
        }
        open.verification = {
          outcome: against.ok && resourceChecks.every((c) => c.ok) ? 'confirmed' : 'contradicted',
          checkedAt: new Date().toISOString(),
          checks,
        }
        await restorePlatformRecords(projectId, open.schema, change, after, open.id)
      }),
    )
    if (!closed || !restoreRecord) throw new Error('The recovery was not recorded.')
    const record = restoreRecord as { id: string; seq: number }

    if (closed.status !== 'healthy') {
      // It ran, and the result does not match the checkpoint. Not recovered.
      await releaseRecovery(change.id, claim.claim, 'recovery_failed')
      await recordEvent(change.id, projectId, 'recovery_failed', { recoveryId: record.id, phase: 'verification', checks: closed.verification?.checks.filter((c) => c.outcome !== 'confirmed') ?? [] })
      await stopAndEscalate(projectId, change, 'The restore ran, but the result did not match the restore point.')
      return fail('RECOVERY_FAILED', 'The restore ran, but the result did not match the restore point. Automatic recovery has stopped; a person needs to look.', { recoveryId: record.id })
    }

    const finalStatus: 'recovered' | 'restored' = byBackenly(opts.mode) ? 'recovered' : 'restored'
    await releaseRecovery(change.id, claim.claim, finalStatus, { recoveredById: record.id, recoveredAt: new Date() })
    await recordEvent(change.id, projectId, 'recovery_verified', { recoveryId: record.id, seq: record.seq, checks: closed.verification?.checks.length ?? 0 })
    await recordEvent(change.id, projectId, reapply ? 'reapplied' : finalStatus === 'recovered' ? 'recovery_completed' : 'restored', {
      recoveryId: record.id,
      ms: Date.now() - started,
      ...principals,
    })
    await recordTiming('recovery', Date.now() - started, projectId, change.id, { mode: opts.mode, outcome: 'verified' })
    if (reapply && change.recoversId) {
      // The change this restore had undone is in effect again.
      await transition(change.recoversId, ['restored'], 'healthy')
      await recordEvent(change.recoversId, projectId, 'reapplied', { by: record.id, ...principals })
    }
    await afterRecovery(projectId, change, record.seq, opts, reapply)
    return {
      ok: true,
      changeId: change.id,
      status: finalStatus,
      recoveryId: record.id,
      recoverySeq: record.seq,
      verification: closed.verification!,
      impact: measured ?? { items: [], blockers: [], needsApproval: false, fingerprint: '' },
      broughtBack,
    }
  } catch (caught: any) {
    const back = claim.from
    let err = caught
    if (err instanceof AbandonChange && (err.payload as { code?: string }).code === 'IMPACT') {
      err = (err.payload as { refusal: ImpactRefusal }).refusal
    }
    if (err instanceof AbandonChange) {
      const payload = err.payload as { code: 'CONFLICT' | 'INTEGRITY'; conflicts?: PlanConflict[]; reason?: string; owners?: string[]; keys?: string[] }
      await releaseRecovery(change.id, claim.claim, back)
      await recordEvent(change.id, projectId, 'recovery_failed', { phase: 'plan', code: payload.code, reason: payload.reason ?? payload.conflicts?.map((c) => c.reason).join('; ') })
      if (payload.code === 'CONFLICT') {
        return fail('CONFLICT', `Not restored: ${payload.conflicts!.map((c) => c.reason).join('; ')}. Nothing was changed.`, {
          conflicts: payload.conflicts,
          blockedBy: await laterOverlapping(projectId, change, payload.owners, payload.keys),
          status: back,
        })
      }
      return fail('INTEGRITY', `Not restored: ${payload.reason} Nothing was changed.`, { status: back })
    }
    if (err instanceof ImpactRefusal) {
      await releaseRecovery(change.id, claim.claim, back)
      // A blocker can quote a value PostgreSQL refused to convert.
      const quote = await quotesKeptHere(projectId)
      await recordEvent(change.id, projectId, 'recovery_planned', { safety: err.code === 'BLOCKED' ? 'blocked' : 'needs_approval', impact: err.impact.items, blockers: err.impact.blockers.map((b) => keptText(b, quote)) })
      const first = err.impact.blockers[0] ?? err.impact.items.find((i) => i.needsApproval)?.detail ?? 'It would affect data written since this change.'
      const message =
        err.code === 'BLOCKED' ? `Not restored: ${first} Nothing was changed.`
          : err.code === 'IMPACT_CHANGED' ? `Not restored: the data has changed since this restore was approved. Review it again. Nothing was changed.`
            : `This restore needs approval: ${first}`
      return fail(err.code, message, { impact: err.impact, acknowledgement: acknowledgementOf(err.impact), status: back })
    }
    if (err instanceof ChangeInProgressError) {
      await releaseRecovery(change.id, claim.claim, back)
      return fail('CHANGE_IN_PROGRESS', err.message, { status: back })
    }
    if (!committed) {
      // Nothing took effect: the transaction rolled back (a statement failed,
      // a value check failed, or the connection went away before COMMIT).
      const to: ChangeStatus = opts.mode === 'automatic' ? 'recovery_failed' : back
      await releaseRecovery(change.id, claim.claim, to)
      // A connection lost mid-restore leaves the restore's own record open, the
      // catalog unread. Every statement it ran was in that one transaction, so
      // it is closed as failed here, not left for the reconciler to report as
      // a change that needs a person.
      if (restoreRecord) await closeUncommitted((restoreRecord as { id: string }).id, projectId, err)
      const step = err instanceof RecoveryStepError && err.step ? { index: err.index, sql: err.step.sql, describe: err.step.describe } : undefined
      await recordEvent(change.id, projectId, 'recovery_failed', { phase: 'execute', error: keptText(String(err?.message ?? err), await quotesKeptHere(projectId)).slice(0, 500), ...(step ? { step: step.describe } : {}) })
      await recordTiming('recovery', Date.now() - started, projectId, change.id, { mode: opts.mode, outcome: 'failed' })
      if (opts.mode === 'automatic') await stopAndEscalate(projectId, change, `The automatic recovery failed and was rolled back: ${err?.message ?? err}`)
      return fail('RECOVERY_FAILED', `${err?.message ?? err}. The restore was rolled back, so nothing was changed.`, {
        status: to,
        ...(step ? { failedStep: step } : {}),
        recoveryId: (restoreRecord as { id: string } | null)?.id ?? null,
      })
    }
    // After COMMIT: the restore took effect and could not be confirmed. The
    // claim stays, with its lease, for the reconciler to settle from the catalog.
    // The schema changed either way, so every view of it is refreshed now.
    await refreshSchemaViews(projectId, tablesTouched(change.footprint))
    await recordEvent(change.id, projectId, 'recovery_failed', { phase: 'after_commit', error: keptText(String(err?.message ?? err), await quotesKeptHere(projectId)).slice(0, 500) })
    return fail('RECOVERY_FAILED', `The restore was applied but could not be confirmed (${err?.message ?? err}). Backenly will check it again.`, { status: 'recovering' })
  }
}

async function closeUncommitted(recordId: string, projectId: string, err: unknown): Promise<void> {
  const error = keptText(String((err as { message?: string })?.message ?? err), await quotesKeptHere(projectId))
  const closed = await transition(recordId, ['applying'], 'failed', { error: error.slice(0, 2000), completedAt: new Date() }).catch(() => false)
  if (closed) await recordEvent(recordId, projectId, 'apply_failed', { error: error.slice(0, 500), committed: false })
}

function targetSeqOf(change: LoadedChange): string {
  const m = /#(\d+)/.exec(change.title)
  return m ? m[1] : '?'
}

// ── Automatic recovery and escalation ────────────────────────────────────────

export interface AutoRecoveryOutcome {
  status: ChangeStatus
  /** One plain sentence: what happened. */
  explanation: string
  recoveryId?: string | null
  recoverySeq?: number | null
  approvalId?: string | null
  verified: boolean
}

/**
 * A change just failed (part-way, or protected verification). Recover it if
 * that is provably lossless; otherwise leave it for a person, through the
 * existing approvals, and say why. Called by the ledger inside the change's own
 * lock, so nothing else can land in between.
 */
export async function recoverAutomatically(projectId: string, changeId: string): Promise<AutoRecoveryOutcome> {
  // While a recovery anywhere in this project needs a person, Backenly takes
  // no further automatic recovery action on its own.
  const stuck = await prisma.backendChange.findFirst({
    where: { projectId, id: { not: changeId }, status: { in: ['manual_intervention_required', 'recovery_failed'] } },
    select: { seq: true },
  })
  const change = await load(projectId, changeId)
  if (!change) return { status: 'manual_intervention_required', explanation: 'The change record could not be read.', verified: false }
  if (stuck) {
    const explanation = `Automatic recovery is paused while change #${stuck.seq} needs attention, so this one waits for a person too.`
    const approvalId = await escalate(projectId, change, explanation, null)
    return { status: 'awaiting_approval', explanation, approvalId, verified: false }
  }

  const outcome = await recoverChange(projectId, changeId, { mode: 'automatic' })
  if (outcome.ok) {
    return {
      status: 'recovered',
      explanation: 'Backenly restored the previous state and verified it.',
      recoveryId: outcome.recoveryId,
      recoverySeq: outcome.recoverySeq,
      verified: true,
    }
  }
  const failed = outcome as Extract<RecoveryOutcome, { ok: false }>
  if (failed.code === 'NEEDS_APPROVAL') {
    const explanation = `Recovering it would affect data written since: ${failed.impact?.items.find((i) => i.needsApproval)?.detail ?? 'see the details'}`
    const approvalId = await escalate(projectId, change, explanation, failed.impact ?? null)
    return { status: 'awaiting_approval', explanation, approvalId, verified: false }
  }
  if (failed.code === 'RECOVERY_FAILED' || failed.code === 'CONFLICT' || failed.code === 'BLOCKED' || failed.code === 'INTEGRITY' || failed.code === 'NOT_AVAILABLE') {
    const now = await prisma.backendChange.findUnique({ where: { id: changeId }, select: { status: true } })
    if (now?.status !== 'manual_intervention_required') await stopAndEscalate(projectId, change, failed.error)
    return { status: 'manual_intervention_required', explanation: failed.error, recoveryId: failed.recoveryId ?? null, verified: false }
  }
  return { status: (failed.status as ChangeStatus) ?? 'verification_failed', explanation: failed.error, verified: false }
}

/** Needs a person, who can approve exactly what recovering would do. */
async function escalate(projectId: string, change: LoadedChange, explanation: string, impact: Impact | null): Promise<string | null> {
  const moved = await transition(change.id, ['verification_failed', 'partially_applied', 'recovery_failed'], 'awaiting_approval')
  if (!moved) return null
  // The explanation can carry a database error, which quotes values.
  const quote = await quotesKeptHere(projectId)
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { userId: true } })
  let approvalId: string | null = null
  if (project?.userId) {
    const { createApprovalRequest } = await import('@/lib/mcp/approvals')
    const rows = impact?.items.filter((i) => i.needsApproval).reduce((n, i) => n + i.count, 0) ?? null
    // The impact this recovery just measured is the request; there is nothing
    // to gain from previewing the same change again inside its own lock.
    const restore: RestoreRequest = {
      target: `Restore the state before change #${change.seq}: ${change.summary}`,
      rowCount: rows,
      toolArgs: { changeId: change.id, acknowledged: impact ? acknowledgementOf(impact) : {}, origin: 'backenly' },
    }
    const row = await createApprovalRequest({
      projectId,
      userId: project.userId,
      message: `Change #${change.seq} (${change.summary}) ${whyItFailed(change)}. ${keptText(explanation, quote)}`,
      danger: { tool: 'revert_schema_change', target: restore.target, rowCount: rows, reversible: true },
      toolArgs: { ...restore.toolArgs },
      restore,
    })
    approvalId = row.id
  }
  await recordEvent(change.id, projectId, 'recovery_escalated', { approvalId, explanation: keptText(explanation, quote) })
  await audit(projectId, null, 'CHANGE_RECOVERY_AWAITING_APPROVAL', { changeId: change.id, seq: change.seq, summary: `Waiting for your approval to recover: change #${change.seq} (${change.summary}) ${whyItFailed(change)}` })
  return approvalId
}

/** Automation stops here; the evidence stays; a person decides. */
async function stopAndEscalate(projectId: string, change: LoadedChange, reason: string): Promise<void> {
  await transition(change.id, ['recovery_failed', 'verification_failed', 'partially_applied', 'awaiting_approval'], 'manual_intervention_required').catch(() => false)
  // The reason can be a database error, which quotes values.
  const kept = keptText(reason, await quotesKeptHere(projectId))
  await recordEvent(change.id, projectId, 'manual_intervention_required', { reason: kept.slice(0, 500) })
  await audit(projectId, null, 'CHANGE_RECOVERY_NEEDS_ATTENTION', { changeId: change.id, seq: change.seq, summary: `Change #${change.seq} needs attention: ${kept}` })
}

// ── Reconciling interrupted work ─────────────────────────────────────────────

/**
 * Settle a change a process stopped working on: a recovery whose lease ran out,
 * or a change still `applying` long after it began. Reads the catalog and
 * records what actually happened. Never re-runs anything.
 */
export async function reconcileChange(projectId: string, changeId: string, now = new Date()): Promise<string | null> {
  const row = await prisma.backendChange.findFirst({
    where: { id: changeId, projectId },
    select: { status: true, recoveryLeaseUntil: true, recoveryClaim: true, createdAt: true },
  })
  if (!row) return null
  const staleRecovery = row.status === 'recovering' && row.recoveryLeaseUntil !== null && row.recoveryLeaseUntil < now
  const staleApply = (row.status === 'applying' || row.status === 'verifying') && row.createdAt.getTime() < now.getTime() - RECOVERY_LEASE_MS
  if (!staleRecovery && !staleApply) return null

  try {
    return await withChangeLock(projectId, async (client) => {
      const change = await load(projectId, changeId)
      if (!change) return null
      const { resolveWorkspaceSchema } = await import('@/lib/services/workspace-pool')
      const schema = await resolveWorkspaceSchema(projectId)
      const live = await readCatalogOn(client, schema)

      if (staleRecovery && change.recoveryClaim) {
        const started = await prisma.backendChangeEvent.findFirst({
          where: { changeId, type: 'recovery_started' },
          orderBy: { at: 'desc' },
          select: { data: true },
        })
        const info = (started?.data ?? {}) as { mode?: RecoveryMode; from?: ChangeStatus }
        const restored = verifyAgainstCheckpoint(change.footprint, change.checkpoint, live).ok
        const untouched = change.footprint.every((c) => {
          if (c.object || !c.after) return true
          const A = change.resultState.tables[c.after]
          const L = live.tables[c.after]
          return !!A && !!L && JSON.stringify(A.columns.map((x) => x.name)) === JSON.stringify(L.columns.map((x) => x.name))
        })
        const record = await prisma.backendChange.findFirst({ where: { projectId, kind: 'recovery', recoversId: changeId }, orderBy: { seq: 'desc' }, select: { id: true } })
        let to: ChangeStatus
        const backenly = info.mode === 'automatic' || info.mode === 'repair'
        if (restored) to = backenly ? 'recovered' : 'restored'
        else if (untouched && info.mode !== 'automatic' && info.from) to = info.from
        else to = 'manual_intervention_required'
        const released = await releaseRecovery(changeId, change.recoveryClaim, to, restored && record ? { recoveredById: record.id, recoveredAt: now } : {})
        await recordEvent(changeId, projectId, 'reconciled', { found: restored ? 'restored' : untouched ? 'not_restored' : 'neither', to })
        // Found restored, the platform's records of its tables follow the
        // schema as a confirmed restore's do: left alone, a table the restore
        // removed would still be declared, and declared-but-missing is what the
        // table repair re-creates. Whatever was found, the schema may have
        // changed, so every view of it is refreshed.
        if (released && restored) {
          await restorePlatformRecords(projectId, schema, change, live, record?.id ?? null)
          await supersedeRestoredIntents(projectId, change)
        }
        if (released) await refreshSchemaViews(projectId, tablesTouched(change.footprint))
        return to
      }

      // A change that never closed. Whatever it did is in the catalog now,
      // unless later changes landed after the lock was released, in which case
      // its effects can no longer be told apart from theirs.
      const later = await prisma.backendChange.count({ where: { projectId, seq: { gt: change.seq } } })
      const { diffCatalogs } = await import('./diff')
      // Outside the home region the record keeps the footprint from the
      // catalogs' structure, as it would have when the change closed; with no
      // definitions from the region to compare, it keeps none.
      const footprint = later > 0 || change.definitionsMissing
        ? null
        : change.catalogKey
          ? diffCatalogs(catalogStructure(change.checkpoint, change.catalogKey), catalogStructure(live, change.catalogKey))
          : diffCatalogs(change.checkpoint, live)
      const moved = await transition(changeId, [row.status as ChangeStatus], 'manual_intervention_required', {
        ...(footprint ? { footprint: footprint as unknown as Prisma.InputJsonValue } : {}),
        error: later === 0
          ? 'The process applying this change stopped before it finished.'
          : 'The process applying this change stopped before it finished, and later changes have landed since.',
        completedAt: now,
      })
      if (moved) {
        await recordEvent(changeId, projectId, 'reconciled', { found: 'interrupted', objects: footprint?.length ?? null })
        // Whatever it got through is in the catalog: every view of it is refreshed.
        await refreshSchemaViews(projectId, footprint ? tablesTouched(footprint) : [])
      }
      return moved ? 'manual_intervention_required' : null
    }, { waitMs: 2_000 })
  } catch (err) {
    if (err instanceof ChangeInProgressError) return null // someone is still working on it
    throw err
  }
}

/**
 * Changes a process stopped working on: a recovery whose lease ran out, or a
 * change still applying or verifying long after it began. reconcileChange
 * settles each; lib/changes/upkeep.ts finds the projects that have any.
 */
export function interruptedChangesWhere(now: Date): Prisma.BackendChangeWhereInput {
  return {
    OR: [
      { status: 'recovering', recoveryLeaseUntil: { lt: now } },
      { status: { in: ['applying', 'verifying'] }, createdAt: { lt: new Date(now.getTime() - RECOVERY_LEASE_MS) } },
    ],
  }
}

/** Every stale change in a project. Run by each region's scheduler (lib/changes/upkeep.ts). */
export async function reconcileChanges(projectId: string, now = new Date()): Promise<number> {
  const stale = await prisma.backendChange.findMany({
    where: { projectId, ...interruptedChangesWhere(now) },
    select: { id: true },
    take: 50,
  })
  let settled = 0
  for (const s of stale) if (await reconcileChange(projectId, s.id, now).catch(() => null)) settled++
  return settled
}

// ── After a verified recovery ────────────────────────────────────────────────

/**
 * The platform rows that describe tables follow the schema: a table the
 * restore brought back is registered again, one it moved aside is not, and
 * row-level-security metadata for every touched table is put back as it was.
 * Left alone they would disagree with the database, and the autonomy loop
 * treats disagreement as something to repair.
 */
async function restorePlatformRecords(
  projectId: string,
  schema: string,
  change: Pick<LoadedChange, 'id' | 'kind' | 'footprint' | 'checkpoint' | 'resultState'>,
  live: CatalogSnapshot,
  restoreId: string | null,
): Promise<void> {
  await generatedEndpointsFollow(projectId, change, live, restoreId)
  const platform = change.checkpoint.platform
  if (!platform) return
  const touched = new Set(tablesTouched(change.footprint))
  const registeredBefore = new Set(platform.registered)

  for (const name of touched) {
    const exists = !!live.tables[name]
    const row = await prisma.table.findFirst({ where: { projectId, name }, select: { id: true } })
    if (exists && registeredBefore.has(name) && !row) {
      await prisma.table.create({ data: { projectId, name, schema, description: 'Restored' } }).catch(() => {})
    } else if (!exists && row) {
      await prisma.table.delete({ where: { id: row.id } }).catch(() => {})
    }
  }

  await prisma.permissionPolicy.deleteMany({ where: { projectId, tableName: { in: [...touched] } } })
  const keep = platform.policies.filter((p) => live.tables[String(p.tableName)])
  if (keep.length > 0) {
    await prisma.permissionPolicy.createMany({
      data: keep.map((p) => ({
        ...(p as any),
        createdAt: new Date(String(p.createdAt)),
        updatedAt: new Date(String(p.updatedAt)),
      })),
      skipDuplicates: true,
    })
  }
}

/**
 * The functions Backenly generated for a table follow it as its registry row
 * does (lib/services/domain-endpoints.ts). Left behind, they were callable
 * routes over a table that was gone, and every description of the backend
 * still listed them.
 *
 * A table the restore removed takes its generated endpoints with it, and the
 * restore's own record keeps each row as it was; a drop does the same
 * (removeEndpointsOfDroppedTable). Undoing what removed them, a restore of the
 * drop or a reapply that undoes the restore, puts those rows back and only
 * those, exactly: one switched off stays off, rewritten code is kept, and one
 * the owner had deleted before is not invented.
 *
 * `change.resultState` is what the restore started from, since a later change
 * to the same tables refuses the restore. Best-effort, as the rest of the
 * platform's records are: the schema is already restored and verified.
 * Exported for its test.
 */
export async function generatedEndpointsFollow(
  projectId: string,
  change: Pick<LoadedChange, 'id' | 'kind' | 'footprint' | 'resultState'>,
  live: CatalogSnapshot,
  restoreId: string | null,
): Promise<void> {
  const touched = tablesTouched(change.footprint)
  const gone = touched.filter((t) => !live.tables[t])
  // Back: here now, not after the change being undone. That change's record
  // keeps the endpoints it removed with them, if it removed any.
  const back = touched.filter((t) => live.tables[t] && !change.resultState.tables[t])
  if (gone.length === 0 && back.length === 0) return
  try {
    const endpoints = await import('@/lib/services/domain-endpoints')
    // Removed only where the restore's record can keep them: a row removed with
    // nowhere to keep it could never be put back by undoing the restore.
    if (gone.length > 0 && !restoreId) {
      console.warn(`[Recovery] project=${projectId}: left the generated endpoints of ${gone.join(', ')}, with no restore record to keep them on`)
    } else if (gone.length > 0) {
      // Recorded in the removal's own transaction, exactly the rows removed, and
      // written directly: recordEvent swallows a failure, and a row whose copy
      // was not kept must not be removed.
      await endpoints.removeDomainEndpoints(projectId, gone, Object.keys(live.tables), async (functions, tx) => {
        await tx.backendChangeEvent.create({
          data: { changeId: restoreId!, projectId, type: 'generated_endpoints_removed', data: { functions } as unknown as Prisma.InputJsonValue },
        })
      })
    }
    if (back.length > 0) {
      const kept = await prisma.backendChangeEvent.findMany({
        where: { changeId: change.id, projectId, type: 'generated_endpoints_removed' },
        orderBy: { at: 'asc' },
        select: { data: true },
      })
      const rows = kept.flatMap((e) => ((e.data as { functions?: RemovedEndpoint[] } | null)?.functions ?? []))
      if (rows.length > 0) await endpoints.restoreDomainEndpoints(projectId, rows)
    }
  } catch (err) {
    console.warn(`[Recovery] project=${projectId}: generated endpoints were not brought in step:`, err instanceof Error ? err.message : err)
  }
}

/**
 * After a confirmed restore, the requests behind what it took away are
 * superseded, as a governed drop's are (lib/autonomy/intent-conformance.ts).
 * Left standing, the drift detector would report the column or table missing
 * and a proposal would offer to put it back. Only what the restored change
 * itself left and the restore removed: confirmed, the schema matches the
 * checkpoint, so that is what the change's result has and its checkpoint does
 * not. A request that was already unmet before the change stays as evidence.
 */
async function supersedeRestoredIntents(projectId: string, change: LoadedChange): Promise<void> {
  const { supersedeSchemaIntent } = await import('@/lib/autonomy/intent-conformance')
  for (const name of tablesTouched(change.footprint)) {
    const left = change.resultState.tables[name]
    if (!left) continue
    const back = change.checkpoint.tables[name]
    if (!back) {
      await supersedeSchemaIntent(projectId, { kind: 'drop_table', tableName: name })
      continue
    }
    const present = new Set(back.columns.map((c) => c.name))
    for (const column of left.columns) {
      if (!present.has(column.name)) await supersedeSchemaIntent(projectId, { kind: 'drop_column', tableName: name, columnName: column.name })
    }
  }
}

/**
 * How a change failed, as a person reads it: the check it failed, or the
 * statement it stopped at and why. Every automatic recovery used to say
 * "failed verification", so a merge that stopped at a statement read as one
 * that had applied and then failed a check, and the reason was nowhere
 * (production QA, 2026-11-09). For a project kept in another region the steps
 * carry no statement and the error is kept as the residency rules keep it.
 */
function whyItFailed(change: Pick<LoadedChange, 'status' | 'error' | 'steps' | 'verification'>): string {
  const flat = (s: string, max: number) => {
    const t = s.replace(/\s+/g, ' ').trim()
    return t.length > max ? `${t.slice(0, max - 1)}…` : t
  }
  // A reason's first sentence, without its full stop: what follows is advice
  // for the agent that made the change ("Find the offending rows with
  // run_query, …"), and the sentence goes on after it.
  const reason = (s: string) => flat(s.split('\n')[0].split(/(?<=[.!?])\s+(?=[A-Z])/)[0], 300).replace(/\.$/, '')
  // The finding, not the check's name, as the change history says it.
  const failing = change.verification?.checks?.find((c) => c.outcome === 'contradicted')
  if (failing) return `failed verification: ${reason(failing.detail)}`
  const stopped = change.steps?.find((s) => !s.ok)
  if (stopped?.summary) return `stopped at ${flat(stopped.statement, 200)}: ${reason(stopped.summary)}`
  if (change.error) return `stopped part-way: ${reason(change.error)}`
  return change.status === 'partially_applied' ? 'stopped part-way' : 'failed verification'
}

async function audit(projectId: string, userId: string | null, action: string, details: Record<string, unknown>) {
  await prisma.auditLog.create({
    data: { projectId, userId, action, type: 'schema', details: JSON.stringify({ ...details, at: new Date().toISOString() }), timestamp: new Date() },
  }).catch(() => {})
}

async function afterRecovery(projectId: string, change: LoadedChange, recoverySeq: number, opts: RecoveryOptions, reapply: boolean): Promise<void> {
  const tables = new Set(tablesTouched(change.footprint))

  // The REST API's schema cache, a new baseline (measured against the
  // pre-recovery snapshot, the schema reconciler would re-create what was just
  // restored) and the table caches (lib/changes/freshness.ts).
  await refreshSchemaViews(projectId, tables)
  await supersedeRestoredIntents(projectId, change)

  // The Autonomy page's activity feed and its "Rolled back" count read these.
  // A reapply undoes a restore: it is not counted as a rollback.
  const what = reapply ? 'CHANGE_REAPPLIED' : byBackenly(opts.mode) ? 'ROLLBACK_CHANGE_RECOVERED' : 'ROLLBACK_CHANGE_RESTORED'
  const sentence = reapply
    ? `Reapplied a change that had been restored (#${recoverySeq})`
    : opts.mode === 'automatic'
      ? `Recovered automatically: change #${change.seq} (${change.summary}) ${whyItFailed(change)}; the previous state is back and verified`
      : opts.mode === 'repair'
        ? `Undid its own repair: change #${change.seq} (${change.summary}) did not fix what it was meant to; the previous state is back and verified`
        : `Restored the state before change #${change.seq} (${change.summary}), verified`
  await audit(projectId, opts.actorUserId ?? null, what, { changeId: change.id, seq: change.seq, recoverySeq, tables: [...tables], summary: sentence })

  // Any other request to restore this change is answered now. Left pending, it
  // would sit in the approvals inbox asking for something already done, and
  // approving it later would find nothing to restore.
  if (!reapply) {
    const pending = await prisma.agentApprovalRequest
      .findMany({ where: { projectId, status: 'pending', tool: 'revert_schema_change' }, select: { id: true, toolArgs: true } })
      .catch(() => [] as Array<{ id: string; toolArgs: unknown }>)
    const ids = pending.filter((p) => restoreRequestChangeId(p.toolArgs) === change.id).map((p) => p.id)
    if (ids.length > 0) {
      const now = new Date()
      await prisma.agentApprovalRequest
        .updateMany({
          where: { id: { in: ids }, status: 'pending' },
          data: {
            status: 'executed',
            decidedBy: opts.actorUserId ?? null,
            decidedAt: now,
            executedAt: now,
            // Through another approval, or automatically: not from History.
            resultSummary: opts.mode === 'manual' ? `Already done from History: ${sentence}.` : `Already done: ${sentence}.`,
          },
        })
        .catch(() => {})
    }
  }

  await import('@/lib/operational-memory/ledger')
    .then(({ recordRollbackMemory }) =>
      recordRollbackMemory({
        projectId,
        actorId: opts.actorUserId ?? null,
        actorType: byBackenly(opts.mode) ? 'system' : 'user',
        summary: sentence,
        reason: opts.mode === 'automatic'
          ? 'Protected verification failed after the change.'
          : opts.mode === 'repair'
            ? "The repair's own check found it did not fix what it was meant to."
            : 'A person restored the previous state.',
        rollbackId: change.id,
      }),
    )
    .catch(() => {})
}

// ── Undoing a repair its own check rejected ──────────────────────────────────

/**
 * Backenly's repair loop made governed changes that passed protected
 * verification, then its own check found they did not fix what they were meant
 * to. They are restored here, newest first, through the ledger like any other
 * restore: lossless only, verified against their restore points, and recorded,
 * so the history says the repair was undone instead of showing it in effect.
 * This replaces the policy restore that ran beside the ledger
 * (lib/autonomy/maintenance/primitives/recovery-restore-policies.ts), which
 * remains only for a repair that recorded no change.
 *
 * `verified`: everything it changed is back. `not_needed`: the ledger had
 * already put it back (a repair that failed part-way is recovered when it
 * closes). Anything else stops at the first change that could not be restored
 * and says why; a person decides from the finding.
 */
export async function recoverRejectedRepair(
  projectId: string,
  changeIds: string[],
): Promise<{ status: 'verified' | 'not_needed' | 'blocked_stale' | 'failed'; message: string }> {
  const restored: number[] = []
  for (const id of changeIds) {
    const out = await recoverChange(projectId, id, { mode: 'repair' })
    if (out.ok) {
      restored.push((await prisma.backendChange.findUnique({ where: { id }, select: { seq: true } }))?.seq ?? 0)
      continue
    }
    const failed = out as Extract<RecoveryOutcome, { ok: false }>
    if (failed.code === 'NOT_AVAILABLE' && ['recovered', 'restored', 'failed'].includes(failed.status)) continue
    const done = restored.length > 0 ? ` The state before ${restored.map((n) => `#${n}`).join(', ')} is back.` : ''
    return { status: failed.code === 'CONFLICT' ? 'blocked_stale' : 'failed', message: `${failed.error}${done}` }
  }
  return restored.length > 0
    ? { status: 'verified', message: `Restored the state before ${restored.map((n) => `#${n}`).join(', ')} through the change history, verified.` }
    : { status: 'not_needed', message: 'The change history had already put it back.' }
}

// ── Keeping a change ─────────────────────────────────────────────────────────

/**
 * A person decides to keep a change as it is after it failed its checks.
 *
 * The other half of "a person decides": without it a declined recovery would
 * read as waiting forever, and a change needing attention would keep automatic
 * recovery paused for the whole project. The change stays in effect, its failed
 * checks stay on record, and it can still be restored later.
 *
 * Only from awaiting_approval or manual_intervention_required, and only by a
 * person: an automatic path never keeps a failed change. Compare-and-set, so a
 * keep racing a restore leaves exactly one of them done.
 */
export async function keepChange(
  projectId: string,
  changeId: string,
  actorUserId: string,
  opts: { via?: 'console' | 'approval' } = {},
): Promise<{ ok: true; changeId: string; status: 'kept' } | { ok: false; code: 'NOT_FOUND' | 'NOT_PENDING'; error: string; status?: string }> {
  const change = await prisma.backendChange.findFirst({
    where: { id: changeId, projectId, kind: 'change' },
    select: { id: true, seq: true, status: true, summary: true, title: true },
  })
  if (!change) return { ok: false, code: 'NOT_FOUND', error: 'Change not found.' }
  const moved = await transition(change.id, ['awaiting_approval', 'manual_intervention_required'], 'kept')
  if (!moved) {
    const now = await prisma.backendChange.findUnique({ where: { id: change.id }, select: { status: true } })
    return { ok: false, code: 'NOT_PENDING', error: 'This change is not waiting for a decision.', status: now?.status ?? change.status }
  }
  await recordEvent(change.id, projectId, 'kept', {
    from: change.status,
    authorizedBy: { kind: 'user', userId: actorUserId, source: opts.via === 'approval' ? 'explicit_approval' : 'dashboard' },
  })
  const summary = changeLabel(change)
  await audit(projectId, actorUserId, 'CHANGE_KEPT', { changeId: change.id, seq: change.seq, summary: `Kept change #${change.seq} as it is after it failed its checks: ${summary}` })

  // Its pending restore requests are answered: the person decided.
  if (opts.via !== 'approval') {
    const pending = await prisma.agentApprovalRequest
      .findMany({ where: { projectId, status: 'pending', tool: 'revert_schema_change' }, select: { id: true, toolArgs: true } })
      .catch(() => [] as Array<{ id: string; toolArgs: unknown }>)
    const ids = pending.filter((p) => restoreRequestChangeId(p.toolArgs) === change.id).map((p) => p.id)
    if (ids.length > 0) {
      await prisma.agentApprovalRequest
        .updateMany({
          where: { id: { in: ids }, status: 'pending' },
          data: { status: 'rejected', decidedBy: actorUserId, decidedAt: new Date(), resultSummary: 'Declined: the change was kept as it is.' },
        })
        .catch(() => {})
    }
  }
  return { ok: true, changeId: change.id, status: 'kept' }
}

// ── An agent's request ───────────────────────────────────────────────────────

/** The exact call a restore approval runs: the change, and what Backenly measured. */
export interface RestoreRequestArgs {
  changeId: string
  acknowledged: AcknowledgedImpact
  /** Set when Backenly itself asked, recovering a change that failed verification. */
  origin?: 'backenly'
}

/**
 * A restore request as a person is asked to approve it. Only Backenly's own
 * code builds one, from its own measurement: describeRestoreRequest below, or
 * a recovery escalating what it measured. Never from an agent's arguments.
 */
export interface RestoreRequest {
  target: string
  rowCount: number | null
  toolArgs: RestoreRequestArgs
}

/** Agents' restore proofs per project per minute, in this process (describeRestoreRequest). */
export const AGENT_PROOFS_PER_MINUTE = 6
const agentProofs = new Map<string, number[]>()

function agentProofAllowed(projectId: string): boolean {
  const now = Date.now()
  const recent = (agentProofs.get(projectId) ?? []).filter((t) => now - t < 60_000)
  const allowed = recent.length < AGENT_PROOFS_PER_MINUTE
  if (allowed) recent.push(now)
  agentProofs.set(projectId, recent)
  return allowed
}

/**
 * What an agent's request to restore a change will ask a person to approve,
 * proven now: an impossible request is answered at once instead of parked for
 * a person to approve into a failure, and the approval carries the impact
 * Backenly measured, never anything the agent sent.
 */
export async function describeRestoreRequest(
  projectId: string,
  changeId: string,
): Promise<({ ok: true } & RestoreRequest) | { ok: false; status: number; code: string; error: string }> {
  if (!changeId) return { ok: false, status: 400, code: 'CHANGE_ID_REQUIRED', error: 'revert_change needs { changeId }.' }
  // Proving a restore locks the tables it touches for as long as the proof
  // runs, so a project takes only so many proofs a minute from its agents.
  // Requests are not merged: each door's request is its own decision, beside
  // Backenly's own for the same change.
  if (!agentProofAllowed(projectId)) {
    return {
      ok: false,
      status: 429,
      code: 'RESTORE_REQUESTS_THROTTLED',
      error: `This project takes ${AGENT_PROOFS_PER_MINUTE} restore requests a minute from its agents, because checking each one locks the tables it touches. Try again in a minute.`,
    }
  }
  let preview: RecoveryPreview | null
  try {
    preview = await previewRecovery(projectId, changeId)
  } catch (err) {
    if (err instanceof ChangeInProgressError) return { ok: false, status: 409, code: 'CHANGE_IN_PROGRESS', error: err.message }
    throw err
  }
  if (!preview) return { ok: false, status: 404, code: 'CHANGE_NOT_FOUND', error: `No change ${changeId} on this project.` }
  if (preview.safety === 'unavailable' || preview.safety === 'blocked') {
    return {
      ok: false,
      status: 409,
      code: preview.safety === 'unavailable' ? 'RESTORE_NOT_AVAILABLE' : 'RESTORE_BLOCKED',
      error: `The state before change #${preview.seq} cannot be restored: ${preview.reason ?? 'it is not available'}`,
    }
  }
  const affected = preview.impact?.items.filter((i) => i.needsApproval) ?? []
  const rows = affected.reduce((n, i) => n + i.count, 0)
  const back = describeBroughtBack(preview.broughtBack)
  return {
    ok: true,
    target:
      `Restore the state before change #${preview.seq}: ${preview.summary}.` +
      (back ? ` It brings back ${back}.` : '') +
      (affected.length > 0 ? ` ${affected.map((i) => i.detail).join(' ')}` : ' No data written since would be affected.'),
    rowCount: affected.length > 0 ? rows : null,
    toolArgs: { changeId: preview.changeId, acknowledged: preview.acknowledgement ?? {} },
  }
}

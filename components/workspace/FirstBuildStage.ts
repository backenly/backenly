/**
 * Overview's first build, as rules: which row is current for the signals the
 * server has given, when the agent counts as connected, and how often each
 * signal is asked for. Pure, so every combination is tested without a page
 * (tests/unit/first-build-stage.spec.ts). The page is FirstBuild.tsx; the
 * reads are lib/hooks/useFirstBuildSignals.ts.
 *
 *   ✓ Create the project      always done: the page exists because it was made
 *   ◐ Connect your agent      until the agent's first real call
 *   ○ Ask it to build         its branch, then the merge it asks for
 *   ○ Approve the merge       hidden where there are no branches
 *
 * Every row advances on a server signal, never on a button (decisions D8-D13,
 * 2026-12-02). The signals:
 *   GET /mcp/status            connected, lastSeenAt (useAgentConnection)
 *   GET /mcp/usage recent[]    the agent's own tool calls, newest first
 *   GET /branches              preview branches (404 CLOUD_ONLY_FEATURE self-hosted)
 *   GET /agent-approvals       the agent's merge request (tool merge_branch)
 *   GET /state hasContent      something built on production (direct builds)
 *   GET /first-build           whether the first build may go live without a
 *                              merge, and whether it has (lib/branches/first-build.ts)
 */

// ── Shapes ────────────────────────────────────────────────────────────────────

/** One of the agent's tool calls (GET /mcp/usage recent[]). Rows without a tool are not tool calls. */
export interface UsageCall {
  id: string
  tool: string
  timestamp: string
}

/** A preview branch as GET /branches lists it. */
export interface BranchLite {
  id: string
  name: string
  status: 'active' | 'merged' | 'discarded' | string
  createdAt: string
  mergedAt: string | null
}

/** An agent request as GET /agent-approvals lists it. */
export interface ApprovalLite {
  id: string
  status: string
  tool: string
  target: string
  createdAt: string
  expiresAt?: string
  executedAt?: string | null
  resultSummary?: string | null
}

/**
 * How the agent's tables reach production.
 *   branch  protected production (Cloud): a preview branch, then a merge a person approves
 *   first   protected production, and a person let this first build go live: one
 *           migration onto the empty project, then `branch` like any other
 *   direct  self-hosted, or protection off: straight onto the project
 */
export type BuildMode = 'branch' | 'first' | 'direct'

/** GET /first-build's answer (lib/branches/first-build.ts FirstBuildState). */
export type FirstBuildGrantState = 'unavailable' | 'offered' | 'authorized' | 'building' | 'done'

/** The mode a project builds in, from what it is and whether its first build was let through. */
export function buildModeOf(base: 'branch' | 'direct', grant: FirstBuildGrantState | null): BuildMode {
  if (base === 'direct') return 'direct'
  return grant === 'authorized' || grant === 'building' || grant === 'done' ? 'first' : 'branch'
}

export type StageId = 'connect' | 'build' | 'approve' | 'end'

/**
 * A row's state, drawn as a StatusGlyph shape (D11): done ✓ zinc, current ◐
 * white, waiting on you ◆ white, not yet ○ zinc. `blocked` is a not-yet row
 * the person cannot move (below ADMIN), `hidden` a row this build has no use
 * for (Approve without branches).
 */
export type RowState = 'done' | 'current' | 'waiting' | 'upcoming' | 'blocked' | 'hidden'

export type RowId = 'create' | 'connect' | 'build' | 'approve'

/** Where the merge stands. */
export type MergeState = 'none' | 'pending' | 'expired' | 'failed' | 'merged'

export interface StageInput {
  mode: BuildMode
  /** Owner or admin (or a role that could not be read): may make keys and approve. */
  mayConnect: boolean
  /** agentConnected(), below. */
  connected: boolean
  /** GET /state: something is built on production. */
  hasContent: boolean
  /** GET /first-build, read where production is protected. */
  grant?: FirstBuildGrantState | null
  branches: readonly BranchLite[] | null
  approvals: readonly ApprovalLite[] | null
  /** The merge was approved on this page and ran. */
  mergeRan: boolean
}

export interface StagePlan {
  current: StageId
  rows: Record<RowId, RowState>
  /** The branch the agent builds on: the one its merge request names, else the newest active one. */
  branch: BranchLite | null
  merge: { state: MergeState; ask: ApprovalLite | null }
  /** The agent's other requests still waiting, listed under the merge. */
  others: ApprovalLite[]
}

// ── Connected ─────────────────────────────────────────────────────────────────

/**
 * This page's own Test connection, which stamps the key as used (FACTS: the
 * test alone marks the agent connected).
 *   none      no test passed on this page
 *   awaiting  a test passed; `before` is the lastSeenAt read before it, so the
 *             first later stamp is the test's own
 *   stamped   `at` is the test's stamp: only a later one is the agent
 */
export type TestStamp = { phase: 'none' } | { phase: 'awaiting'; before: string | null } | { phase: 'stamped'; at: string }

const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN)
const later = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const x = ms(a)
  const y = ms(b)
  return Number.isFinite(x) && (!Number.isFinite(y) || x > y)
}

/** The test's stamp, once a status read shows one later than what was read before the test. */
export function stampTest(test: TestStamp, lastSeenAt: string | null): TestStamp {
  if (test.phase !== 'awaiting' || !lastSeenAt) return test
  return later(lastSeenAt, test.before) ? { phase: 'stamped', at: lastSeenAt } : test
}

/**
 * The agent is connected (D9): it made a real tool call (a recent[] row), or
 * the server says connected and that is not this page's own test. Without a
 * test on this page, mcp/status's connected is the agent (or its host's
 * handshake). After one, only a lastSeenAt later than the test's own stamp is.
 */
export function agentConnected(
  status: { connected: boolean; lastSeenAt: string | null },
  firstCall: UsageCall | null,
  test: TestStamp,
): boolean {
  if (firstCall) return true
  if (!status.connected) return false
  if (test.phase === 'none') return true
  if (test.phase === 'awaiting') return false
  return later(status.lastSeenAt, test.at)
}

/** The agent's tool calls in a /mcp/usage answer, newest first, without the rows that are not tool calls. */
export function toolCalls(recent: unknown): UsageCall[] {
  if (!Array.isArray(recent)) return []
  const out: UsageCall[] = []
  for (const r of recent as Array<Record<string, unknown>>) {
    if (!r || typeof r.tool !== 'string' || !r.tool) continue
    const timestamp = typeof r.timestamp === 'string' ? r.timestamp : null
    if (!timestamp || !Number.isFinite(Date.parse(timestamp))) continue
    out.push({ id: typeof r.id === 'string' ? r.id : `${r.tool}@${timestamp}`, tool: r.tool, timestamp })
  }
  return out.sort((a, b) => ms(b.timestamp) - ms(a.timestamp))
}

/** The earliest call in a read: the first call, once known it is kept. */
export function firstOf(calls: readonly UsageCall[]): UsageCall | null {
  return calls.length ? calls[calls.length - 1] : null
}

/** The latest calls after the first, oldest first (the newest is appended at the end), at most `max`. */
export function latestCalls(calls: readonly UsageCall[], first: UsageCall | null, max = 3): UsageCall[] {
  return calls.filter((c) => c.id !== first?.id).slice(0, max).reverse()
}

// ── Stage ─────────────────────────────────────────────────────────────────────

const newest = <T extends { createdAt: string }>(list: readonly T[]): T[] => [...list].sort((a, b) => ms(b.createdAt) - ms(a.createdAt))

/** The branch a merge request names (lib/branches/merge-request.ts: `Merge preview branch "x" into production`). */
export function askedBranch(target: string | null | undefined): string | null {
  if (!target) return null
  const m = /preview branch\s+["“`']([a-z0-9][a-z0-9_-]*)["”`']/i.exec(target)
  return m ? m[1] : null
}

export function firstBuildStage(input: StageInput): StagePlan {
  const branches = input.branches ?? []
  const approvals = input.approvals ?? []
  const merges = newest(approvals.filter((a) => a.tool === 'merge_branch'))
  const pending = merges.find((a) => a.status === 'pending') ?? null
  const last = merges[0] ?? null
  const mergedBranch = branches.find((b) => b.status === 'merged') ?? null
  const asked = askedBranch(pending?.target ?? last?.target)
  const active = newest(branches.filter((b) => b.status === 'active'))
  const branch = (asked ? branches.find((b) => b.name === asked) : null) ?? active[0] ?? mergedBranch
  const others = newest(approvals.filter((a) => a.status === 'pending' && a.id !== pending?.id))

  if (input.mode !== 'branch') {
    // A first build is over when its migration is, not at the first thing on production: sign-in may be on before any table.
    const ended = input.mode === 'first' ? input.grant === 'done' : input.hasContent
    const evidence = ended || (input.mode === 'first' && input.grant === 'building')
    const current: StageId = ended ? 'end' : input.connected || evidence || !input.mayConnect ? 'build' : 'connect'
    return {
      current,
      rows: {
        create: 'done',
        connect: current === 'connect' ? 'current' : input.connected || evidence ? 'done' : 'blocked',
        build: current === 'build' ? 'current' : current === 'end' ? 'done' : 'upcoming',
        approve: 'hidden',
      },
      branch: null,
      merge: { state: 'none', ask: null },
      others,
    }
  }

  const merged = input.mergeRan || !!mergedBranch || last?.status === 'executed'
  const mergeState: MergeState = merged
    ? 'merged'
    : pending
      ? 'pending'
      : last?.status === 'expired'
        ? 'expired'
        : last?.status === 'failed'
          ? 'failed'
          : 'none'
  const evidence = !!branch || mergeState !== 'none'
  const current: StageId =
    mergeState === 'merged'
      ? 'end'
      : mergeState !== 'none'
        ? 'approve'
        : input.connected || evidence || !input.mayConnect
          ? 'build'
          : 'connect'
  return {
    current,
    rows: {
      create: 'done',
      connect: current === 'connect' ? 'current' : input.connected || evidence ? 'done' : 'blocked',
      build: current === 'build' ? 'current' : current === 'connect' ? 'upcoming' : 'done',
      // ◆ only for someone who can approve: below ADMIN it waits on someone else.
      approve: current === 'approve' ? (mergeState === 'pending' && input.mayConnect ? 'waiting' : 'current') : current === 'end' ? 'done' : 'upcoming',
    },
    branch,
    merge: { state: mergeState, ask: pending ?? (mergeState === 'none' ? null : last) },
    others,
  }
}

/** The row that is open: only the current one (D11). Null at the end. */
export function openRow(current: StageId): RowId | null {
  return current === 'end' ? null : current
}

// ── Holding the page (D12) ────────────────────────────────────────────────────

/**
 * Which Overview shows. Once the setup has rendered in this visit, a
 * `hasContent` flip alone (auth on main sets it before the merge) does not
 * swap it for the live summary: Done does, or the next load. A project built
 * at first load shows the summary, as before.
 */
export function overviewView(input: {
  /** /state answered. */
  ready: boolean
  hasContent: boolean | null
  /** The setup rendered earlier in this visit. */
  setupSeen: boolean
  /** The first build reached its end block. */
  ended: boolean
  /** The person pressed Done. */
  done: boolean
}): { setup: boolean; home: boolean } {
  if (!input.ready || input.hasContent === null) return { setup: false, home: false }
  if (input.done) return { setup: false, home: true }
  const setup = input.hasContent === false || input.setupSeen
  // The end block sits above the live Overview (D13).
  return { setup, home: !setup || input.ended }
}

// ── The loop (round3 R9) ──────────────────────────────────────────────────────

/**
 * The self-healing loop's state on a new project's Overview, from the server:
 *   idle      nothing live, so the loop does not watch the project yet
 *             (lib/projects/backend-presence.ts): the approved words, still
 *   starting  something is live (the merge ran, or /state hasContent), no pass yet
 *   running   /health has a lastReconciledAt: the real numbers and passes
 */
export type LoopPhase = 'idle' | 'starting' | 'running'

export function loopPhase(live: boolean, lastPassAt: string | null | undefined): LoopPhase {
  if (lastPassAt) return 'running'
  return live ? 'starting' : 'idle'
}

// ── Polling (D10) ─────────────────────────────────────────────────────────────

export const FAST_MS = 5_000
export const SLOW_MS = 15_000
/** Fast reads for the first two minutes of a watch, slow after. */
export const STEP_DOWN_AFTER_MS = 2 * 60_000
/** The status watch ends here: "Stopped checking after 10 minutes." */
export const WATCH_FOR_MS = 10 * 60_000
/** "No call yet…" with Check again. */
export const NO_CALL_HELP_AFTER_MS = 3 * 60_000
/** "Nothing yet. If your agent asked you a question…" */
export const NO_BRANCH_HELP_AFTER_MS = 10 * 60_000
export const USAGE_EVERY_MS = 15_000
/** After the merge, the History row is read again for this long. */
export const CHANGES_FOR_MS = 3 * 60_000
/** No more than this many requests start in any window. */
export const MAX_REQUESTS = 2
export const REQUEST_WINDOW_MS = 5_000

/** The wait before the next mcp/status read, `elapsed` into the watch; null once the watch has ended. */
export function statusDelay(elapsed: number): number | null {
  if (elapsed >= WATCH_FOR_MS) return null
  return elapsed < STEP_DOWN_AFTER_MS ? FAST_MS : SLOW_MS
}

/** The wait before the next /branches + /agent-approvals read: 5 s, then 15 s after two minutes, until the merge. */
export function buildDelay(elapsed: number): number {
  return elapsed < STEP_DOWN_AFTER_MS ? FAST_MS : SLOW_MS
}

/** The wait before the next /changes?limit=1 read after the merge; null after three minutes. */
export function changesDelay(elapsed: number): number | null {
  return elapsed + SLOW_MS > CHANGES_FOR_MS ? null : SLOW_MS
}

/** The wait before the next /health read once something is live: 15 s until the loop's first pass, then 30 s. */
export function healthDelay(passed: boolean): number {
  return passed ? 2 * SLOW_MS : SLOW_MS
}

/** When the next request may start, given when the recent ones started: at most MAX_REQUESTS per window. */
export function nextStart(starts: readonly number[], now: number, max = MAX_REQUESTS, windowMs = REQUEST_WINDOW_MS): number {
  const recent = starts.filter((t) => now - t < windowMs).sort((a, b) => a - b)
  if (recent.length < max) return now
  return recent[recent.length - max] + windowMs
}

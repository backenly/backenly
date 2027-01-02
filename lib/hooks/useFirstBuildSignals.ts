'use client'

/**
 * useFirstBuildSignals: what Overview's first build reads from the server, on
 * the schedule decision D10 sets (2026-12-02), and the stage those answers put
 * the project in (components/workspace/FirstBuildStage.ts).
 *
 *   mcp/status         from a key made here, or one made earlier: every 5 s,
 *                      every 15 s after two minutes, stopped at ten
 *                      ("Stopped checking after 10 minutes." + Check again).
 *                      Through useAgentConnection's store, so the top bar and
 *                      the sidebar move with it.
 *   mcp/usage          once when the agent connects, then every 15 s while it
 *                      builds: the agent's own tool calls (5 queries a read).
 *   branches +         while it builds and until the merge is recorded: every
 *   agent-approvals    5 s, every 15 s after two minutes.
 *   changes?limit=1    once at the merge, then every 15 s for three minutes:
 *                      the first History row.
 *   health             once something is live (the merge, or /state's
 *                      hasContent): every 15 s until the loop's first pass,
 *                      then every 30 s, joining the inbox count's own read.
 *   mcp/keys           once, for a key made on an earlier visit.
 *   branches/[id]      once, for the tables the merge adds.
 *   first-build        once, then while a first build a person let through is
 *                      being made: every 5 s, every 15 s after two minutes.
 *   protection         once, only if something lands on production before a
 *                      merge (auth on main mid-build, or protection off).
 *
 * Never /build-status. No read starts while the tab is hidden (a due read
 * waits for the tab to come back), no more than two start in any 5 s, and
 * every read in flight is aborted when the page goes.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import { sharedRead } from '@/lib/client/shared-read'
import { readAgentConnection, refreshAgentConnection, useAgentConnection } from '@/lib/hooks/useAgentConnection'
import type { ChangeSummary } from '@/lib/changes/history'
import type { AgentApproval } from '@/components/ReviewQueuePanel'
import type { HealthData } from '@/components/workspace/WorkspaceHome'
import {
  NO_BRANCH_HELP_AFTER_MS,
  NO_CALL_HELP_AFTER_MS,
  USAGE_EVERY_MS,
  healthDelay,
  agentConnected,
  buildDelay,
  buildModeOf,
  changesDelay,
  firstBuildStage,
  firstOf,
  latestCalls,
  nextStart,
  stampTest,
  statusDelay,
  toolCalls,
  type BranchLite,
  type BuildMode,
  type FirstBuildGrantState,
  type StagePlan,
  type TestStamp,
  type UsageCall,
} from '@/components/workspace/FirstBuildStage'

// ── Waiting, politely ─────────────────────────────────────────────────────────

const ABORTED = new Error('aborted')

/** A pause that ends early on a kick (Check again, a decision made here) and throws on abort. */
function pause(ms: number, signal: AbortSignal, kick?: EventTarget): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(ABORTED)
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      kick?.removeEventListener('kick', done)
      resolve()
    }
    const onAbort = () => {
      clearTimeout(timer)
      kick?.removeEventListener('kick', done)
      reject(ABORTED)
    }
    const timer = setTimeout(done, Math.max(0, ms))
    signal.addEventListener('abort', onAbort, { once: true })
    kick?.addEventListener('kick', done, { once: true })
  })
}

/** Resolves when the tab is in view. */
function inView(signal: AbortSignal): Promise<void> {
  if (typeof document === 'undefined' || !document.hidden) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      document.removeEventListener('visibilitychange', onChange)
      signal.removeEventListener('abort', onAbort)
    }
    const onChange = () => {
      if (!document.hidden) {
        cleanup()
        resolve()
      }
    }
    const onAbort = () => {
      cleanup()
      reject(ABORTED)
    }
    document.addEventListener('visibilitychange', onChange)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Waits for the tab to be in view and for a free place in the request window, then takes it. */
async function slot(starts: number[], signal: AbortSignal): Promise<void> {
  for (;;) {
    await inView(signal)
    if (signal.aborted) throw ABORTED
    const now = Date.now()
    const at = nextStart(starts, now)
    if (at <= now) {
      starts.push(now)
      while (starts.length > 8) starts.shift()
      return
    }
    await pause(at - now, signal)
  }
}

interface Read<T> {
  ok: boolean
  status: number
  data: T | null
}

async function readJson<T>(url: string, signal: AbortSignal): Promise<Read<T>> {
  const res = await fetch(url, { credentials: 'include', cache: 'no-store', signal })
  let data: T | null = null
  try {
    data = (await res.json()) as T
  } catch {
    data = null
  }
  return { ok: res.ok, status: res.status, data }
}

/** How far a server stamp may run behind this page's clock and still count as after a moment it saw. */
const PASS_SLACK_MS = 5_000

const cloudOnly = (r: Read<{ code?: unknown }>) => r.status === 404 && r.data?.code === 'CLOUD_ONLY_FEATURE'

// ── The hook ──────────────────────────────────────────────────────────────────

export interface EarlierKey {
  label: string
  createdAt: string
}

export interface FirstBuildSignals {
  /** Enough is known to draw the rows. */
  ready: boolean
  mode: BuildMode
  plan: StagePlan
  connected: boolean
  /** The agent's name, as its key or client calls it, or null. */
  agentLabel: string | null
  lastSeenAt: string | null
  /** The status watch: when it last asked, whether it has run three minutes without a call, whether it stopped. */
  watch: { on: boolean; checkedAt: number | null; help: boolean; stopped: boolean }
  /** A key was made on this page, or one made earlier is unused: there is a first call to wait for. */
  hasKey: boolean
  /** The key made on this page: whose first call is awaited (null for "your agent"). */
  keyLabel: string | null
  earlierKey: EarlierKey | null
  firstCall: UsageCall | null
  latest: UsageCall[]
  /** Ten minutes of building with no branch. */
  noBranchHelp: boolean
  /** Whether the first build may go live without a merge; null until read, and where production is not protected. */
  grant: FirstBuildGrantState | null
  /** Say yes to it, or take the yes back. Resolves to what went wrong, or null. */
  allowFirstBuild: (allowed: boolean) => Promise<string | null>
  /** The tables the agent's branch adds, read once when it asks for the merge, or its first build made. Null until read. */
  branchTables: string[] | null
  approvals: AgentApproval[]
  /** When the merge ran, from whichever signal said so first. */
  mergedAt: string | null
  /** The first History row after the merge (or the direct build). */
  change: ChangeSummary | null
  changeRead: boolean
  /** Something is live: built on production (/state), or the merge is recorded. The loop watches from here. */
  live: boolean
  /** GET /health, read once something is live (the loop's numbers and its last pass). Null before. */
  health: HealthData | null
  /** The loop's last real pass (GET /health lastReconciledAt), null before the first. */
  lastPassAt: string | null
  /** The loop's first pass, when this page saw it happen (null before it, or when it had passed before the page drew). */
  firstPassAt: string | null
  keyMade: (label: string | null) => void
  testPassed: () => void
  checkAgain: () => void
  mergeRan: () => void
  /** Read the agent's requests again now (after a decision made here). */
  reloadRequests: () => void
}

export function useFirstBuildSignals(
  projectId: string,
  opts: { mayConnect: boolean; roleKnown: boolean; hasContent: boolean },
): FirstBuildSignals {
  const { mayConnect, roleKnown, hasContent } = opts
  const agent = useAgentConnection(projectId)
  const starts = useRef<number[]>([])
  // Cuts the requests' wait short after a decision made here.
  const [kick] = useState(() => new EventTarget())

  // Cloud protects production by default (FACTS §1); self-hosted has no branches.
  const [mode, setMode] = useState<'branch' | 'direct'>(CLOUD_CONTROL_PLANE ? 'branch' : 'direct')
  const [grant, setGrant] = useState<FirstBuildGrantState | null>(null)
  const [grantRead, setGrantRead] = useState(!CLOUD_CONTROL_PLANE)
  const [protectionRead, setProtectionRead] = useState(false)
  const [requestsRead, setRequestsRead] = useState(false)
  const [keyLabel, setKeyLabel] = useState<string | null>(null)
  const [keyMadeAt, setKeyMadeAt] = useState<number | null>(null)
  const [earlierKey, setEarlierKey] = useState<EarlierKey | null>(null)
  const [keysRead, setKeysRead] = useState(false)
  const [test, setTest] = useState<TestStamp>({ phase: 'none' })
  const [watchEpoch, setWatchEpoch] = useState(0)
  const [checkedAt, setCheckedAt] = useState<number | null>(null)
  const [help, setHelp] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [calls, setCalls] = useState<UsageCall[]>([])
  const [firstCall, setFirstCall] = useState<UsageCall | null>(null)
  const [branches, setBranches] = useState<BranchLite[] | null>(null)
  const [approvals, setApprovals] = useState<AgentApproval[] | null>(null)
  const [noBranchHelp, setNoBranchHelp] = useState(false)
  const [branchTables, setBranchTables] = useState<string[] | null>(null)
  const [mergeRanAt, setMergeRanAt] = useState<string | null>(null)
  const [change, setChange] = useState<ChangeSummary | null>(null)
  const [changeRead, setChangeRead] = useState(false)
  const [health, setHealth] = useState<HealthData | null>(null)
  const [firstPassAt, setFirstPassAt] = useState<string | null>(null)

  // The test's own stamp is the first lastSeenAt after it (stampTest).
  const stamped = stampTest(test, agent.lastSeenAt)
  if (stamped !== test) setTest(stamped)

  const connected = agentConnected({ connected: agent.connected, lastSeenAt: agent.lastSeenAt }, firstCall, test)
  const buildMode: BuildMode = buildModeOf(mode, grant)
  const plan = useMemo(
    () =>
      firstBuildStage({
        mode: buildMode,
        mayConnect,
        connected,
        hasContent,
        grant,
        branches,
        approvals,
        mergeRan: mergeRanAt !== null,
      }),
    [buildMode, mayConnect, connected, hasContent, grant, branches, approvals, mergeRanAt],
  )
  const current = plan.current

  // ── May the first build go live without a merge, and has it ────────────────
  const readGrant = useCallback(
    async (signal: AbortSignal) => {
      await slot(starts.current, signal)
      const r = await readJson<{ state?: FirstBuildGrantState; tables?: string[]; code?: string }>(`/api/projects/${projectId}/first-build`, signal)
      if (signal.aborted) return
      if (r.ok && r.data?.state) {
        setGrant(r.data.state)
        if (r.data.state === 'done') setBranchTables(Array.isArray(r.data.tables) ? r.data.tables : [])
      }
      setGrantRead(true)
    },
    [projectId],
  )

  useEffect(() => {
    if (!CLOUD_CONTROL_PLANE || !roleKnown) return
    const ac = new AbortController()
    readGrant(ac.signal).catch(() => {
      // Not read is not a no: the build is followed as a branch, which is right either way.
      if (!ac.signal.aborted) setGrantRead(true)
    })
    return () => ac.abort()
  }, [roleKnown, readGrant])

  const followFirst = buildMode === 'first' && current === 'build'
  useEffect(() => {
    if (!followFirst) return
    const ac = new AbortController()
    ;(async () => {
      const started = Date.now()
      for (;;) {
        await readGrant(ac.signal)
        await pause(buildDelay(Date.now() - started), ac.signal, kick)
      }
    })().catch(() => {})
    return () => ac.abort()
  }, [followFirst, readGrant, kick])

  const allowFirstBuild = useCallback(
    async (allowed: boolean): Promise<string | null> => {
      try {
        const res = await fetch(`/api/projects/${projectId}/first-build`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ authorized: allowed }),
        })
        const body = (await res.json().catch(() => null)) as { state?: FirstBuildGrantState; error?: string } | null
        if (body?.state) setGrant(body.state)
        return res.ok ? null : body?.error ?? 'That could not be saved. Try again.'
      } catch {
        return 'Backenly could not be reached. Check your connection and try again.'
      }
    },
    [projectId],
  )

  // ── Once, and only if it matters: is production protected ──────────────────
  // Something is built on production before any merge. That is either auth
  // enabled on main mid-build (protected: keep following the branch) or an
  // agent building straight onto an unprotected project (its end).
  const askProtection = buildMode === 'branch' && hasContent && current !== 'end' && !protectionRead
  useEffect(() => {
    if (!askProtection) return
    const ac = new AbortController()
    ;(async () => {
      await slot(starts.current, ac.signal)
      const r = await readJson<{ success?: boolean; protectedProduction?: boolean; code?: string }>(`/api/projects/${projectId}/protection`, ac.signal)
      if (ac.signal.aborted) return
      if (cloudOnly(r) || (r.ok && r.data?.protectedProduction === false)) setMode('direct')
      setProtectionRead(true)
    })().catch(() => {})
    return () => ac.abort()
  }, [askProtection, projectId])

  // ── Once: a key from an earlier visit ──────────────────────────────────────
  const askKeys = mayConnect && roleKnown && agent.status === 'disconnected' && !keysRead && keyLabel === null
  useEffect(() => {
    if (!askKeys) return
    const ac = new AbortController()
    ;(async () => {
      await slot(starts.current, ac.signal)
      const r = await readJson<{ keys?: Array<{ label?: string | null; name?: string; createdAt?: string; lastUsed?: string | null; expiresAt?: string | null }> }>(
        `/api/projects/${projectId}/mcp/keys`,
        ac.signal,
      )
      setKeysRead(true)
      const now = Date.now()
      // Newest first. A key that was used would have connected this person; one made and never used is the one shown once.
      const unused = (r.ok && Array.isArray(r.data?.keys) ? r.data!.keys! : []).find(
        (k) => !k.lastUsed && typeof k.createdAt === 'string' && (!k.expiresAt || Date.parse(k.expiresAt) > now),
      )
      if (unused) setEarlierKey({ label: unused.label || unused.name || 'your agent', createdAt: unused.createdAt! })
    })().catch(() => {
      if (!ac.signal.aborted) setKeysRead(true)
    })
    return () => ac.abort()
  }, [askKeys, projectId])

  // ── The status watch, while Connect is open with a key to watch ─────────────
  const watching = current === 'connect' && mayConnect && (keyMadeAt !== null || earlierKey !== null) && !stopped
  useEffect(() => {
    if (!watching) return
    const ac = new AbortController()
    const immediate = watchEpoch > 0
    ;(async () => {
      const started = Date.now()
      let first = true
      for (;;) {
        const elapsed = Date.now() - started
        if (elapsed >= NO_CALL_HELP_AFTER_MS) setHelp(true)
        const delay = statusDelay(elapsed)
        if (delay === null) {
          setStopped(true)
          return
        }
        if (!(first && immediate)) await pause(delay, ac.signal)
        first = false
        await slot(starts.current, ac.signal)
        await refreshAgentConnection(projectId)
        if (ac.signal.aborted) return
        setCheckedAt(Date.now())
      }
    })().catch(() => {})
    return () => ac.abort()
    // A new key starts a new watch.
  }, [watching, watchEpoch, keyMadeAt, projectId])

  // ── The agent's calls: once when it connects, then every 15 s while it builds ──
  const readUsage = useCallback(
    async (signal: AbortSignal) => {
      await slot(starts.current, signal)
      const r = await readJson<{ recent?: unknown }>(`/api/projects/${projectId}/mcp/usage`, signal)
      if (!r.ok || signal.aborted) return
      const list = toolCalls(r.data?.recent)
      setCalls(list)
      // The first call is the earliest seen the first time there were any; it is kept.
      setFirstCall((was) => was ?? firstOf(list))
    },
    [projectId],
  )

  // Once per change of the connection; dropped if the stage moves on before its turn.
  const wantsUsage = (agent.connected || connected) && (current === 'connect' || current === 'build')
  useEffect(() => {
    if (!wantsUsage) return
    const ac = new AbortController()
    const timer = setTimeout(() => readUsage(ac.signal).catch(() => {}), 0)
    return () => {
      clearTimeout(timer)
      ac.abort()
    }
  }, [wantsUsage, connected, readUsage])

  const building = current === 'build'
  useEffect(() => {
    if (!building) return
    const ac = new AbortController()
    ;(async () => {
      for (;;) {
        await pause(USAGE_EVERY_MS, ac.signal)
        await readUsage(ac.signal)
      }
    })().catch(() => {})
    return () => ac.abort()
  }, [building, readUsage])

  // ── The branch and the merge request, until the merge is recorded ──────────
  const followBuild = buildMode === 'branch' && (current === 'build' || current === 'approve')
  useEffect(() => {
    if (!followBuild) return
    const ac = new AbortController()
    ;(async () => {
      const started = Date.now()
      for (;;) {
        // Both places at once, so the stage is read whole.
        await slot(starts.current, ac.signal)
        await slot(starts.current, ac.signal)
        const [b, a] = await Promise.all([
          readJson<{ success?: boolean; branches?: BranchLite[]; code?: string }>(`/api/projects/${projectId}/branches`, ac.signal),
          readJson<{ approvals?: AgentApproval[] }>(`/api/projects/${projectId}/agent-approvals`, ac.signal),
        ])
        if (ac.signal.aborted) return
        if (cloudOnly(b)) {
          // Self-hosted: no branches, so the agent builds straight onto the project.
          setMode('direct')
          setRequestsRead(true)
          return
        }
        let list: BranchLite[] | null = null
        if (b.ok && Array.isArray(b.data?.branches)) {
          list = b.data!.branches!
          setBranches(list)
        }
        if (a.ok && Array.isArray(a.data?.approvals)) setApprovals(a.data!.approvals!)
        setRequestsRead(true)
        const elapsed = Date.now() - started
        if (elapsed >= NO_BRANCH_HELP_AFTER_MS && list !== null && !list.some((x) => x.status === 'active')) setNoBranchHelp(true)
        await pause(buildDelay(elapsed), ac.signal, kick)
      }
    })().catch(() => {})
    return () => ac.abort()
  }, [followBuild, projectId, kick])

  // The tables the branch adds, read once its merge is asked for (or recorded).
  const askedBranchId = plan.merge.state !== 'none' && plan.branch ? plan.branch.id : null
  useEffect(() => {
    if (!askedBranchId || branchTables !== null) return
    const ac = new AbortController()
    ;(async () => {
      await slot(starts.current, ac.signal)
      const r = await readJson<{ success?: boolean; diff?: { addedTables?: Array<{ tableName?: string }> } }>(
        `/api/projects/${projectId}/branches/${askedBranchId}`,
        ac.signal,
      )
      if (ac.signal.aborted) return
      const added = r.ok && Array.isArray(r.data?.diff?.addedTables) ? r.data!.diff!.addedTables! : null
      setBranchTables(added ? added.map((t) => t.tableName).filter((n): n is string => typeof n === 'string' && !!n) : [])
    })().catch(() => {})
    return () => ac.abort()
  }, [askedBranchId, branchTables, projectId])

  // ── The end: the first History row ──────────────────────────────────────────
  const ended = current === 'end'
  useEffect(() => {
    if (!ended) return
    const ac = new AbortController()
    ;(async () => {
      const started = Date.now()
      let kept: string | null = null
      for (;;) {
        await slot(starts.current, ac.signal)
        const r = await readJson<{ changes?: ChangeSummary[] }>(`/api/projects/${projectId}/changes?limit=1`, ac.signal)
        if (ac.signal.aborted) return
        const row = r.ok && Array.isArray(r.data?.changes) ? r.data!.changes![0] ?? null : null
        // The first row read is the one shown; later reads only bring its outcome up to date.
        if (row && (kept === null || row.id === kept)) {
          kept = row.id
          setChange(row)
        }
        setChangeRead(true)
        const delay = changesDelay(Date.now() - started)
        if (delay === null) return
        await pause(delay, ac.signal)
      }
    })().catch(() => {})
    return () => ac.abort()
  }, [ended, projectId])

  // ── The loop: once something is live, its numbers and its passes ───────────
  // The loop watches a project once something is built (lib/projects/backend-presence.ts),
  // so before that there is nothing to read: the loop shows when it starts, in words.
  const live = hasContent || current === 'end'
  // Whether this page saw the project before anything was live: only then is its first pass news.
  const [sawIdle] = useState(() => !live)
  useEffect(() => {
    if (!live) return
    const ac = new AbortController()
    const liveSince = Date.now()
    ;(async () => {
      let sawNoPass = false
      let passed = false
      for (;;) {
        await slot(starts.current, ac.signal)
        // The same read the inbox count makes (sharedRead joins it).
        const h = await sharedRead<{ data?: HealthData }>(`/api/projects/${projectId}/health`)
        if (ac.signal.aborted) return
        if (h.ok && h.data?.data) {
          const data = h.data.data
          const pass = data.lastReconciledAt ?? null
          setHealth(data)
          if (!pass) sawNoPass = true
          // The first pass is the one after something went live on this page: read with no pass first,
          // or a pass stamped after that moment (the server's clock, with a few seconds of slack).
          else if (!passed && sawIdle && (sawNoPass || Date.parse(pass) >= liveSince - PASS_SLACK_MS)) setFirstPassAt(pass)
          passed = !!pass
        }
        await pause(healthDelay(passed), ac.signal)
      }
    })().catch(() => {})
    return () => ac.abort()
  }, [live, projectId, sawIdle])

  // ── What the page does ──────────────────────────────────────────────────────
  const keyMade = useCallback((label: string | null) => {
    setKeyLabel(label && label !== 'MCP client' ? label : null)
    setKeyMadeAt(Date.now())
    setEarlierKey(null)
    setStopped(false)
    setHelp(false)
    setCheckedAt(null)
    setWatchEpoch(0)
  }, [])

  const testPassed = useCallback(() => {
    // Called before the read that follows the test, so this is the stamp from before it.
    setTest({ phase: 'awaiting', before: readAgentConnection(projectId).lastSeenAt })
  }, [projectId])

  const checkAgain = useCallback(() => {
    setStopped(false)
    setHelp(false)
    setWatchEpoch((n) => n + 1)
  }, [])

  const mergeRan = useCallback(() => setMergeRanAt(new Date().toISOString()), [])

  const reloadRequests = useCallback(() => {
    kick.dispatchEvent(new Event('kick'))
  }, [kick])

  const mergedBranch = branches?.find((b) => b.status === 'merged') ?? null
  const executed = approvals?.find((a) => a.tool === 'merge_branch' && a.status === 'executed') ?? null
  const mergedAt = mergeRanAt ?? mergedBranch?.mergedAt ?? executed?.executedAt ?? null

  return {
    // A project the agent is already building draws once its branch and requests are read.
    ready: roleKnown && grantRead && agent.status !== 'loading' && (!followBuild || requestsRead),
    mode: buildMode,
    plan,
    connected,
    agentLabel: agent.client,
    lastSeenAt: agent.lastSeenAt,
    watch: { on: watching, checkedAt, help: help && !connected, stopped },
    hasKey: keyMadeAt !== null || earlierKey !== null,
    keyLabel,
    earlierKey,
    firstCall,
    latest: latestCalls(calls, firstCall),
    noBranchHelp,
    grant,
    allowFirstBuild,
    branchTables,
    approvals: approvals ?? [],
    mergedAt,
    change,
    changeRead,
    live,
    health,
    lastPassAt: health?.lastReconciledAt ?? null,
    firstPassAt,
    keyMade,
    testPassed,
    checkAgain,
    mergeRan,
    reloadRequests,
  }
}

/**
 * Overview's first build, as rules (components/workspace/FirstBuildStage.ts):
 * which row is current for each combination of server signals, when the
 * agent counts as connected (its first real call, never this page's own Test
 * connection), when Overview holds the setup instead of swapping to the live
 * summary, and the polling schedule (onboarding decisions D9-D12, 2026-12-02).
 */

import {
  CHANGES_FOR_MS,
  FAST_MS,
  SLOW_MS,
  STEP_DOWN_AFTER_MS,
  WATCH_FOR_MS,
  agentConnected,
  askedBranch,
  buildDelay,
  buildModeOf,
  changesDelay,
  firstBuildStage,
  firstOf,
  healthDelay,
  latestCalls,
  loopPhase,
  nextStart,
  openRow,
  overviewView,
  stampTest,
  statusDelay,
  toolCalls,
  type ApprovalLite,
  type BranchLite,
  type StageInput,
  type TestStamp,
  type UsageCall,
} from '@/components/workspace/FirstBuildStage'

const T = (s: number) => new Date(Date.UTC(2026, 11, 2, 10, 0, s)).toISOString()

const branch = (over: Partial<BranchLite> = {}): BranchLite => ({
  id: 'br_1',
  name: 'task-tracker',
  status: 'active',
  createdAt: T(10),
  mergedAt: null,
  ...over,
})

const merge = (over: Partial<ApprovalLite> = {}): ApprovalLite => ({
  id: 'apr_1',
  status: 'pending',
  tool: 'merge_branch',
  target: 'Merge preview branch "task-tracker" into production',
  createdAt: T(20),
  ...over,
})

const input = (over: Partial<StageInput> = {}): StageInput => ({
  mode: 'branch',
  mayConnect: true,
  connected: false,
  hasContent: false,
  branches: [],
  approvals: [],
  mergeRan: false,
  ...over,
})

describe('connected: the agent, not this page', () => {
  const status = (connected: boolean, lastSeenAt: string | null) => ({ connected, lastSeenAt })
  const call: UsageCall = { id: 'u1', tool: 'read_backend_state', timestamp: T(30) }

  it('is the server’s connected when this page ran no test', () => {
    expect(agentConnected(status(true, T(5)), null, { phase: 'none' })).toBe(true)
    expect(agentConnected(status(false, null), null, { phase: 'none' })).toBe(false)
  })

  it('is not a passed Test connection: its stamp keeps the row open', () => {
    // The test passed; the next read shows its stamp.
    let test: TestStamp = { phase: 'awaiting', before: null }
    expect(agentConnected(status(true, T(40)), null, test)).toBe(false)
    test = stampTest(test, T(40))
    expect(test).toEqual({ phase: 'stamped', at: T(40) })
    expect(agentConnected(status(true, T(40)), null, test)).toBe(false)
    // Only a later call is the agent.
    expect(agentConnected(status(true, T(41)), null, test)).toBe(true)
  })

  it('takes the first stamp after the one read before the test as the test’s own', () => {
    const awaiting: TestStamp = { phase: 'awaiting', before: T(10) }
    expect(stampTest(awaiting, T(10))).toBe(awaiting)
    expect(stampTest(awaiting, null)).toBe(awaiting)
    expect(stampTest(awaiting, T(12))).toEqual({ phase: 'stamped', at: T(12) })
    const stamped: TestStamp = { phase: 'stamped', at: T(12) }
    expect(stampTest(stamped, T(50))).toBe(stamped)
  })

  it('is a real tool call, whatever the test says', () => {
    expect(agentConnected(status(true, T(40)), call, { phase: 'awaiting', before: null })).toBe(true)
    expect(agentConnected(status(false, null), call, { phase: 'none' })).toBe(true)
  })
})

describe("the agent's calls (GET /mcp/usage recent[])", () => {
  const recent = [
    { id: 'c', tool: 'apply_migration', timestamp: T(30) },
    { id: 'x', tool: null, timestamp: T(29), endpoint: '/api/mcp/manifest' },
    { id: 'b', tool: 'branch.create', timestamp: T(20) },
    { id: 'a', tool: 'read_backend_state', timestamp: T(10) },
    { id: 'd', tool: 'auth.enable', timestamp: T(40) },
    { id: 'e', tool: 'apply_migration', timestamp: 'not a time' },
  ]

  it('keeps tool calls only, newest first', () => {
    expect(toolCalls(recent).map((c) => c.id)).toEqual(['d', 'c', 'b', 'a'])
    expect(toolCalls(null)).toEqual([])
  })

  it('names the earliest as the first call and lists the latest after it, oldest first', () => {
    const calls = toolCalls(recent)
    const first = firstOf(calls)
    expect(first?.tool).toBe('read_backend_state')
    expect(latestCalls(calls, first).map((c) => c.id)).toEqual(['b', 'c', 'd'])
    expect(latestCalls(calls, first, 2).map((c) => c.id)).toEqual(['c', 'd'])
    expect(firstOf([])).toBeNull()
  })
})

describe('which row is current', () => {
  it('opens Connect until the agent connects', () => {
    const plan = firstBuildStage(input())
    expect(plan.current).toBe('connect')
    expect(plan.rows).toEqual({ create: 'done', connect: 'current', build: 'upcoming', approve: 'upcoming' })
    expect(openRow(plan.current)).toBe('connect')
  })

  it('opens Ask it to build once it is connected', () => {
    const plan = firstBuildStage(input({ connected: true }))
    expect(plan.current).toBe('build')
    expect(plan.rows).toEqual({ create: 'done', connect: 'done', build: 'current', approve: 'upcoming' })
  })

  it('counts a branch as the agent at work even before a status read says connected', () => {
    const plan = firstBuildStage(input({ branches: [branch()] }))
    expect(plan.current).toBe('build')
    expect(plan.rows.connect).toBe('done')
    expect(plan.branch?.name).toBe('task-tracker')
  })

  it('waits on you once the agent asks for the merge, and names the branch it asked for', () => {
    const plan = firstBuildStage(
      input({
        connected: true,
        branches: [branch(), branch({ id: 'br_2', name: 'scratch', createdAt: T(50) })],
        approvals: [merge()],
      }),
    )
    expect(plan.current).toBe('approve')
    expect(plan.rows).toEqual({ create: 'done', connect: 'done', build: 'done', approve: 'waiting' })
    expect(plan.merge).toEqual({ state: 'pending', ask: expect.objectContaining({ id: 'apr_1' }) })
    expect(plan.branch?.name).toBe('task-tracker')
  })

  it('lists the agent’s other waiting requests under the merge', () => {
    const drop = { id: 'apr_2', status: 'pending', tool: 'drop_column', target: 'column `notes` on `tasks`', createdAt: T(25) }
    const plan = firstBuildStage(input({ connected: true, branches: [branch()], approvals: [merge(), drop] }))
    expect(plan.others.map((o) => o.id)).toEqual(['apr_2'])
  })

  it('keeps Approve open on an expired or failed request, with nothing for you to press', () => {
    for (const status of ['expired', 'failed'] as const) {
      const plan = firstBuildStage(input({ connected: true, branches: [branch()], approvals: [merge({ status })] }))
      expect(plan.current).toBe('approve')
      expect(plan.rows.approve).toBe('current')
      expect(plan.merge.state).toBe(status)
      expect(plan.merge.ask?.id).toBe('apr_1')
    }
  })

  it('goes back to building when the merge was rejected', () => {
    const plan = firstBuildStage(input({ connected: true, branches: [branch()], approvals: [merge({ status: 'rejected' })] }))
    expect(plan.current).toBe('build')
    expect(plan.merge.state).toBe('none')
  })

  it('a newer waiting request wins over an older expired one', () => {
    const plan = firstBuildStage(
      input({ connected: true, branches: [branch()], approvals: [merge({ id: 'old', status: 'expired', createdAt: T(1) }), merge({ id: 'new', createdAt: T(30) })] }),
    )
    expect(plan.merge).toEqual({ state: 'pending', ask: expect.objectContaining({ id: 'new' }) })
  })

  it('ends when the merge is recorded, whichever signal says so first', () => {
    const cases: Partial<StageInput>[] = [
      { mergeRan: true, approvals: [merge()] },
      { approvals: [merge({ status: 'executed' })] },
      { branches: [branch({ status: 'merged', mergedAt: T(60) })] },
    ]
    for (const c of cases) {
      const plan = firstBuildStage(input({ connected: true, branches: [branch()], ...c }))
      expect(plan.current).toBe('end')
      expect(plan.rows).toEqual({ create: 'done', connect: 'done', build: 'done', approve: 'done' })
      expect(openRow(plan.current)).toBeNull()
    }
  })

  it('does not end on hasContent alone while the agent builds on a branch (auth on main sets it)', () => {
    const plan = firstBuildStage(input({ connected: true, hasContent: true, branches: [branch()] }))
    expect(plan.current).toBe('build')
  })

  it('below ADMIN: Connect cannot move, the build is followed, the merge waits on someone else', () => {
    const fresh = firstBuildStage(input({ mayConnect: false }))
    expect(fresh.current).toBe('build')
    expect(fresh.rows.connect).toBe('blocked')
    const asked = firstBuildStage(input({ mayConnect: false, branches: [branch()], approvals: [merge()] }))
    expect(asked.rows.connect).toBe('done')
    // ◆ is for the person who can approve.
    expect(asked.rows.approve).toBe('current')
  })

  it('self-hosted (no branches): Approve is hidden and the build ends on hasContent', () => {
    const building = firstBuildStage(input({ mode: 'direct', connected: true }))
    expect(building.current).toBe('build')
    expect(building.rows.approve).toBe('hidden')
    expect(building.merge.state).toBe('none')
    const built = firstBuildStage(input({ mode: 'direct', connected: true, hasContent: true }))
    expect(built.current).toBe('end')
    expect(built.rows).toEqual({ create: 'done', connect: 'done', build: 'done', approve: 'hidden' })
    expect(firstBuildStage(input({ mode: 'direct' })).current).toBe('connect')
  })

  it('a first build let through: Approve is hidden, and it ends when the build does, not at the first thing on production', () => {
    const first = (over: Partial<StageInput>) => firstBuildStage(input({ mode: 'first', grant: 'authorized', ...over }))
    expect(first({}).current).toBe('connect')
    expect(first({ connected: true }).current).toBe('build')
    expect(first({ connected: true }).rows.approve).toBe('hidden')
    // The agent is at work before a status read says it is connected.
    expect(first({ grant: 'building' }).rows).toMatchObject({ connect: 'done', build: 'current' })
    // Sign-in turned on before the first table: not the end.
    expect(first({ connected: true, hasContent: true }).current).toBe('build')
    expect(first({ grant: 'done' }).current).toBe('end')
  })

  it('builds in that mode only while the yes stands, and never where production is not protected', () => {
    expect((['authorized', 'building', 'done'] as const).map((g) => buildModeOf('branch', g))).toEqual(['first', 'first', 'first'])
    expect(([null, 'offered', 'unavailable'] as const).map((g) => buildModeOf('branch', g))).toEqual(['branch', 'branch', 'branch'])
    expect(buildModeOf('direct', 'authorized')).toBe('direct')
  })

  it('reads the branch a merge request names', () => {
    expect(askedBranch('Merge preview branch "task-tracker" into production')).toBe('task-tracker')
    expect(askedBranch('merge of preview branch `add-tasks` into production (2 statements)')).toBe('add-tasks')
    expect(askedBranch('Drop column notes')).toBeNull()
  })
})

describe('holding the setup on Overview (D12)', () => {
  const view = (over: Partial<Parameters<typeof overviewView>[0]> = {}) =>
    overviewView({ ready: true, hasContent: false, setupSeen: false, ended: false, done: false, ...over })

  it('shows the setup for a project with nothing built', () => {
    expect(view()).toEqual({ setup: true, home: false })
  })

  it('shows the live summary for a project built at first load, as before', () => {
    expect(view({ hasContent: true })).toEqual({ setup: false, home: true })
  })

  it('does not swap to the summary on hasContent alone once the setup rendered in this visit', () => {
    expect(view({ hasContent: true, setupSeen: true })).toEqual({ setup: true, home: false })
  })

  it('puts the end above the live summary, and Done leaves the summary alone', () => {
    expect(view({ hasContent: true, setupSeen: true, ended: true })).toEqual({ setup: true, home: true })
    expect(view({ hasContent: true, setupSeen: true, ended: true, done: true })).toEqual({ setup: false, home: true })
  })

  it('shows neither until /state has answered', () => {
    expect(view({ ready: false })).toEqual({ setup: false, home: false })
    expect(view({ hasContent: null })).toEqual({ setup: false, home: false })
  })
})

describe('the self-healing loop on the first build (round3 R9)', () => {
  it('is idle until something is live, starting until its first pass, then running', () => {
    expect(loopPhase(false, null)).toBe('idle')
    expect(loopPhase(true, null)).toBe('starting')
    expect(loopPhase(true, T(30))).toBe('running')
  })

  it('reads /health every 15 s until the first pass, then every 30 s', () => {
    expect(healthDelay(false)).toBe(15_000)
    expect(healthDelay(true)).toBe(30_000)
  })
})

describe('polling (D10)', () => {
  it('asks mcp/status every 5 s, every 15 s after two minutes, and stops at ten', () => {
    expect(statusDelay(0)).toBe(FAST_MS)
    expect(statusDelay(STEP_DOWN_AFTER_MS - 1)).toBe(FAST_MS)
    expect(statusDelay(STEP_DOWN_AFTER_MS)).toBe(SLOW_MS)
    expect(statusDelay(WATCH_FOR_MS - 1)).toBe(SLOW_MS)
    expect(statusDelay(WATCH_FOR_MS)).toBeNull()
  })

  it('follows the branch and the merge request at the same pace, with no end until the merge', () => {
    expect(buildDelay(0)).toBe(5_000)
    expect(buildDelay(STEP_DOWN_AFTER_MS)).toBe(15_000)
    expect(buildDelay(60 * 60_000)).toBe(15_000)
  })

  it('reads the History row every 15 s for three minutes after the merge', () => {
    expect(changesDelay(0)).toBe(15_000)
    expect(changesDelay(CHANGES_FOR_MS - 15_000)).toBe(15_000)
    expect(changesDelay(CHANGES_FOR_MS - 14_999)).toBeNull()
  })

  it('starts no more than two requests in any 5 s', () => {
    expect(nextStart([], 1_000)).toBe(1_000)
    expect(nextStart([1_000], 1_000)).toBe(1_000)
    expect(nextStart([1_000, 1_200], 1_300)).toBe(6_000)
    expect(nextStart([1_000, 1_200], 6_000)).toBe(6_000)
    expect(nextStart([1_000, 1_200, 6_000], 6_100)).toBe(6_200)
    // Starts older than the window do not count.
    expect(nextStart([0, 100], 9_000)).toBe(9_000)
  })
})

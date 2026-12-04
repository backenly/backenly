/**
 * @jest-environment jsdom
 */
/**
 * Overview's loop counts every fix applied in 30 days, on Backenly's own or
 * after a person approved it: the same fixes its "Last fix" time is the newest
 * of. It showed "Fix 0 in 30 days" beside "Last fix 1 min ago" after two
 * approved fixes (4 Dec report). Read from an /autonomy answer through
 * useAutonomyStatus into loopView, as Overview reads it.
 */
import { act, render, renderHook, screen } from '@testing-library/react'
import { useAutonomyStatus } from '@/lib/hooks/useAutonomyStatus'
import { loopView, type HealthData } from '@/components/workspace/WorkspaceHome'
import { AppliedChangesPanel } from '@/components/AppliedChangesPanel'

const minuteAgo = new Date(Date.now() - 60_000).toISOString()

const REPORT = {
  level: 'AGGRESSIVE',
  cap: 'AGGRESSIVE',
  pendingApprovals: [],
  // Two fixes a person approved: none applied by the loop on its own.
  scoreboard: { autonomousFixes: 0, rollbacks: 0, verifiedRate: null, appliedFixes: 2, appliedFixesVerified: 2 },
  appliedChanges: [
    { findingId: 'f1', type: 'missing_index', severity: 'warning', at: minuteAgo, summary: 'Added an index', verified: true },
    { findingId: 'f2', type: 'missing_index', severity: 'warning', at: minuteAgo, summary: 'Added an index', verified: true },
  ],
  recentActivity: [],
  executionMode: { mode: 'live', reason: 'live', explanation: '', repairsAreApplied: true },
}

const HEALTH = { lastReconciledAt: new Date().toISOString(), actionableTotal: 0 } as unknown as HealthData

beforeEach(() => {
  global.fetch = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: async () => REPORT } as Response)) as unknown as typeof fetch
})

it('says the approved fixes beside the last one, and that both were re-checked', async () => {
  const { result } = renderHook(() => useAutonomyStatus('p1'))
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
  const status = result.current.status
  expect(status?.lastFixAt).toBe(minuteAgo)

  const view = loopView(HEALTH, status, Date.now())
  const stage = (key: string) => view.stages.find((s) => s.key === key)?.value
  expect(stage('fix')).toBe('2 in 30 days')
  expect(stage('recheck')).toBe('2 of 2')
})

it('the Autonomy page’s tally counts the changes it lists', () => {
  render(
    <AppliedChangesPanel
      projectId="p1"
      changes={REPORT.appliedChanges as any}
      onReverted={() => {}}
      scoreboard={{ windowDays: 30, autonomousFixes: 0, rollbacks: 0, verifiedRate: null, appliedFixes: 2, appliedFixesVerified: 1 }}
    />,
  )
  expect(screen.getByText('2 fixed')).toBeInTheDocument()
  expect(screen.getByText('1 re-checked')).toBeInTheDocument()
})

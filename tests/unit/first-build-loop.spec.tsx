/**
 * @jest-environment jsdom
 */

/**
 * The self-healing loop on a new project's Overview (onboarding round 3,
 * R9): one loop, three honest states. Idle while nothing is live, in the
 * approved words on dashed nodes; starting once something is live; running
 * with Overview's own numbers after the first real pass, which arrive stage by
 * stage as the trace reaches each node. Rendered against the same answers
 * Overview reads (GET /health, GET /autonomy).
 */

import { act, render, screen } from '@testing-library/react'
import { FirstBuildLoop } from '@/components/workspace/FirstBuildLoop'
import type { HealthData } from '@/components/workspace/WorkspaceHome'

const REPORT = {
  level: 'AGGRESSIVE',
  cap: 'AGGRESSIVE',
  pendingApprovals: [],
  scoreboard: { autonomousFixes: 0, rollbacks: 0, verifiedRate: null },
  recentActivity: [],
  executionMode: { mode: 'live', reason: 'live', explanation: '', repairsAreApplied: true },
}

const realRect = HTMLElement.prototype.getBoundingClientRect

beforeEach(() => {
  // jsdom has no matchMedia and lays nothing out: give the loop a width so it draws its stages.
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  HTMLElement.prototype.getBoundingClientRect = function () {
    return { width: 640, height: 98, top: 0, left: 0, right: 640, bottom: 98, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
  }
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input)
    const body = url.endsWith('/autonomy') ? REPORT : {}
    return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response)
  }) as unknown as typeof fetch
})

afterEach(() => {
  HTMLElement.prototype.getBoundingClientRect = realRect
  jest.useRealTimers()
})

async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  })
}

const passed = (at: string): HealthData => ({
  lastReconciledAt: at,
  actionableTotal: 0,
  needsAttention: 0,
  sensors: { at, total: 27, ran: 27, errored: [], disabled: [] } as unknown as HealthData['sensors'],
})

describe('the first build’s loop', () => {
  it('waits in words while nothing is live, and reads nothing', async () => {
    render(<FirstBuildLoop projectId="p1" live={false} health={null} firstPassAt={null} reduce />)
    await settle()
    expect(screen.getByRole('heading', { name: 'Then Backenly keeps it healthy' })).toBeInTheDocument()
    expect(screen.getByText('Starts as soon as something is live, like your first tables.')).toBeInTheDocument()
    // "Every minute" is also the return path's caption in the wide layout.
    expect(screen.getAllByText('Every minute').length).toBeGreaterThanOrEqual(1)
    for (const words of ['What broke', 'The safe ones', 'Every fix']) expect(screen.getByText(words)).toBeInTheDocument()
    expect(screen.queryByText('Anything risky it finds waits for you in the inbox.')).toBeNull()
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('starts once something is live, with Overview’s own values', async () => {
    render(<FirstBuildLoop projectId="p1" live health={{ lastReconciledAt: null }} firstPassAt={null} reduce />)
    await settle()
    expect(screen.getByRole('heading', { name: 'Backenly keeps it healthy' })).toBeInTheDocument()
    expect(screen.getByText('First check within a minute.')).toBeInTheDocument()
    expect(screen.getByText('Starting')).toBeInTheDocument()
    expect(screen.getByText('Anything risky it finds waits for you in the inbox.')).toBeInTheDocument()
  })

  it('runs with the real numbers after a pass', async () => {
    const at = new Date(Date.now() - 10_000).toISOString()
    render(<FirstBuildLoop projectId="p1" live health={passed(at)} firstPassAt={null} reduce />)
    await settle()
    expect(screen.getByText('27 checks')).toBeInTheDocument()
    expect(screen.getByText('0 open')).toBeInTheDocument()
    expect(screen.getByText('None yet')).toBeInTheDocument()
    expect(screen.queryByText('First check within a minute.')).toBeNull()
  })

  it('brings the first pass’s numbers in stage by stage, as the trace reaches each node', async () => {
    jest.useFakeTimers()
    const { rerender } = render(<FirstBuildLoop projectId="p1" live health={{ lastReconciledAt: null }} firstPassAt={null} reduce={false} />)
    await settle()
    const at = new Date().toISOString()
    rerender(<FirstBuildLoop projectId="p1" live health={passed(at)} firstPassAt={at} reduce={false} />)
    await settle()
    // Before the trace reaches Check, the starting values stay.
    expect(screen.getByText('Starting')).toBeInTheDocument()
    expect(screen.queryByText('27 checks')).toBeNull()
    act(() => {
      jest.advanceTimersByTime(800)
    })
    expect(screen.getByText('27 checks')).toBeInTheDocument()
    expect(screen.queryByText('0 open')).toBeNull()
    act(() => {
      jest.advanceTimersByTime(2_000)
    })
    expect(screen.getByText('0 open')).toBeInTheDocument()
    expect(screen.getByText('None yet')).toBeInTheDocument()
  })
})

/**
 * @jest-environment jsdom
 */

/**
 * ONE WAY FROM A LINK TO A WORKING BACKEND
 * ========================================
 * A link to `/app?intro=create` opened signed out came back from sign-in as
 * plain `/app`, and an agent's sign-in started before there was a project
 * ended at a page with nowhere to go. Both now keep where they were going,
 * which puts an address in the address: only the one screen that is meant to
 * be returned to is followed. And each step says when it was finished or left,
 * once, so a step that is done is never also counted as given up on.
 */

const mockTrack = jest.fn()
jest.mock('@/lib/product-analytics/client', () => ({ track: (...args: unknown[]) => mockTrack(...args) }))

import { act, renderHook } from '@testing-library/react'
import { afterCreatePath, agentSignInPath, createProjectFirstPath } from '@/lib/onboarding/after-create'
import { useOnboardingStep } from '@/lib/hooks/useOnboardingStep'
import type { OnboardingStep } from '@/lib/product-analytics/events'

describe('after the first project', () => {
  it('opens the project', () => {
    expect(afterCreatePath('p1', '')).toBe('/app/projects/p1')
    expect(afterCreatePath('p1', '?intro=create')).toBe('/app/projects/p1')
  })

  it('goes back to the agent that was signing in', () => {
    const link = createProjectFirstPath('tok.en-1')
    expect(link.startsWith('/app?')).toBe(true)
    expect(afterCreatePath('p1', link.slice(link.indexOf('?')))).toBe('/mcp/authorize?req=tok.en-1')
  })

  it.each(['https://evil.example/mcp/authorize?req=x', '//evil.example', '/\\evil.example', '/app/billing', '/mcp/authorize', 'javascript:alert(1)'])(
    'follows nothing else the address names: %s',
    (next) => {
      expect(agentSignInPath(next)).toBeNull()
      expect(afterCreatePath('p1', `?${new URLSearchParams({ next })}`)).toBe('/app/projects/p1')
    },
  )
})

describe('the steps, as analytics hears them', () => {
  const heard = () => mockTrack.mock.calls.map(([name, p]) => [name.replace('Onboarding Step ', ''), p.step, p.seconds])
  beforeEach(() => {
    mockTrack.mockClear()
    jest.useFakeTimers()
  })
  afterEach(() => jest.useRealTimers())
  const wait = (s: number) => act(() => void jest.advanceTimersByTime(s * 1000))

  it('says when a step is seen, and how long it took once the next one starts', () => {
    const { rerender, unmount } = renderHook(({ step }: { step: OnboardingStep }) => useOnboardingStep(step, 'p1'), { initialProps: { step: 'connect' } })
    wait(40)
    rerender({ step: 'build' })
    wait(5)
    unmount()
    expect(heard()).toEqual([
      ['Viewed', 'connect', undefined],
      ['Completed', 'connect', 40],
      ['Viewed', 'build', undefined],
      ['Left', 'build', 5],
    ])
    expect(mockTrack.mock.calls[0][1].project_id).toBe('p1')
  })

  it('does not count a finished step as left when its page goes away', () => {
    const { rerender, unmount } = renderHook(({ done }) => useOnboardingStep('create', null, done), { initialProps: { done: false } })
    wait(12)
    rerender({ done: true })
    act(() => void window.dispatchEvent(new Event('pagehide')))
    unmount()
    expect(heard()).toEqual([['Viewed', 'create', undefined], ['Completed', 'create', 12]])
  })

  it('counts closing the tab as leaving, once, and being at the end as neither', () => {
    const first = renderHook(() => useOnboardingStep('build', 'p1'))
    act(() => void window.dispatchEvent(new Event('pagehide')))
    first.unmount()
    renderHook(() => useOnboardingStep('live', 'p1')).unmount()
    expect(heard()).toEqual([['Viewed', 'build', undefined], ['Left', 'build', 0], ['Viewed', 'live', undefined]])
  })

  it('says nothing where there is no step', () => {
    renderHook(() => useOnboardingStep(null)).unmount()
    expect(mockTrack).not.toHaveBeenCalled()
  })
})

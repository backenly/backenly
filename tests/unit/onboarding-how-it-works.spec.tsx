/**
 * @jest-environment jsdom
 */
/**
 * The introduction's demo plates, round 3 (components/onboarding/intro/how,
 * DECISIONS-R3 R5-R7, R10): Build, Approve and Check, each one plate of the
 * console's own parts; the threshold renders each screen's headline and
 * sentence from HOW_COPY.
 *
 * What must hold:
 *   - the beats are Build, Approve, Check, in that order, each with its words;
 *   - the agent's tool calls are behind "Show tool calls", in their recorded names;
 *   - the example approval is the person's: nothing runs until Approve & run
 *     is pressed; Reject says the live backend didn't change and Try again
 *     puts the card back; the result is said in a polite live region that was
 *     there before it spoke, and coming back shows how it ended;
 *   - Check ends on Backenly's fix checked again and the agent's delete waiting;
 *   - the self-healing loop's idle state shows the approved words, not dashes.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react'

// jsdom has no matchMedia (motion is not reduced in these tests) and no scrollIntoView.
beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn()
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  })
})

import { HOW_BEATS, HOW_COPY, HowItWorks, isHowBeat, useMarks } from '@/components/onboarding/intro/how/HowItWorks'
import { IDLE_STAGES, LOOP_WORDS, SelfHealingLoop } from '@/components/workspace/SelfHealingLoop'

describe('How it works, round 3', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => {
    act(() => {
      jest.runOnlyPendingTimers()
    })
    jest.useRealTimers()
  })

  it('names the beats in the real order, each with its headline and sentence', () => {
    expect(HOW_BEATS).toEqual(['build', 'approve', 'check'])
    expect(isHowBeat('approve')).toBe(true)
    expect(isHowBeat('record')).toBe(false)
    expect(HOW_COPY.build.headline).toBe('Your agent builds on a preview copy.')
    expect(HOW_COPY.approve.headline).toBe('You decide when it goes live.')
    expect(HOW_COPY.check.headline).toBe('Then Backenly keeps it healthy.')
    for (const b of HOW_BEATS) expect(HOW_COPY[b].sentence.length).toBeGreaterThan(20)
  })

  it('shows the agent’s work in plain words, with its tool calls on request', () => {
    render(<HowItWorks beat="build" />)
    expect(screen.getByText('Made a preview copy of your backend')).toBeInTheDocument()
    expect(screen.getByText('Asked you to make it live')).toBeInTheDocument()
    expect(screen.getByText('No tables yet')).toBeInTheDocument()
    expect(screen.queryByText('apply_migration')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Show tool calls' }))
    expect(screen.getByText('branch')).toBeInTheDocument()
    expect(screen.getAllByText('apply_migration')).toHaveLength(2)
    expect(screen.getByText('branch.merge')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hide tool calls' })).toBeInTheDocument()
  })

  it('waits for the person on the example approval, and says what happened', () => {
    render(<HowItWorks beat="approve" />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('')
    expect(screen.getByText('Approve the example to see what happens.')).toBeInTheDocument()

    // Nothing presses itself.
    act(() => {
      jest.advanceTimersByTime(5000)
    })
    expect(screen.getByRole('button', { name: 'Approve & run' })).toBeInTheDocument()

    // The SQL is behind its toggle.
    expect(screen.queryByText(/CREATE TABLE tasks/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show SQL' }))
    expect(screen.getByText(/CREATE TABLE tasks/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hide SQL' })).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(screen.getByText('Rejected. Your live backend didn’t change.')).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Try again' }))

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Approve & run' }))

    fireEvent.click(screen.getByRole('button', { name: 'Approve & run' }))
    // The real card's wait first.
    expect(screen.getByText('Running…')).toBeInTheDocument()
    act(() => {
      jest.advanceTimersByTime(1600)
    })
    expect(screen.getByText('Ran')).toBeInTheDocument()
    expect(screen.getByText('The tables are live.')).toBeInTheDocument()
    expect(screen.getByText('Created projects and tasks')).toBeInTheDocument()
    expect(screen.getByText('Saved a restore point')).toBeInTheDocument()
    expect(screen.getByText('For 7 days on Free and 30 on Pro, while nothing else changes these tables.')).toBeInTheDocument()
    expect(screen.getByText('That was the example. Yours will look the same.')).toBeInTheDocument()
    expect(status).toHaveTextContent(/^Ran\. The tables are live\. History records one change: Created projects and tasks/)
    expect(document.activeElement).toHaveTextContent('The tables are live.')
  })

  it('keeps the approval on return, with no buttons to press again', () => {
    // The previous test approved the example on this page; a new mount shows how it ended.
    render(<HowItWorks beat="approve" />)
    expect(screen.queryByRole('button', { name: 'Approve & run' })).not.toBeInTheDocument()
    expect(screen.getByText('Ran')).toBeInTheDocument()
    expect(screen.getByText('2 tables: projects, tasks')).toBeInTheDocument()
  })

  it('ends Check on the fix checked again and the agent’s delete waiting on you', () => {
    render(<HowItWorks beat="check" />)
    act(() => {
      jest.advanceTimersByTime(6000)
    })
    expect(screen.getByText('Added a missing index to tasks')).toBeInTheDocument()
    expect(screen.getAllByText('Checked again: fixed').length).toBeGreaterThan(0)
    expect(screen.getByText('Delete the notes field from tasks')).toBeInTheDocument()
    expect(screen.getAllByText('Waiting on you').length).toBeGreaterThan(0)
    expect(screen.getByText('Backenly never changes sign-in, deletes data or makes a change it can’t undo on its own.')).toBeInTheDocument()
  })
})

describe('SelfHealingLoop, idle', () => {
  it('shows the approved words on dashed nodes before anything is live', () => {
    expect(IDLE_STAGES.map((s) => s.value)).toEqual([...LOOP_WORDS])
    expect(IDLE_STAGES.every((s) => s.dim)).toBe(true)
    // jsdom measures every box as 0 wide; give the loop a width so it draws its stages.
    const rect = jest.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 900, height: 98, top: 0, left: 0, right: 900, bottom: 98, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
    const { container } = render(<SelfHealingLoop idle lastPassAt={null} animate />)
    rect.mockRestore()
    const figure = within(container.querySelector('figure')!)
    // ("Every minute" is also the loop's caption on its return path.)
    for (const w of LOOP_WORDS) expect(figure.getAllByText(w).length).toBeGreaterThan(0)
    expect(figure.queryByText('—')).not.toBeInTheDocument()
    expect(container.querySelector('figcaption')).toHaveTextContent('Once something is live')
  })
})

describe('SelfHealingLoop, armed', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it('drops the caption while idle, then fades a solid ring in over each dashed one as it arms', () => {
    const rect = jest.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 900, height: 98, top: 0, left: 0, right: 900, bottom: 98, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
    const { container, rerender } = render(<SelfHealingLoop idle lastPassAt={null} animate={false} />)
    // Idle: Check's own word is "Every minute", so the return path's caption goes.
    expect(within(container.querySelector('figure')!).getAllByText('Every minute')).toHaveLength(1)
    expect(container.querySelectorAll('circle[stroke-dasharray="2 2"]')).toHaveLength(4)

    const armed = IDLE_STAGES.map((s) => ({ ...s, value: 'Starting', dim: false }))
    rerender(<SelfHealingLoop stages={armed} lastPassAt={null} animate={false} />)
    // For the armed moment each node is the dashed ring with a solid one over it…
    expect(container.querySelectorAll('figure svg g circle[r="4"]')).toHaveLength(8)
    act(() => {
      jest.advanceTimersByTime(300)
    })
    // …then one solid ring each, exactly as a loop that was never idle draws them.
    expect(container.querySelectorAll('figure svg g circle[r="4"]')).toHaveLength(0)
    expect(container.querySelectorAll('circle[stroke-dasharray="2 2"]')).toHaveLength(0)
    rect.mockRestore()
  })
})

describe('useMarks', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  function Probe({ id }: { id: string }) {
    const { t } = useMarks([0, 300, 700], { id })
    return <p data-testid="t">{String(t)}</p>
  }

  it('starts 360 ms after mount, steps through its marks, then finishes', () => {
    render(<Probe id="probe:a" />)
    const t = () => screen.getByTestId('t').textContent
    expect(t()).toBe('-1')
    act(() => {
      jest.advanceTimersByTime(360)
    })
    expect(t()).toBe('0')
    act(() => {
      jest.advanceTimersByTime(300)
    })
    expect(t()).toBe('300')
    act(() => {
      jest.advanceTimersByTime(460)
    })
    expect(t()).toBe('Infinity')
  })

  it('shows a scene it has already played finished, never again from the start', () => {
    const first = render(<Probe id="probe:b" />)
    act(() => {
      jest.advanceTimersByTime(100)
    })
    first.unmount()
    render(<Probe id="probe:b" />)
    expect(screen.getByTestId('t').textContent).toBe('Infinity')
  })
})

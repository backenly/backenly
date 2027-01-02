/**
 * @jest-environment jsdom
 */

/**
 * THE CONSENT SCREEN OFFERS READ ONLY AND READ AND WRITE
 * ======================================================
 * The browser sign-in's approval screen had one ticked box, "Read-only
 * access", and under it "Claude Code asked for write access — unchecking
 * grants it". A person who clicked Approve got an agent that could change
 * nothing, and did not know why (Hack Hour rehearsal, 2026-12-10). Read only
 * was then selected to start, with the same result for anyone who clicked
 * through. Now neither is: Approve waits for an answer, so nobody gets an
 * agent that cannot build without choosing it, or one that can write without
 * choosing that. A client that asked only to read is not offered write at all, since its token
 * could not write whatever was picked.
 */

import { act, fireEvent, render, screen } from '@testing-library/react'
import ConsentForm from '@/app/mcp/authorize/ConsentForm'

const PROJECTS = [{ id: 'p1', name: 'shop' }]

/** The form the screen posted, as the consent route receives it. */
function posted(): FormData {
  const calls = (global.fetch as jest.Mock).mock.calls
  expect(calls).toHaveLength(1)
  return calls[0][1].body as FormData
}

async function approve() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
  })
}

beforeEach(() => {
  // Answer with an error the form shows, so the test page never navigates.
  global.fetch = jest.fn(async () => ({ json: async () => ({ error: 'Stopped', detail: 'by the test.' }) })) as any
})

describe('a client that asked to read and write', () => {
  beforeEach(() => {
    render(<ConsentForm confirm="c" projects={PROJECTS} clientName="Claude Code" wantsWrite />)
  })

  it('shows both options under Access, with neither selected', () => {
    expect(screen.getByRole('group', { name: 'Access' })).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    expect(screen.getByRole('radio', { name: /^Read only/ })).not.toBeChecked()
    const write = screen.getByRole('radio', { name: /^Read and write/ })
    expect(write).not.toBeChecked()
    expect(write.closest('label')!.textContent).toContain('Claude Code asked for this.')
    expect(write.closest('label')!.textContent).toContain('Needed to build.')
    expect(write.closest('label')!.textContent).toContain('can also change this project')
  })

  it('says what each option allows without a double negative', () => {
    expect(document.body.textContent).toContain('It cannot change anything.')
    expect(document.body.textContent).not.toMatch(/uncheck|untick|asked for write access/i)
  })

  it('asks for an answer when the person just approves, and posts nothing', async () => {
    await approve()
    expect(global.fetch).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Choose what the agent may do, then approve.')
  })

  it('lets the person cancel without answering', async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    })
    expect(posted().get('decision')).toBe('deny')
  })

  it('posts access=read when the person chooses Read only', async () => {
    fireEvent.click(screen.getByRole('radio', { name: /^Read only/ }))
    await approve()
    expect(posted().get('access')).toBe('read')
    expect(posted().get('read_only')).toBeNull()
  })

  it('posts access=write when the person chooses Read and write', async () => {
    fireEvent.click(screen.getByRole('radio', { name: /^Read and write/ }))
    await approve()
    expect(posted().get('access')).toBe('write')
  })
})

describe('a client that asked only to read', () => {
  beforeEach(() => {
    render(<ConsentForm confirm="c" projects={PROJECTS} clientName="Cursor" wantsWrite={false} />)
  })

  it('shows Read only, with nothing to choose', () => {
    expect(screen.queryAllByRole('radio')).toHaveLength(0)
    expect(screen.getByText(/^Cursor asked to read only\./)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('Read and write')
  })

  it('posts access=read', async () => {
    await approve()
    expect(posted().get('access')).toBe('read')
  })
})

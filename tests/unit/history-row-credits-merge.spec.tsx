/**
 * @jest-environment jsdom
 */

/**
 * A History row says who merged a branch and who wrote it, apart
 * (components/changes/ChangeRow.tsx, field report P9).
 *
 * The row's facts named the person who merged a branch and nobody else, so an
 * agent's table read as theirs. Now a merge's row leads with the person who
 * merged it, in the row's stronger grey as their mark leads the row, then the
 * branch and who wrote what it brought (ChangeSummary.merge, built by
 * lib/changes/history.ts). Every other change reads exactly as it did: its
 * actor's words, and nothing about a branch. The drawer's facts say the same
 * words (creditOf). Nothing here touches a database: the rows are what the
 * History route returns.
 */

import { render, screen } from '@testing-library/react'
import { ChangeRow } from '@/components/changes/ChangeRow'
import { creditOf } from '@/components/changes/present'
import type { ChangeSummary } from '@/lib/changes/history'

const CREDIT = "Ada, merging branch owner-availability-blocks, written by MCP Key (Lin's agent)"

function change(over: Partial<ChangeSummary> = {}): ChangeSummary {
  return {
    id: 'c-52',
    seq: 52,
    summary: 'Created table availability_blocks',
    title: 'Merge branch "owner-availability-blocks" (1 statement)',
    source: 'branch_merge',
    risk: 'additive',
    status: 'healthy',
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    actor: { type: 'person', label: 'Ada', userId: 'u-ada', apiKeyId: null },
    merge: {
      branch: 'owner-availability-blocks',
      authors: [{ type: 'agent', label: "MCP Key (Lin's agent)", userId: 'u-lin', apiKeyId: 'k-mcp' }],
      authorsRecorded: true,
      credit: CREDIT,
    },
    touched: ['availability_blocks'],
    resources: ['database'],
    outcome: { state: 'healthy', note: null, at: null, by: null },
    action: null,
    approvalId: null,
    ...over,
  }
}

function row(c: ChangeSummary) {
  return render(<ul><ChangeRow change={c} onOpen={() => {}} /></ul>)
}

describe('a branch merge in History', () => {
  it('says who merged it, the branch and who wrote it', () => {
    const { container } = row(change())
    expect(container.textContent).toContain(CREDIT)
  })

  it('leads with the person who merged it, as their mark leads the row', () => {
    row(change())
    expect(screen.getByText('Ada')).toHaveClass('text-zinc-300')
    expect(screen.getByText(/, merging branch owner-availability-blocks, written by MCP Key \(Lin's agent\)/)).toBeInTheDocument()
  })

  it('is credited the same way in the drawer\'s facts', () => {
    expect(creditOf(change())).toBe(CREDIT)
  })

  it('says who wrote it was not recorded for a merge from before Backenly recorded it, never leaving it to the person who merged it', () => {
    const credit = 'Ada, merging branch owner-availability-blocks; who wrote it was not recorded'
    const { container } = row(change({ merge: { branch: 'owner-availability-blocks', authors: [], authorsRecorded: false, credit } }))
    expect(container.textContent).toContain(credit)
  })
})

describe('every other change in History', () => {
  it('reads as it did: an agent by its key, and nothing about a branch', () => {
    const c = change({ source: 'mcp', actor: { type: 'agent', label: 'Claude Code', userId: 'u-lin', apiKeyId: 'k-claude' }, merge: null })
    const { container } = row(c)
    expect(screen.getByText('Claude Code')).toBeInTheDocument()
    expect(container.textContent).not.toMatch(/merging|written by|branch/)
    expect(creditOf(c)).toBe('Claude Code')
  })

  it('reads as it did: a person approving an agent\'s request', () => {
    const label = "Ada, approving Claude Code's request"
    const c = change({ source: 'approval', actor: { type: 'person', label, userId: 'u-ada', apiKeyId: 'k-claude' }, merge: null })
    const { container } = row(c)
    expect(container.textContent).toContain(label)
    expect(container.textContent).not.toMatch(/merging|written by/)
    expect(creditOf(c)).toBe(label)
  })

  it('reads as it did when an older answer has no merge field at all', () => {
    const { merge: _merge, ...older } = change({ actor: { type: 'person', label: 'Ada', userId: 'u-ada', apiKeyId: null } })
    expect(creditOf(older as ChangeSummary)).toBe('Ada')
  })
})

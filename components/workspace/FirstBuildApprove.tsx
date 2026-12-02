'use client'

/**
 * "Approve the merge", the first build's peak: the agent's real merge request,
 * as the Review Queue's own card (AgentRequestRow) with its own decision
 * (postAgentDecision), not a copy of either. Approving here, in the inbox or
 * on Autonomy closes the row the same way: the next read of
 * /agent-approvals and /branches says so.
 *
 *   Your agent asks to put its tables on production. Read what will run, then approve.
 *   ┌ ⑂ Merge preview branch "task-tracker" into production    [Reject] [Approve & run] ┐
 *   │   statements, as the card lists them                                              │
 *   └───────────────────────────────────────────────────────────────────────────────────┘
 *   Approving runs exactly these statements as one change in History. Requests expire after 24 hours.
 *   It also asked for 2 more.   (their cards, the same way)
 */

import { useState } from 'react'
import { Panel, RowList } from '@/components/autonomy/rows'
import { AgentRequestRow, postAgentDecision, resultWords, type AgentApproval, type RowState, type Settled } from '@/components/ReviewQueuePanel'
import { refreshWaitingCount } from '@/lib/hooks/useWaitingCount'
import type { MergeState } from './FirstBuildStage'

const LEAD = 'text-[13.5px] leading-[21px] text-zinc-300 [text-wrap:pretty]'
const NOTE = 'text-[12.5px] leading-[18px] text-faint [text-wrap:pretty]'

/** The cards' decisions, kept for the visit so a decided card stays where it was decided. */
function useDecisions(projectId: string, onMerged: () => void, onDecided: () => void) {
  const [rows, setRows] = useState<Record<string, RowState>>({})
  const [settled, setSettled] = useState<Record<string, Settled>>({})
  const [kept, setKept] = useState<Record<string, AgentApproval>>({})

  const decide = async (request: AgentApproval, decision: 'approve' | 'reject') => {
    setRows((r) => ({ ...r, [request.id]: { phase: decision === 'approve' ? 'applying' : 'dismissing' } }))
    const result = await postAgentDecision(projectId, request.id, decision, { shownDigest: request.shownDigest, request })
    if (result.ok && result.settled) {
      const settled = result.settled
      setKept((k) => ({ ...k, [request.id]: request }))
      setSettled((s) => ({ ...s, [request.id]: settled }))
      setRows((r) => ({ ...r, [request.id]: { phase: 'idle' } }))
      if (decision === 'approve' && request.tool === 'merge_branch') onMerged()
    } else {
      setRows((r) => ({ ...r, [request.id]: { phase: 'error', message: result.message ?? 'The operation could not be executed. Try again in a moment.' } }))
    }
    // The inbox, Autonomy and this page count the same requests.
    void refreshWaitingCount(projectId, { fresh: true })
    onDecided()
  }

  return { rows, settled, kept, decide, reset: (id: string) => setRows((r) => ({ ...r, [id]: { phase: 'idle' } })) }
}

export function ApproveBody({
  projectId,
  merge,
  ask,
  others,
  mayDecide,
  onMerged,
  onDecided,
}: {
  projectId: string
  merge: MergeState
  /** The merge request: the waiting one, or the last one when it expired or failed. */
  ask: AgentApproval | null
  /** The agent's other requests still waiting. */
  others: AgentApproval[]
  mayDecide: boolean
  /** Approve & run ran the merge. */
  onMerged: () => void
  /** Any decision: the page reads the requests again. */
  onDecided: () => void
}) {
  const d = useDecisions(projectId, onMerged, onDecided)
  // A card decided here stays, with its outcome, while the row is open.
  const shownAsk = ask ?? Object.values(d.kept).find((a) => a.tool === 'merge_branch') ?? null
  const decidedHere = shownAsk ? !!d.settled[shownAsk.id] : false

  const card = (a: AgentApproval) => (
    <AgentRequestRow
      key={a.id}
      projectId={projectId}
      request={a}
      state={d.rows[a.id] ?? { phase: 'idle' }}
      settled={d.settled[a.id]}
      canDecide={mayDecide}
      refusal={null}
      onApprove={() => void d.decide(a, 'approve')}
      onReject={() => void d.decide(a, 'reject')}
      onResetError={() => d.reset(a.id)}
    />
  )

  if (!decidedHere && merge === 'expired') {
    return <p className={LEAD}>The merge request expired after 24 hours. Ask your agent to request it again.</p>
  }
  if (!decidedHere && merge === 'failed') {
    const said = resultWords(shownAsk?.resultSummary)
    return (
      <p className={LEAD}>
        {said ? `${said}${/[.!?]$/.test(said) ? '' : '.'} ` : ''}
        The branch stays open. Ask your agent to fix it, then request the merge again.
      </p>
    )
  }
  if (!shownAsk) return null

  const otherCards = others.filter((o) => o.id !== shownAsk.id)
  return (
    <div className="space-y-[12px]">
      <p className={LEAD}>
        {mayDecide
          ? 'Your agent asks to make its copy live. Read what will change, then approve.'
          : 'Only an owner or admin can approve the merge. It’s waiting in their inbox.'}
      </p>
      <Panel>
        <RowList>{card(shownAsk)}</RowList>
      </Panel>
      {mayDecide && !decidedHere && (
        <p className={NOTE}>Approving runs exactly these statements as one change in History. Requests expire after 24 hours.</p>
      )}
      {otherCards.length > 0 && (
        <>
          <p className={`${LEAD} pt-[4px]`}>It also asked for {otherCards.length} more.</p>
          <Panel>
            <RowList>{otherCards.map(card)}</RowList>
          </Panel>
        </>
      )}
    </div>
  )
}

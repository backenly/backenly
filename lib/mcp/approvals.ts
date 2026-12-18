/**
 * MCP approval escalation — gated calls become approvable requests
 * instead of flat refusals.
 *
 * Flow:
 *   1. A call that needs a human (`needsApproval`: destructive, or an executor
 *      rated high-risk) is stopped before it runs — by the brain's gate under
 *      backend_chat, or by the MCP tool route for a typed call. The caller
 *      records it with `createApprovalRequest`: the exact tool and the exact
 *      arguments. The agent receives { approval: { id, status: 'pending' } }.
 *   2. The human sees the request in the Review Queue (dashboard) and
 *      approves or rejects it.
 *   3. Approval runs THAT call verbatim (`runApprovedCall`) — no model, no
 *      re-reading of the request text — and records the outcome on the row.
 *   4. The agent polls the `check_approval` MCP tool until status is
 *      executed / rejected / failed / expired.
 *
 * Safety invariants:
 *   • Approval authority is platform-JWT only (withProjectAccess) — a scoped
 *     agent key can create and poll requests but can NEVER decide one.
 *   • What executes is exactly what the human read: the recorded tool and
 *     arguments, never a re-interpretation of the request text. A request
 *     without an exact call cannot be executed at all: approving one closes
 *     it, unrun, with the reason.
 *   • A restore (`revert_schema_change`) is parked with Backenly's own
 *     measurement of what it would set aside, whatever arguments the door that
 *     asked passed: the person approves what was measured, never an agent's
 *     own counts (createApprovalRequest). A rollback to a published version
 *     (`rollback_deploy`) is parked the same way, with Backenly's list of the
 *     changes it would undo, and approving runs exactly that list or nothing.
 *   • Deciding a restore of either kind takes admin rights on the project, as
 *     running one from the console does.
 *   • A merge pins the statements and the staged row security and functions
 *     its card lists (lib/branches/merge-request.ts), and an agent's change to
 *     a protected production's access rules or function code is parked with
 *     Backenly's card for the exact call (lib/branches/live-change-request.ts):
 *     every rule as the agent sent it, what a template installs, the code's
 *     digest and size, or a description Backenly's model writes code from,
 *     whole. Where that card was built against production as it was, the call
 *     carries Backenly's pin of it, and the approved call refuses when
 *     production no longer matches.
 *   • A card Backenly composes is stored as data beside its text
 *     (lib/mcp/approval-card.ts): its words, the lines approving applies, and
 *     the agent's own words apart, never told apart by parsing one string. It
 *     is part of the digest an approval sends back.
 *   • Requests expire (default 24h). Expired requests cannot be approved.
 *   • A request executes at most once (atomic pending → approved claim).
 *   • Execution happens server-side at decision time, by the approver's
 *     identity, with the standard audit trail.
 *   • A project kept in another region keeps a request's words and exact call
 *     in that region (lib/mcp/approval-request-bodies.ts). Approval reads the
 *     call back from there and runs it only when the approval carries the
 *     digest of what its card showed; it runs nothing when it cannot read it.
 */

import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { NOT_QUOTED, quotesKeptHere } from '@/lib/data-plane/residency'
import { dispatchTool, type ToolDispatchContext, type ToolResult } from '@/lib/ai/brain/tools'
import type { RestoreRequest } from '@/lib/changes/recovery'
import type { VersionRestoreRequest } from '@/lib/changes/range'
import type { LiveChangeCard } from '@/lib/branches/live-change-request'
import type { MergeRequest } from '@/lib/branches/merge-request'
import { cardLength, parseApprovalCard, type ApprovalCard } from '@/lib/mcp/approval-card'
import { restoreRequestChangeId } from '@/lib/changes/types'
import {
  forgetApprovalRequests,
  keepApprovalRequest,
  matchesShown,
  requestAsKept,
  shownDigest,
  withApprovalRequests,
} from '@/lib/mcp/approval-request-bodies'
import { withholdSecrets } from '@/lib/mcp/withhold-secrets'
import { withHeldActions } from '@/lib/operational-memory/held-action-targets'

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Wall-clock budget for executing an APPROVED operation.
 *
 * ── Why this is not the interactive 90s ──────────────────────────────────────
 *
 * It was, and that was wrong on both sides of the trade. The 90s cap on
 * `/api/mcp/chat` exists because an MCP host blocks on a tool call and must not
 * hang — it is a latency budget for a caller that is waiting.
 *
 * Nobody is waiting here. A human already read the operation, decided it was
 * safe, and clicked approve; the agent polls `check_approval` asynchronously.
 * Reusing the interactive cap meant a multi-step destructive plan could burn the
 * most expensive step in the whole system — human review — and then fail with
 * "Approved execution exceeded 90000ms" (defect #7). Post-approval work is
 * exactly the work that deserves room to finish.
 *
 * Ten minutes is chosen to be longer than any plan we have measured while still
 * bounded, so a genuinely stuck run cannot hold the row in `approved` forever.
 */
const EXECUTE_CAP_MS = 10 * 60 * 1000

/**
 * The most a card Backenly composed may hold (a merge's statements, rules and
 * functions; a parked change; a measured restore). Past it the request is
 * refused, never cut: what a person approves is everything they were shown.
 */
const CARD_MAX_CHARS = 100_000
/** A request's words when they are only what an agent wrote: they run nothing, so they are cut to this. */
const AGENT_WORDS_MAX_CHARS = 4000

/** An agent's words quoted inside a card Backenly composed: its case for the call, kept short, marked when cut. */
function agentWords(words: string): string {
  return words.length > 600 ? `${words.slice(0, 600)}…` : words
}

/**
 * An agent's own words about a request, kept apart from a card Backenly
 * composed (ApprovalCard.agentWrote): they run nothing, so they keep the cap an
 * agent's request text has, marked when cut. Nothing when there are none.
 */
function capped(words: string): string | undefined {
  const w = words.trim()
  if (!w) return undefined
  return w.length > AGENT_WORDS_MAX_CHARS ? `${w.slice(0, AGENT_WORDS_MAX_CHARS)}…` : w
}

export interface DangerInfo {
  tool: string
  target: string
  rowCount: number | null
  reversible: boolean
}

/** A request that cannot happen is refused when asked for, and nothing is queued. */
export class RequestRefusedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'RequestRefusedError'
  }
}

/** A restore that cannot happen. */
export class RestoreRequestRefusedError extends RequestRefusedError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message)
    this.name = 'RestoreRequestRefusedError'
  }
}

/** Backenly's own measurement of the restore a request names, taken now. */
async function measuredRestore(projectId: string, args: Record<string, unknown>): Promise<RestoreRequest> {
  const { describeRestoreRequest } = await import('@/lib/changes/recovery')
  const d = await describeRestoreRequest(projectId, String(args.changeId ?? '').trim())
  if (!d.ok) {
    const refused = d as Extract<typeof d, { ok: false }>
    throw new RestoreRequestRefusedError(refused.status, refused.code, refused.error)
  }
  const { target, rowCount, toolArgs } = d as Extract<typeof d, { ok: true }>
  return { target, rowCount, toolArgs }
}

/** Backenly's own measurement of the rollback a request names, taken now. */
async function measuredVersionRestore(projectId: string, args: Record<string, unknown>): Promise<VersionRestoreRequest> {
  const { describeVersionRestore } = await import('@/lib/changes/range')
  const d = await describeVersionRestore(projectId, { version: args.version, deploymentId: args.deploymentId })
  if (!d.ok) {
    const refused = d as Extract<typeof d, { ok: false }>
    throw new RestoreRequestRefusedError(refused.status, refused.code, refused.error)
  }
  const { target, detail, toolArgs } = d as Extract<typeof d, { ok: true }>
  return { target, detail, toolArgs }
}

/** Tools whose request is a restore: Backenly measures it, and a project admin decides it. */
const RESTORE_TOOLS: ReadonlySet<string> = new Set(['revert_schema_change', 'rollback_deploy'])

export async function createApprovalRequest(input: {
  projectId: string
  userId: string
  apiKeyId?: string
  message: string
  danger: DangerInfo
  /**
   * The exact arguments for `danger.tool`. Approval runs this call verbatim,
   * so what executes is what the human read. Required: a request that cannot
   * name its exact call cannot be approved safely, so it must not be created.
   * A restore's are replaced by its measurement (`restore`).
   */
  toolArgs: Record<string, unknown>
  /**
   * For a restore: Backenly's measurement of it, when the caller has just taken
   * one (describeRestoreRequest, or a recovery escalating what it measured).
   * Built by Backenly's code only, never from an agent's arguments. Left out,
   * it is measured here.
   */
  restore?: RestoreRequest
  /**
   * For a rollback to a published version: Backenly's measurement of it, when
   * the caller has just taken one (describeVersionRestore). Left out, it is
   * measured here.
   */
  versionRestore?: VersionRestoreRequest
  /**
   * For an agent's change to a protected production's access rules or function
   * code (lib/branches/protection.ts GATED_LIVE_TOOLS): Backenly's card for the
   * exact call, when the caller has just built one
   * (lib/branches/live-change-request.ts). Left out, it is built here.
   */
  liveChange?: LiveChangeCard
  /**
   * For a merge: Backenly's card for it, when the caller has just built one
   * (lib/branches/merge-request.ts mergeRequest). Built by Backenly's code
   * only, never from an agent's arguments. Left out, it is built here from the
   * branch as it is now, and any pins the call carried are discarded.
   */
  merge?: MergeRequest
  /**
   * Backenly's card, as data, for a request a door composed itself from the
   * exact call (a migration held for review, app/api/mcp/tool/route.ts):
   * `message` is then Backenly's text of it, stored whole like every card
   * Backenly composes. Built by Backenly's code only.
   */
  card?: ApprovalCard
}) {
  // A restore is parked with what Backenly measured it would do, whichever door
  // asked: a brain run's parked call carries the model's own arguments, counts
  // of what to set aside included, and those never reach the request. One that
  // cannot happen throws RestoreRequestRefusedError, and nothing is queued.
  let danger = input.danger
  let toolArgs = input.toolArgs
  let message = input.message
  // Whether Backenly wrote this card from its own measurement of the call. Such
  // a card is stored whole (CARD_MAX_CHARS), because it lists what approving
  // runs; words an agent wrote are capped where they are quoted.
  let composed = !!input.card
  // The card as data: Backenly's words, the lines approving applies, and the
  // agent's own words, apart (lib/mcp/approval-card.ts). Null for a request
  // whose text is only what an agent or a door wrote.
  let card: ApprovalCard | null = input.card ?? null
  if (danger.tool === 'revert_schema_change') {
    const restore = input.restore ?? (await measuredRestore(input.projectId, input.toolArgs))
    danger = { ...danger, target: restore.target, rowCount: restore.rowCount, reversible: true }
    toolArgs = { ...restore.toolArgs }
    // A restore card shows its words as Backenly's, under Backenly's own
    // measurement. Words a model wrote (a brain run's message) are quoted as the
    // agent's, so "verified lossless" from an agent never reads as Backenly's.
    if (!input.restore) message = `Requested by an agent: ${restore.target}\nThe agent wrote: “${agentWords(input.message)}”`
    composed = true
  }
  // A rollback to a published version, likewise: the card lists the changes
  // Backenly measured it would undo, and approval runs that list or nothing.
  if (danger.tool === 'rollback_deploy') {
    const restore = input.versionRestore ?? (await measuredVersionRestore(input.projectId, input.toolArgs))
    danger = { ...danger, target: restore.target, rowCount: null, reversible: true }
    toolArgs = { ...restore.toolArgs }
    message = input.versionRestore
      ? message
      : `Requested by an agent.\n${restore.detail}\nThe agent wrote: “${agentWords(input.message)}”`
    composed = true
  }

  // A merge is parked with the statements, rules and functions its card lists,
  // pinned, and what they do to production's rows (lib/branches/merge-request.ts),
  // whichever door asked. The card and the pins are always Backenly's own,
  // from the branch as it is now: a merge_branch a model held carried whatever
  // it passed, and pins it copied from a diff would have let it choose what the
  // person was shown. Only a card Backenly's code just built is taken as given.
  // One that cannot happen (no such branch, main moved under it) is refused
  // here, and nothing is queued.
  if (danger.tool === 'merge_branch') {
    const m = input.merge ?? (await (await import('@/lib/branches/merge-request')).mergeRequest(
      input.projectId,
      String(toolArgs.branchId ?? toolArgs.branch ?? ''),
      'Requested by an agent through backend_chat',
    ))
    if (m.kind === 'refused') {
      const refused = m as Extract<MergeRequest, { kind: 'refused' }>
      throw new RequestRefusedError(refused.status, refused.code, refused.error)
    }
    const merge = m as Extract<MergeRequest, { kind: 'ok' }>
    danger = { ...danger, target: merge.target, reversible: true }
    toolArgs = { ...merge.toolArgs }
    message = merge.message
    card = merge.card
    composed = true
  }

  // A function or scheduled job delete names what it deletes as the executor
  // finds it, by id first: the card named the function its `name` gave while
  // the executor deleted the one its `functionId` gave. The request carries
  // that function's id, so approving deletes the function on the card or, if
  // it is gone by then, nothing. A call whose id and name disagree, or that
  // names nothing or nothing there, is refused, whichever door asked, and
  // nothing is queued (lib/branches/live-change-request.ts functionToDelete).
  if (danger.tool === 'delete_ai_function' || danger.tool === 'delete_cron_job') {
    const { functionDeleteTarget, functionToDelete } = await import('@/lib/branches/live-change-request')
    const tool = danger.tool as 'delete_ai_function' | 'delete_cron_job'
    const found = await functionToDelete(input.projectId, tool, toolArgs)
    if (!found.ok) {
      const refused = found as Extract<typeof found, { ok: false }>
      throw new RequestRefusedError(refused.code === 'NOT_FOUND' ? 404 : 400, refused.code, refused.summary)
    }
    const fn = found as Extract<typeof found, { ok: true }>
    danger = { ...danger, target: functionDeleteTarget(tool, fn) }
    toolArgs = { ...toolArgs, [fn.idKey]: fn.id }
  }

  // An agent's change to a protected production's access rules or function
  // code (lib/branches/protection.ts GATED_LIVE_TOOLS) is parked with
  // Backenly's card for the exact call, whichever door asked: every rule as
  // sent, what a template installs, the code's digest and size, or the
  // description Backenly's model writes code from, whole. Words the door
  // passed (a backend_chat turn's message) are kept apart as the agent's, never
  // inside Backenly's text. The pins the card was built against (production's
  // code, a template's resolution) are Backenly's, set here over any the call
  // carried, and checked again when the approved call runs. A call that could
  // not happen (rules the installer refuses, code the runtime refuses) is
  // refused here as the typed door refuses it, and nothing is queued.
  const { GATED_LIVE_TOOLS } = await import('@/lib/branches/protection')
  if (GATED_LIVE_TOOLS.has(danger.tool)) {
    const { checkLiveChange, liveChangeApprovalCard, liveChangeMessage, liveChangeRequest, withoutPins } =
      await import('@/lib/branches/live-change-request')
    toolArgs = withoutPins(toolArgs)
    let live = input.liveChange
    if (!live) {
      const checked = await checkLiveChange(input.projectId, danger.tool, toolArgs, input.userId)
      if (!checked.ok) {
        const refused = checked as Extract<typeof checked, { ok: false }>
        throw new RequestRefusedError(400, refused.code, refused.summary)
      }
      const deploy = (checked as Extract<typeof checked, { ok: true }>).deploy
      live = await liveChangeRequest(input.projectId, danger.tool, toolArgs, { userId: input.userId, deploy })
    }
    danger = { ...danger, target: live.target, rowCount: null, reversible: true }
    toolArgs = { ...toolArgs, ...(live.pins ?? {}) }
    message = liveChangeMessage(live)
    card = liveChangeApprovalCard(live, input.liveChange ? undefined : capped(input.message))
    composed = true
  }

  // A person must be able to read everything an approval runs. A card Backenly
  // composed used to be cut at 4,000 characters with no mark, while approving
  // ran all of it: a merge of six tables with their rules lists more than that,
  // so the last tables' rules and every function went unread. It is stored
  // whole; past CARD_MAX_CHARS it is refused, and nothing is queued. An agent's
  // own words, which run nothing, keep their cap (AGENT_WORDS_MAX_CHARS).
  const longest = Math.max(composed ? message.length : 0, card ? cardLength(card) : 0)
  if (longest > CARD_MAX_CHARS) {
    throw new RequestRefusedError(
      413,
      'REQUEST_TOO_LONG',
      `This request lists ${longest.toLocaleString('en-US')} characters of changes, more than one card can put ` +
        `in front of a person (${CARD_MAX_CHARS.toLocaleString('en-US')}). Nothing was queued. Split it: a branch ` +
        `holding part of the change merges on its own.`,
    )
  }

  // The request's words, its target, its card and its exact call are what the
  // approver reads and what approval runs. A project kept in another region
  // keeps them there, written first under the id the row then takes, and the
  // row keeps the tool, a stand-in for the target and the call's shape
  // (lib/mcp/approval-request-bodies.ts). When the region cannot be written no
  // row is, and this throws: nothing is queued.
  const id = randomUUID()
  const quote = await quotesKeptHere(input.projectId)
  const request = {
    message: composed ? message : message.slice(0, AGENT_WORDS_MAX_CHARS),
    target: danger.target.slice(0, 300),
    toolArgs,
    ...(card ? { card } : {}),
  }
  const stored = quote ? request : await keepApprovalRequest(input.projectId, id, danger.tool, request)
  const storedCard = (stored as { card?: unknown }).card
  const row = await prisma.agentApprovalRequest
    .create({
      data: {
        id,
        projectId: input.projectId,
        userId: input.userId,
        apiKeyId: input.apiKeyId ?? null,
        message: stored.message,
        tool: danger.tool,
        target: stored.target,
        rowCount: danger.rowCount,
        reversible: danger.reversible,
        toolArgs: stored.toolArgs as Prisma.InputJsonValue,
        // None on a regional project's row: its region keeps the card with the rest.
        ...(storedCard ? { card: storedCard as Prisma.InputJsonValue } : {}),
        expiresAt: new Date(Date.now() + APPROVAL_TTL_MS),
      },
    })
    .catch(async (err: unknown) => {
      // A record kept in the region lasts as long as its row, so one whose row
      // could not be written goes again. Nothing is queued either way.
      if (!quote) await forgetApprovalRequests([{ id, projectId: input.projectId }]).catch(() => [])
      throw err
    })

  // The audit copy of the target is left out for a project kept in another
  // region, where it can name a row or a file (lib/data-plane/residency.ts).
  await prisma.auditLog.create({
    data: {
      projectId: input.projectId,
      userId: input.userId,
      action: 'AGENT_APPROVAL_REQUESTED',
      type: 'mcp',
      details: JSON.stringify({
        approvalId: row.id,
        tool: danger.tool,
        ...(quote ? { target: danger.target } : {}),
        rowCount: danger.rowCount,
        at: new Date().toISOString(),
      }),
      timestamp: new Date(),
    },
  }).catch(() => {})

  // The owner is told. The request waits for them and expires, and it used to
  // appear only in the Review Queue, so one nobody looked for simply ran out
  // (AUT-08). Not awaited: a slow mail server must not hold the agent's answer.
  notifyOwnerOfRequest(row).catch(() => {})

  // Also dispatch to configured Slack/Discord approval channels (non-blocking).
  void (async () => {
    const { notifyApprovalChannels } = await import('@/lib/approvals/channels/dispatcher')
    const { consoleApprovalUrl } = await import('@/lib/approvals/channels/types')
    const proj = await prisma.project.findUnique({ where: { id: input.projectId }, select: { name: true } })
    const lines = card?.lines?.length ? card.lines.join('\n') : undefined
    await notifyApprovalChannels({
      kind: 'mcp',
      projectId: input.projectId,
      projectName: proj?.name || input.projectId,
      approvalId: row.id,
      title: `${danger.tool}: ${danger.target}`.slice(0, 120),
      summary: card?.prose || message.slice(0, 1000),
      sqlOrDetails: lines,
      requestedBy: row.apiKeyId ? 'MCP Agent' : 'Backenly',
      riskLevel: danger.reversible ? 'medium' : 'high',
      digestOrVersion: shownDigest(row.id, danger.tool, request),
      handoverSupported: true,
      consoleUrl: consoleApprovalUrl(input.projectId, 'mcp'),
    })
  })().catch(() => {})

  return row
}

/** One notice per burst of requests: see notifyOwnerOfRequest. */
const NOTICE_COALESCE_MS = 10 * 60 * 1000

const NOTICE_SLOT = { type: 'alerting', key: 'last_approval_notice' } as const

/**
 * Claim the project's approval-notice slot, atomically: a compare-and-set on
 * one row, which exactly one concurrent caller wins (as the critical alert's,
 * lib/services/workspace-observer.ts). Free ten minutes after the last notice,
 * or once the owner has read it.
 *
 * It used to look for an unread in-app notice, and with in-app notices turned
 * off for this type there never was one, so every parked call sent its own
 * email.
 */
async function claimApprovalNoticeSlot(projectId: string, userId: string, now: Date): Promise<boolean> {
  await prisma.projectPreference
    .upsert({
      where: { projectId_type_key: { projectId, ...NOTICE_SLOT } },
      create: { projectId, ...NOTICE_SLOT, value: '', confidence: 1, lastSeen: new Date(0) },
      update: {},
    })
    .catch(() => {
      /* a concurrent creator won; the conditional update below still decides */
    })
  // Read since the last notice went out: the next request is news again.
  const read = await prisma.platformNotification.findFirst({
    where: { userId, type: 'approval_requested', readAt: { not: null }, metadata: { path: ['projectId'], equals: projectId } },
    orderBy: { readAt: 'desc' },
    select: { readAt: true },
  })
  const claimed = await prisma.projectPreference.updateMany({
    where: {
      projectId,
      ...NOTICE_SLOT,
      OR: [
        { lastSeen: { lt: new Date(now.getTime() - NOTICE_COALESCE_MS) } },
        ...(read?.readAt ? [{ lastSeen: { lte: read.readAt } }] : []),
      ],
    },
    data: { lastSeen: now, value: now.toISOString() },
  })
  return claimed.count === 1
}

async function notifyOwnerOfRequest(row: { id: string; projectId: string; tool: string; target: string; expiresAt: Date }) {
  const project = await prisma.project.findUnique({ where: { id: row.projectId }, select: { userId: true, name: true } })
  if (!project?.userId) return
  // An agent that parks ten calls in a minute sends one notice, not ten: the
  // Review Queue lists every request. A new notice goes out once the owner has
  // read the last one, or ten minutes after it, whichever channels they chose.
  if (!(await claimApprovalNoticeSlot(row.projectId, project.userId, new Date()))) return
  const { notifyApprovalRequested } = await import('@/lib/notifications/platform')
  await notifyApprovalRequested(project.userId, {
    projectId: row.projectId,
    projectName: project.name,
    approvalId: row.id,
    tool: row.tool,
    // The action only for a project kept in another region: the target can
    // name a row or a file, and the request keeps it (lib/data-plane/residency.ts).
    target: (await quotesKeptHere(row.projectId)) ? row.target : null,
    expiresAt: row.expiresAt,
  })
}

/**
 * Every status a request can carry. `approved` is the moment between the claim
 * and the outcome. `partial` is no longer written: it came from the replay path
 * that approval replaced, when one approval could run several changes. Older
 * rows still carry it, and check_approval reports a row as it was stored.
 */
export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'executed'
  | 'rejected'
  | 'expired'
  | 'failed'
  | 'partial'

/**
 * Grace past EXECUTE_CAP_MS before an 'approved' row is presumed dead. The cap
 * bounds runApprovedCall itself, so a row still 'approved' this long after the
 * decision means the terminal update never ran — a crash or restart mid-run.
 */
const STUCK_APPROVED_GRACE_MS = 2 * 60 * 1000

const STUCK_APPROVED_SUMMARY =
  'Execution never reported back within its ten-minute cap — the server likely ' +
  'restarted mid-run. The outcome is unknown: the operation may have fully or ' +
  'partially applied. Check the change history before asking the agent to retry.'

/**
 * Lazily resolve what a row IS on read — no cron needed for correctness.
 * 'pending' past its TTL is expired. 'approved' is a moment, not a resting
 * state: decideApproval writes the terminal status when runApprovedCall
 * returns, so a row stuck there past cap+grace is reported as failed with an
 * honest summary instead of telling the agent to keep polling forever.
 */
function effectiveView(row: {
  status: string
  expiresAt: Date
  decidedAt: Date | null
  resultSummary: string | null
}): { status: string; resultSummary: string | null } {
  if (row.status === 'pending' && row.expiresAt < new Date()) {
    return { status: 'expired', resultSummary: row.resultSummary }
  }
  if (
    row.status === 'approved' &&
    row.decidedAt &&
    Date.now() - row.decidedAt.getTime() > EXECUTE_CAP_MS + STUCK_APPROVED_GRACE_MS
  ) {
    return { status: 'failed', resultSummary: row.resultSummary ?? STUCK_APPROVED_SUMMARY }
  }
  return { status: row.status, resultSummary: row.resultSummary }
}

/**
 * A project's merge requests that can still run, newest first, each with the
 * branch it names. One counts while it is pending and not past its expiry, or
 * approved and still within the time its run may take (effectiveView): expiry
 * is worked out when a row is read, so an expired request stays `pending` in
 * its row, and counting the raw status kept a branch "waiting for a person"
 * for good, refusing every step staged on it (lib/branches/staged-steps.ts).
 *
 * A project kept in another region keeps the request's call there, its row
 * only the call's shape: the branch is read back from the region. `branchId`
 * is undefined for a request whose region could not be read, which may be any
 * branch's; null for one that names none.
 */
export async function openMergeRequests(
  projectId: string,
): Promise<Array<{ id: string; status: string; branchId: string | null | undefined }>> {
  const rows = await prisma.agentApprovalRequest.findMany({
    where: { projectId, tool: 'merge_branch', status: { in: ['pending', 'approved'] } },
    select: { id: true, status: true, toolArgs: true, expiresAt: true, decidedAt: true, resultSummary: true },
    orderBy: { createdAt: 'desc' },
  })
  const open = rows.filter((r) => {
    const status = effectiveView(r).status
    return status === 'pending' || status === 'approved'
  })
  if (open.length === 0) return []
  const read = await withApprovalRequests(projectId, open)
  return read.map((r) => {
    if (!r.readable) return { id: r.id, status: r.status, branchId: undefined }
    const args = (r.toolArgs ?? {}) as Record<string, unknown>
    return { id: r.id, status: r.status, branchId: typeof args.branchId === 'string' ? args.branchId : null }
  })
}

/** Poll shape returned to the agent — never leaks approver identity. */
export async function getApprovalForProject(projectId: string, id: string) {
  const found = await prisma.agentApprovalRequest.findFirst({
    where: { id, projectId },
  })
  if (!found) return null
  // A regional project's request keeps its target in its region, read back for
  // the agent that made it; when the region cannot be read, the row's stand-in
  // and `readable: false` (lib/mcp/approval-request-bodies.ts).
  const [row] = await withApprovalRequests(projectId, [found])
  const view = effectiveView(row)
  return {
    id: row.id,
    status: view.status,
    tool: row.tool,
    target: row.target,
    readable: row.readable,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    resultSummary: view.resultSummary,
  }
}

/**
 * The other kind of parked request: an executor-gated medium/high action the
 * chat door queued as an `ai_action_pending` HealthFinding (Review Queue,
 * Autonomy page). check_approval resolves these too, so a parked action has
 * an id the agent can poll instead of vanishing from its point of view.
 */
export async function getParkedActionForProject(projectId: string, id: string) {
  const found = await prisma.healthFinding.findFirst({
    where: { id, projectId, type: 'ai_action_pending' },
  })
  if (!found) return null
  // A regional project's parked action keeps its target in its region, read
  // back for the agent that asked for it; when the region cannot be read the
  // target is not given, rather than its stand-in
  // (lib/operational-memory/held-action-targets.ts).
  const [row] = await withHeldActions(projectId, [found])
  const details = (row.details as Record<string, unknown> | null) ?? {}
  const statusMap: Record<string, string> = {
    pending_approval: 'pending',
    applied: 'executed',
    auto_fixed: 'executed',
    dismissed: 'rejected',
    stale: 'expired',
  }
  return {
    id: row.id,
    kind: 'parked_action' as const,
    status: statusMap[row.status] ?? row.status,
    tool:
      typeof details.executorAction === 'string'
        ? details.executorAction
        : typeof details.title === 'string'
          ? details.title
          : row.type,
    target: typeof details.location === 'string' && details.keptInRegion !== true ? details.location : null,
    createdAt: row.detectedAt.toISOString(),
    resultSummary: null,
  }
}

export async function listApprovals(projectId: string) {
  const found = await prisma.agentApprovalRequest.findMany({
    where: { projectId },
    orderBy: { createdAt: 'desc' },
    take: 50,
  })
  // A regional project's requests keep their words and targets in its region,
  // read back for the approver; when the region cannot be read, the rows as
  // stored and `readable: false` (lib/mcp/approval-request-bodies.ts).
  const rows = await withApprovalRequests(projectId, found)
  return Promise.all(rows.map(async (r) => {
    const view = effectiveView(r)
    const pending = view.status === 'pending' && r.readable
    // Backenly's card as data, when the request has one: the Review Queue
    // renders its parts apart and parses nothing (lib/mcp/approval-card.ts).
    const card = r.readable ? parseApprovalCard(r.card) : null
    return {
      ...(card ? { card } : {}),
      id: r.id,
      status: view.status,
      tool: r.tool,
      target: r.target,
      // Who asked: a coding agent's key, or Backenly itself (a change that failed
      // its checks and could not be recovered without a person).
      requestedBy: r.apiKeyId ? ('agent' as const) : ('backenly' as const),
      // The change a restore request is about, so the inbox can link to it.
      changeId: r.tool === 'revert_schema_change' ? restoreRequestChangeId(r.toolArgs) : null,
      // The published version a rollback request restores the backend to.
      version: r.tool === 'rollback_deploy' ? versionOf(r.toolArgs) : null,
      rowCount: r.rowCount,
      reversible: r.reversible,
      message: r.message,
      createdAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      decidedAt: r.decidedAt?.toISOString() ?? null,
      executedAt: r.executedAt?.toISOString() ?? null,
      resultSummary: view.resultSummary,
      /** False when the card can show only stand-ins: its request cannot be approved from it. */
      readable: r.readable,
      /** What an approval of this card sends back (decideApproval's shownDigest). */
      shownDigest: pending ? digestOf(r) : null,
      /**
       * The code each function the request deploys runs, as the card names it
       * by sha256 and size: a person reads the code before approving it, not
       * its digest alone.
       */
      ...(pending ? await functionCodeOf(r).then((code) => (code.length ? { functionCode: code } : {})) : {}),
    }
  }))
}

/**
 * The code a pending request deploys: a parked deploy_code's own code, the
 * functions a merge's approval pins (each staged step whose digest it lists),
 * or the endpoints a parked generate_api registers (generated again, and only
 * those whose code is the code its card pins). Read from the exact call, never
 * from the card's words.
 */
async function functionCodeOf(r: { projectId: string; tool: string; toolArgs: unknown }): Promise<Array<{ name: string; sha256: string; code: string }>> {
  if (r.tool !== 'deploy_function_code' && r.tool !== 'merge_branch' && r.tool !== 'generate_api') return []
  const args = (r.toolArgs ?? {}) as Record<string, unknown>
  const { endpointPin } = await import('@/lib/services/domain-endpoints')
  // An endpoint's code, and for a rewrite the code it replaces, which the card names by sha256 too.
  const endpointCode = (p: import('@/lib/services/domain-endpoints').PlannedEndpoint) => [
    { name: p.name, sha256: p.sha256, code: p.code },
    ...(p.effect === 'refresh' && p.replaces ? [{ name: `${p.name}, the code it replaces`, sha256: p.replaces.sha256, code: p.replaces.code }] : []),
  ]
  if (r.tool === 'generate_api') {
    if (typeof args.tableName !== 'string' || !Array.isArray(args.approvedEndpoints)) return []
    const pinned = new Set((args.approvedEndpoints as unknown[]).map(String))
    const { planDomainEndpoints } = await import('@/lib/services/domain-endpoints')
    return (await planDomainEndpoints(r.projectId, args.tableName))
      .filter((p) => pinned.has(endpointPin(p)))
      .flatMap(endpointCode)
  }
  const { codeDigest, stepDigest } = await import('@/lib/branches/staged-steps')
  if (r.tool === 'deploy_function_code' && typeof args.code === 'string') {
    return [{ name: String(args.name ?? ''), sha256: codeDigest(args.code), code: args.code }]
  }
  if (r.tool === 'merge_branch' && typeof args.branchId === 'string') {
    const pinned = new Set(Array.isArray(args.approvedSteps) ? (args.approvedSteps as unknown[]).map(String) : [])
    const steps = pinned.size
      ? await prisma.workspaceBranchStep.findMany({ where: { branchId: args.branchId, kind: 'function' }, orderBy: { seq: 'asc' } })
      : []
    const staged = steps
      .filter((s) => pinned.has(stepDigest(s.tool, (s.args ?? {}) as Record<string, unknown>)))
      .map((s) => {
        const a = (s.args ?? {}) as Record<string, unknown>
        const code = typeof a.code === 'string' ? a.code : ''
        return { name: String((s.shown as { name?: unknown } | null)?.name ?? a.name ?? ''), sha256: codeDigest(code), code }
      })
    // The endpoints Backenly generates for the tables the merge creates, as
    // its approval pins them (lib/branches/merge-request.ts), generated again
    // from the branch's statements: only those whose code is the code pinned.
    const endpoints = Array.isArray(args.approvedEndpoints)
      ? await (async () => {
          const wanted = new Set((args.approvedEndpoints as unknown[]).map(String))
          const { diffBranch, tablesTheMergeCreates } = await import('@/lib/branches/engine')
          const diff = await diffBranch(r.projectId, args.branchId as string)
          if (!diff.ok) return []
          const created = await tablesTheMergeCreates(diff as Extract<typeof diff, { ok: true }>)
          const { planEndpointsForNewTables } = await import('@/lib/services/domain-endpoints')
          const planned = await planEndpointsForNewTables(r.projectId, created)
          return planned.filter((p) => wanted.has(`${p.table}/${endpointPin(p)}`)).flatMap(endpointCode)
        })().catch(() => [])
      : []
    return [...staged, ...endpoints]
  }
  return []
}

function versionOf(toolArgs: unknown): number | null {
  const v = (toolArgs as { version?: unknown } | null)?.version
  return typeof v === 'number' && Number.isInteger(v) ? v : null
}

/** The digest of a request as a card shows it, or null when none can be made. */
function digestOf(row: { id: string; tool: string; message: string; target: string; toolArgs: unknown; card?: unknown }): string | null {
  try {
    return shownDigest(row.id, row.tool, row)
  } catch {
    return null
  }
}

export async function decideApproval(input: {
  projectId: string
  approvalId: string
  approverUserId: string
  decision: 'approve' | 'reject'
  /**
   * The digest of the request as its card showed it (listApprovals'
   * `shownDigest`). Required to approve a regional project's request, whose
   * card is read from its region; checked for any request whenever it is given.
   */
  shownDigest?: string
  via?: 'slack' | 'discord' | 'console'
}): Promise<{
  ok: boolean
  status: string
  error?: string
  resultSummary?: string
  /** The project's region, which keeps the request's call, could not be reached: nothing ran, and it is still waiting. */
  regionUnavailable?: boolean
}> {
  const row = await prisma.agentApprovalRequest.findFirst({
    where: { id: input.approvalId, projectId: input.projectId },
  })
  if (!row) return { ok: false, status: 'missing', error: 'Approval request not found' }

  const current = effectiveView(row).status
  if (current !== 'pending') {
    return { ok: false, status: current, error: `Request is ${current}, not pending` }
  }

  // A restore rewrites production, so deciding one takes the same authority as
  // running one from the console: admin rights on the project, not access.
  // Declining one is a decision too (it keeps a change that failed its checks),
  // so it takes the same.
  if (RESTORE_TOOLS.has(row.tool)) {
    const { canAdministerProject } = await import('@/lib/edition/guard')
    if (!(await canAdministerProject(input.approverUserId, input.projectId))) {
      return { ok: false, status: 'forbidden', error: 'Only a project admin can decide whether to restore a previous state.' }
    }
  }

  if (input.decision === 'reject') {
    await prisma.agentApprovalRequest.update({
      where: { id: row.id },
      data: { status: 'rejected', decidedBy: input.approverUserId, decidedAt: new Date() },
    })
    await auditDecision(input, row.tool, row.target, 'AGENT_APPROVAL_REJECTED')
    // Declining Backenly's own request to recover a change that failed its
    // checks is a decision to keep it. Declining an agent's request is not: it
    // answers that request only, and a recovery Backenly is waiting on keeps
    // waiting for its own answer. Backenly's requests are the ones no agent key
    // made (listApprovals' `requestedBy`); a project kept in another region
    // keeps the call's shape on its row, the change's id in it.
    if (row.tool === 'revert_schema_change' && !row.apiKeyId) {
      const changeId = restoreRequestChangeId(row.toolArgs)
      if (changeId) {
        const { keepChange } = await import('@/lib/changes/recovery')
        await keepChange(input.projectId, changeId, input.approverUserId, { via: 'approval' }).catch(() => {})
      }
    }
    return { ok: true, status: 'rejected' }
  }

  // The request as it would run: its row, or the record its project's region
  // keeps, where a regional project's request keeps its words and exact call
  // and its row only their shape (lib/mcp/approval-request-bodies.ts). Read
  // before the request is claimed, and never replaced by that shape. A region
  // that cannot be reached decides nothing: the request keeps waiting, to be
  // approved again once the region answers. A region that answers without the
  // call closes the request unrun, and the agent asking again makes a new
  // request whose call can be read.
  const read = await requestAsKept(input.projectId, row)
  if ('unreadable' in read) {
    if (read.unreadable === 'unreachable') {
      return { ok: false, status: 'pending', error: REGION_UNREACHABLE, regionUnavailable: true }
    }
    return closeUnrun(input, row, CALL_MISSING_SUMMARY, 'AGENT_APPROVAL_UNREADABLE_REFUSED')
  }

  // What runs is what the approver was shown. A regional project's card is
  // read from its region, so its approval must carry the digest of what that
  // card showed: one that does not, or that the request no longer matches,
  // runs nothing, and the request keeps waiting for an approval that does.
  const boundToCard = read.keptInRegion || input.shownDigest !== undefined
  if (boundToCard && !matchesShown(input.shownDigest, row.id, row.tool, read.request)) {
    return { ok: false, status: 'pending', error: NOT_AS_SHOWN }
  }
  const exactArgs = read.request.toolArgs

  // A request that does not name its exact call cannot be executed safely:
  // the only thing left to run would be the request's MESSAGE, and replaying a
  // message runs whatever the model chooses, not the operation the human read.
  // Such rows predate exact-call approvals. Close them, unrun, and say why.
  const isExact = !!exactArgs && typeof exactArgs === 'object' && !Array.isArray(exactArgs)
  if (!isExact) return closeUnrun(input, row, UNBOUND_SUMMARY, 'AGENT_APPROVAL_UNBOUND_REFUSED')

  // Claim atomically so a double-click / second tab cannot execute twice.
  const claimed = await prisma.agentApprovalRequest.updateMany({
    where: { id: row.id, status: 'pending' },
    data: { status: 'approved', decidedBy: input.approverUserId, decidedAt: new Date() },
  })
  if (claimed.count === 0) {
    const fresh = await prisma.agentApprovalRequest.findUnique({ where: { id: row.id } })
    return { ok: false, status: fresh?.status ?? 'unknown', error: 'Already decided elsewhere' }
  }
  await auditDecision(input, row.tool, row.target, 'AGENT_APPROVAL_GRANTED')

  // The exact call, verbatim. The approver's identity carries the authority;
  // `destructiveConfirmed` tells the executor its own confirmation gate is
  // already satisfied for THIS call, which a human just read and approved.
  // Every change it makes to production is recorded as the approver's decision
  // on the requester's call (lib/changes/attribution.ts), so the change history
  // can say both.
  const { withChangeAttribution } = await import('@/lib/changes/attribution')
  // A call that writes with Backenly's model (a generate_function parked on a
  // protected production) holds and is charged the project's AI credits, as
  // the same call is on the MCP tool route. Any other approved call makes no
  // model call and is charged nothing.
  const { createTokenScope, runInTokenScope } = await import('@/lib/ai/token-meter')
  const tokenScope = createTokenScope({ projectId: input.projectId })
  const outcome = await withChangeAttribution(
    { source: 'approval', actorUserId: input.approverUserId, apiKeyId: row.apiKeyId },
    () => runInTokenScope(tokenScope, () => runApprovedCall(row.tool, exactArgs as Record<string, unknown>, {
      projectId: input.projectId,
      userId: input.approverUserId,
      sessionToken: undefined,
      destructiveConfirmed: true,
      createdThisTurn: new Set<string>(),
    })),
  )
  if (tokenScope.tokens > 0 || tokenScope.holds.length > 0) {
    Promise.all([import('@/lib/entitlements/credit-holds'), import('@/lib/usage/account')])
      .then(async ([{ closeCreditTurn }, { creditAccountOf }]) =>
        closeCreditTurn(await creditAccountOf(input.projectId), tokenScope, tokenScope.tokens),
      )
      .catch(() => {})
  }
  // The approver gets the full result now. What is stored for later readers is
  // the status alone for a project kept in another region, whose result can
  // quote its rows (lib/data-plane/residency.ts).
  const stored = (await quotesKeptHere(input.projectId)) ? storableResultSummary(outcome.summary) : NOT_QUOTED
  await prisma.agentApprovalRequest.update({
    where: { id: row.id },
    data: { status: outcome.status, executedAt: new Date(), resultSummary: stored },
  })
  return { ok: outcome.status === 'executed', status: outcome.status, resultSummary: outcome.summary }
}

const UNBOUND_SUMMARY =
  'Not executed. This request was raised before approvals were bound to one exact operation, ' +
  'so approving it could not guarantee that what ran is what you read. Nothing was changed. ' +
  'Ask the agent to request the operation again; the new request will carry the exact call.'

const ASK_AGAIN =
  'Ask your agent to make the change again: it will be held again, as a new request, for your approval.'

/** Why an approval that did not match what its card showed ran nothing. */
const NOT_AS_SHOWN =
  'Not run. This approval does not match the request as it is kept now, so nothing was changed and the ' +
  'request is still waiting. Refresh the Review Queue, review it and approve it again.'

/** Why an approval ran nothing while the region keeping the request's call could not be reached. */
const REGION_UNREACHABLE =
  'Not run. This request’s exact call is kept in the project’s region, which could not be reached, so nothing ' +
  'was changed and the request is still waiting. Approve it again once the region answers.'

/** Why an approved request closed unrun when its region answered without its call. */
const CALL_MISSING_SUMMARY =
  'Not executed. This request’s exact call was not found in the project’s region, so nothing was changed. ' +
  ASK_AGAIN

/**
 * Close an approved request without running anything, and say why. It is never
 * claimed: the request goes from pending to failed, so it is not marked
 * approved and nothing can run it. The summary is the platform's own words.
 */
async function closeUnrun(
  input: { projectId: string; approvalId: string; approverUserId: string },
  row: { id: string; tool: string; target: string },
  summary: string,
  action: ApprovalAuditAction,
): Promise<{ ok: boolean; status: string; error?: string; resultSummary?: string }> {
  const closed = await prisma.agentApprovalRequest.updateMany({
    where: { id: row.id, status: 'pending' },
    data: {
      status: 'failed',
      decidedBy: input.approverUserId,
      decidedAt: new Date(),
      resultSummary: summary,
    },
  })
  if (closed.count === 0) {
    const fresh = await prisma.agentApprovalRequest.findUnique({ where: { id: row.id } })
    return { ok: false, status: fresh?.status ?? 'unknown', error: 'Already decided elsewhere' }
  }
  await auditDecision(input, row.tool, row.target, action)
  return { ok: false, status: 'failed', resultSummary: summary }
}

type ApprovalAuditAction =
  | 'AGENT_APPROVAL_GRANTED'
  | 'AGENT_APPROVAL_REJECTED'
  /** Approved, but the request named no exact call, so nothing was run. */
  | 'AGENT_APPROVAL_UNBOUND_REFUSED'
  /** Approved, but the project's region, which keeps its exact call, had no record of it, so nothing was run. */
  | 'AGENT_APPROVAL_UNREADABLE_REFUSED'

async function auditDecision(
  input: { projectId: string; approverUserId: string; approvalId: string; via?: 'slack' | 'discord' | 'console' },
  tool: string,
  target: string,
  action: ApprovalAuditAction,
) {
  // No copy of the target for a project kept in another region, where the
  // request's own record keeps it (lib/data-plane/residency.ts).
  const quote = await quotesKeptHere(input.projectId)
  await prisma.auditLog.create({
    data: {
      projectId: input.projectId,
      userId: input.approverUserId,
      action,
      type: 'mcp',
      details: JSON.stringify({
        approvalId: input.approvalId,
        tool,
        ...(quote ? { target } : {}),
        ...(input.via ? { via: input.via } : {}),
        at: new Date().toISOString(),
      }),
      timestamp: new Date(),
    },
  }).catch(() => {})
}

/**
 * Run an approved exact call: the tool and arguments the human read, verbatim,
 * with destructive confirmation, and no model anywhere in the path.
 *
 * `executed` requires the tool to report success AND not to have stopped for a
 * further confirmation. An executor can answer `ok` while only returning its
 * own confirmation prompt (`needsUser`); counting that as executed would tell
 * the agent a deploy shipped when it did not.
 *
 * `dispatch` is injectable so this can be tested without a database; in
 * production it is the brain's own dispatcher.
 */
export async function runApprovedCall(
  tool: string,
  args: Record<string, unknown>,
  ctx: ToolDispatchContext,
  dispatch: (name: string, args: Record<string, unknown>, ctx: ToolDispatchContext) => Promise<ToolResult> = dispatchTool,
  capMs: number = EXECUTE_CAP_MS,
): Promise<{ status: 'executed' | 'failed'; summary: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Approved execution exceeded ${Math.round(capMs / 1000)}s`)),
        capMs,
      )
      timer.unref?.()
    })
    const result = await Promise.race([dispatch(tool, args, ctx), timeout])
    if (result.ok && !result.needsUser) return { status: 'executed', summary: result.summary }
    if (result.ok) {
      return {
        status: 'failed',
        summary:
          `The approved call stopped for a further confirmation instead of running: ${result.summary}\n\n` +
          `Nothing was applied. Raise the request again once whatever it asks for is in place.`,
      }
    }
    // A governed change Backenly restored and verified is known to have left
    // nothing behind, and its summary says so (lib/ai/minimal-executor.ts):
    // adding "not known" contradicted it (production audit, 2026-12-04).
    if (result.code === 'CHANGE_RECOVERED') {
      return {
        status: 'failed',
        summary: `${result.summary}\n\nNothing from the approved call is in effect. Fix what failed before raising it again.`,
      }
    }
    // Not "nothing was applied": a deploy, a merge or a data migration can stop
    // part-way, and nothing here can tell which of its steps took effect.
    return {
      status: 'failed',
      summary:
        `${result.summary}\n\nThe approved call reported failure. Whether any part of it took effect ` +
        `is not known here, so read the current state before raising it again.`,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { status: 'failed', summary: `${message}\n\nThe approved call did not complete. Read the current state before asking again.` }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * A result summary as it may be PERSISTED.
 *
 * `resultSummary` is served forever: `listApprovals` hands it to every project
 * member on the Review Queue, and `check_approval` hands it to the agent's key.
 * An executor summary can carry a credential — executeRotateKey prints the new
 * key under "copy now — shown once" — and storing that summary made "once"
 * mean "until the row is deleted". The live response to the approving admin
 * keeps the raw summary; what is stored never may.
 */
export function storableResultSummary(summary: string): string {
  return withholdSecrets(summary).slice(0, 2000)
}

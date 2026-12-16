/**
 * Unified Out-of-Band Approval Dispatcher & Decision Executor.
 * Sends interactive approval cards to configured Slack/Discord channels and
 * executes verified human decisions across MCP, HealthFinding, and Evolution queues.
 */

import { prisma } from '@/lib/db/prisma'
import { decrypt } from '@/lib/services/encryption'
import { canAdministerProject, canWriteProject } from '@/lib/edition/guard'
import { postSlackApprovalCard } from './slack'
import { postDiscordApprovalCard } from './discord'
import type { ApprovalDecision, ApprovalKind, ApprovalNotificationPayload } from './types'

function isMissingTable(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string } } | null
  return e?.code === 'P2021' || e?.meta?.code === '42P01'
}

export async function notifyApprovalChannels(payload: ApprovalNotificationPayload): Promise<void> {
  try {
    const channel = await prisma.projectApprovalChannel.findUnique({
      where: { projectId: payload.projectId },
    })
    if (!channel) return

    const tasks: Array<Promise<unknown>> = []
    if (channel.slackEnabled && channel.slackChannelId && channel.slackBotTokenEnc) {
      const token = decrypt(channel.slackBotTokenEnc)
      tasks.push(postSlackApprovalCard(token, channel.slackChannelId, payload))
    }
    if (channel.discordEnabled && channel.discordChannelId && channel.discordBotTokenEnc) {
      const token = decrypt(channel.discordBotTokenEnc)
      tasks.push(postDiscordApprovalCard(token, channel.discordChannelId, payload))
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks)
    }
  } catch (err) {
    if (!isMissingTable(err)) {
      console.warn('[approval-channels] notify failed:', (err as Error)?.message || err)
    }
  }
}

export async function executeChannelDecision(input: {
  projectId: string
  kind: ApprovalKind
  approvalId: string
  decision: 'approve' | 'reject'
  approverUserId: string
  digestOrVersion?: string
}): Promise<{ ok: boolean; message: string }> {
  if (input.kind === 'mcp' || input.kind === 'architecture') {
    if (!(await canAdministerProject(input.approverUserId, input.projectId))) {
      return { ok: false, message: 'Only project admins can approve or dismiss this change.' }
    }
  } else {
    if (!(await canWriteProject(input.approverUserId, input.projectId))) {
      return { ok: false, message: 'Only project developers or admins can decide health repairs.' }
    }
  }

  if (input.approvalId === 'test-card') {
    return {
      ok: true,
      message:
        input.decision === 'approve'
          ? 'Test card "Approve & Run" callback verified.'
          : 'Test card "Dismiss" callback verified.',
    }
  }

  if (input.kind === 'mcp') {
    const { decideApproval } = await import('@/lib/mcp/approvals')
    const res = await decideApproval({
      projectId: input.projectId,
      approvalId: input.approvalId,
      approverUserId: input.approverUserId,
      decision: input.decision,
      shownDigest: input.digestOrVersion,
    })
    if (!res.ok) {
      return { ok: false, message: res.error || `Approval failed (${res.status})` }
    }
    return {
      ok: true,
      message: input.decision === 'approve' ? res.resultSummary || 'Executed successfully.' : 'Dismissed.',
    }
  }

  if (input.kind === 'architecture') {
    const { approveRequest, dismissRequest } = await import('@/lib/evolution-engine/engine')
    if (input.decision === 'approve') {
      if (!input.digestOrVersion) {
        return { ok: false, message: 'Missing planVersion for architecture evolution approval.' }
      }
      const res = await approveRequest({
        projectId: input.projectId,
        findingId: input.approvalId,
        planVersion: input.digestOrVersion,
        userId: input.approverUserId,
      })
      if (res.ok) {
        return { ok: true, message: 'Architecture change approved and started.' }
      }
      return { ok: false, message: ('error' in res ? res.error : undefined) || 'Approval refused.' }
    }
    const res = await dismissRequest({
      projectId: input.projectId,
      findingId: input.approvalId,
      userId: input.approverUserId,
    })
    if (res.ok) {
      return { ok: true, message: 'Architecture proposal dismissed.' }
    }
    return { ok: false, message: ('error' in res ? res.error : undefined) || 'Dismiss refused.' }
  }

  // health_finding
  const finding = await prisma.healthFinding.findFirst({
    where: { id: input.approvalId, projectId: input.projectId },
  })
  if (!finding) return { ok: false, message: 'Health finding not found.' }
  if (finding.status !== 'pending_approval') {
    return { ok: false, message: `Finding is already ${finding.status}.` }
  }

  if (input.decision === 'reject') {
    await prisma.healthFinding.update({
      where: { id: finding.id },
      data: { status: 'dismissed' },
    })
    return { ok: true, message: 'Health finding dismissed.' }
  }

  const { executeApprovedFix } = await import('@/lib/core/auto-fix-engine')
  const outcome = await executeApprovedFix(finding.id, input.approverUserId)
  return {
    ok: outcome.success,
    message: outcome.success ? 'Autonomy repair executed and verified.' : outcome.message || 'Repair failed.',
  }
}

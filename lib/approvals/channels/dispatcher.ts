/**
 * Unified Out-of-Band Approval Dispatcher & Decision Executor.
 * Sends interactive approval cards to configured Slack/Discord channels (with
 * risk/type routing) and executes verified human decisions across MCP,
 * HealthFinding, and Evolution queues.
 */

import { prisma } from '@/lib/db/prisma'
import { decrypt } from '@/lib/services/encryption'
import { canAdministerProject, canWriteProject } from '@/lib/edition/guard'
import { postSlackApprovalCard } from './slack'
import { postDiscordApprovalCard } from './discord'
import type { ApprovalKind, ApprovalNotificationPayload } from './types'

function isMissingTable(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string } } | null
  return e?.code === 'P2021' || e?.meta?.code === '42P01'
}

export function pickTargetChannel(
  defaultId: string | null,
  highRiskId: string | null,
  autonomyId: string | null,
  payload: Pick<ApprovalNotificationPayload, 'riskLevel' | 'kind'>,
): string | null {
  if (payload.riskLevel === 'high' && highRiskId) return highRiskId
  if ((payload.kind === 'health_finding' || payload.kind === 'architecture') && autonomyId) {
    return autonomyId
  }
  return defaultId
}

export async function notifyApprovalChannels(payload: ApprovalNotificationPayload): Promise<void> {
  try {
    const channel = await prisma.projectApprovalChannel.findUnique({
      where: { projectId: payload.projectId },
    })
    if (!channel) return

    const tasks: Array<Promise<unknown>> = []
    const slackTarget = pickTargetChannel(
      channel.slackChannelId,
      channel.slackHighRiskChannelId,
      channel.slackAutonomyChannelId,
      payload,
    )
    if (channel.slackEnabled && slackTarget && channel.slackBotTokenEnc) {
      const token = decrypt(channel.slackBotTokenEnc)
      tasks.push(postSlackApprovalCard(token, slackTarget, payload))
    }

    const discordTarget = pickTargetChannel(
      channel.discordChannelId,
      channel.discordHighRiskChannelId,
      channel.discordAutonomyChannelId,
      payload,
    )
    if (channel.discordEnabled && discordTarget && channel.discordBotTokenEnc) {
      const token = decrypt(channel.discordBotTokenEnc)
      tasks.push(postDiscordApprovalCard(token, discordTarget, payload))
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
  via?: 'slack' | 'discord'
}): Promise<{ ok: boolean; message: string; durationMs?: number }> {
  const startedAt = Date.now()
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
      durationMs: Date.now() - startedAt,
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
      via: input.via,
    })
    const durationMs = Date.now() - startedAt
    if (!res.ok) {
      return { ok: false, durationMs, message: res.error || `Approval failed (${res.status})` }
    }
    return {
      ok: true,
      durationMs,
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
      const durationMs = Date.now() - startedAt
      if (res.ok) {
        return { ok: true, durationMs, message: 'Architecture change approved and started.' }
      }
      return { ok: false, durationMs, message: ('error' in res ? res.error : undefined) || 'Approval refused.' }
    }
    const res = await dismissRequest({
      projectId: input.projectId,
      findingId: input.approvalId,
      userId: input.approverUserId,
    })
    const durationMs = Date.now() - startedAt
    if (res.ok) {
      return { ok: true, durationMs, message: 'Architecture proposal dismissed.' }
    }
    return { ok: false, durationMs, message: ('error' in res ? res.error : undefined) || 'Dismiss refused.' }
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
    return { ok: true, durationMs: Date.now() - startedAt, message: 'Health finding dismissed.' }
  }

  const { executeApprovedFix } = await import('@/lib/core/auto-fix-engine')
  const outcome = await executeApprovedFix(finding.id, input.approverUserId)
  return {
    ok: outcome.success,
    durationMs: Date.now() - startedAt,
    message: outcome.success ? 'Autonomy repair executed and verified.' : outcome.message || 'Repair failed.',
  }
}

export interface PendingSlashItem {
  id: string
  kind: ApprovalKind
  title: string
  target: string
  createdAt: string
}

export async function getChannelSlashSummary(projectId: string): Promise<{
  projectName: string
  pending: PendingSlashItem[]
}> {
  const [project, mcpPending, healthPending] = await Promise.all([
    prisma.project.findUnique({ where: { id: projectId }, select: { name: true } }),
    prisma.agentApprovalRequest.findMany({
      where: { projectId, status: 'pending', expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: { id: true, tool: true, target: true, createdAt: true },
    }),
    prisma.healthFinding.findMany({
      where: { projectId, status: 'pending_approval' },
      orderBy: { detectedAt: 'desc' },
      take: 5,
      select: { id: true, type: true, details: true, detectedAt: true },
    }),
  ])

  const pending: PendingSlashItem[] = [
    ...mcpPending.map((r) => ({
      id: r.id,
      kind: 'mcp' as const,
      title: `${r.tool}: ${r.target}`,
      target: r.target,
      createdAt: r.createdAt.toISOString(),
    })),
    ...healthPending.map((h) => {
      const d = (h.details as Record<string, unknown> | null) ?? {}
      const title = typeof d.title === 'string' ? d.title : h.type
      return {
        id: h.id,
        kind: (h.type === 'architecture_evolution' ? 'architecture' : 'health_finding') as ApprovalKind,
        title,
        target: h.type,
        createdAt: h.detectedAt.toISOString(),
      }
    }),
  ].slice(0, 5)

  return {
    projectName: project?.name || projectId,
    pending,
  }
}

export async function getHandoverContext(
  projectId: string,
  kind: ApprovalKind,
  approvalId: string,
): Promise<{ title?: string; summary?: string; sqlOrDetails?: string }> {
  if (approvalId === 'test-card') {
    return {
      title: 'Test Approval Card (Slack / Discord Connectivity Check)',
      summary: 'Connectivity check from Backenly Project Settings. No database changes are queued.',
      sqlOrDetails: '-- SELECT 1; (test card only)',
    }
  }
  try {
    if (kind === 'mcp') {
      const row = await prisma.agentApprovalRequest.findFirst({
        where: { id: approvalId, projectId },
        select: { tool: true, target: true, message: true, card: true },
      })
      if (!row) return {}
      const card = (row.card as { prose?: string; lines?: string[] } | null) ?? null
      return {
        title: `${row.tool}: ${row.target}`,
        summary: card?.prose || row.message.slice(0, 350),
        sqlOrDetails: card?.lines?.length ? card.lines.join('\n') : undefined,
      }
    }
    const finding = await prisma.healthFinding.findFirst({
      where: { id: approvalId, projectId },
      select: { type: true, details: true },
    })
    if (!finding) return {}
    const d = (finding.details as Record<string, unknown> | null) ?? {}
    return {
      title: typeof d.title === 'string' ? d.title : finding.type,
      summary: typeof d.description === 'string' ? d.description.slice(0, 350) : undefined,
      sqlOrDetails: typeof d.sql === 'string' ? d.sql : undefined,
    }
  } catch {
    return {}
  }
}

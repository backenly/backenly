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

  if (input.kind === 'branch_merge') {
    if (input.decision === 'reject') {
      return { ok: true, durationMs: Date.now() - startedAt, message: 'Branch merge cancelled.' }
    }
    const { mergeBranch } = await import('@/lib/branches/engine')
    const res = await mergeBranch(input.projectId, input.approverUserId, input.approvalId)
    const durationMs = Date.now() - startedAt
    if (res && typeof res === 'object' && 'success' in res && res.success) {
      return { ok: true, durationMs, message: 'Branch merged into production main.' }
    }
    const errMsg =
      res && typeof res === 'object' && 'error' in res && typeof res.error === 'string'
        ? res.error
        : 'Branch merge failed or requires console review.'
    return { ok: false, durationMs, message: errMsg }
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
  handoverSupported: boolean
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

  const { hasHealthFindingHandover } = await import('./types')
  const pending: PendingSlashItem[] = [
    ...mcpPending.map((r) => ({
      id: r.id,
      kind: 'mcp' as const,
      title: `${r.tool}: ${r.target}`,
      target: r.target,
      handoverSupported: true,
      createdAt: r.createdAt.toISOString(),
    })),
    ...healthPending.map((h) => {
      const d = (h.details as Record<string, unknown> | null) ?? {}
      const title = typeof d.title === 'string' ? d.title : h.type
      const kind = (h.type === 'architecture_evolution' ? 'architecture' : 'health_finding') as ApprovalKind
      return {
        id: h.id,
        kind,
        title,
        target: h.type,
        handoverSupported: kind === 'health_finding' && hasHealthFindingHandover(d),
        createdAt: h.detectedAt.toISOString(),
      }
    }),
  ].slice(0, 5)

  return {
    projectName: project?.name || projectId,
    pending,
  }
}

export interface HistorySlashItem {
  seq: number
  summary: string
  status: string
  actor: string
  via?: 'slack' | 'discord'
  createdAt: string
}

export async function getChannelHistorySummary(projectId: string): Promise<{
  projectName: string
  changes: HistorySlashItem[]
}> {
  const [{ listChanges }, project, approvalLogs] = await Promise.all([
    import('@/lib/changes/history'),
    prisma.project.findUnique({ where: { id: projectId }, select: { name: true } }),
    prisma.auditLog.findMany({
      where: {
        projectId,
        type: 'mcp_approval',
        action: { in: ['mcp_approval_approved', 'mcp_approval_rejected'] },
      },
      orderBy: { timestamp: 'desc' },
      take: 25,
      select: { details: true, userId: true, timestamp: true },
    }),
  ])

  const { changes } = await listChanges(projectId, { limit: 5 })
  const viaLogs = approvalLogs
    .map((l) => {
      try {
        const parsed = JSON.parse(l.details) as { via?: string; target?: string }
        return {
          via: parsed.via === 'slack' || parsed.via === 'discord' ? parsed.via : undefined,
          target: parsed.target,
          ts: l.timestamp.getTime(),
        }
      } catch {
        return null
      }
    })
    .filter((v): v is { via: 'slack' | 'discord' | undefined; target: string | undefined; ts: number } => Boolean(v?.via))

  return {
    projectName: project?.name || projectId,
    changes: changes.map((c) => {
      const createdMs = new Date(c.createdAt).getTime()
      const matchedVia = viaLogs.find((v) => Math.abs(v.ts - createdMs) < 120_000)?.via
      return {
        seq: c.seq,
        summary: String(c.summary || 'Backend change'),
        status: c.status,
        actor: typeof c.actor === 'string' ? c.actor : (c.actor?.label || 'system'),
        via: matchedVia,
        createdAt: c.createdAt,
      }
    }),
  }
}

export interface BranchSlashItem {
  id: string
  name: string
  diffCount: number
  createdAt: string
}

export async function getChannelBranchesSummary(projectId: string): Promise<{
  projectName: string
  branches: BranchSlashItem[]
}> {
  const [{ diffBranch }, project, active] = await Promise.all([
    import('@/lib/branches/engine'),
    prisma.project.findUnique({ where: { id: projectId }, select: { name: true } }),
    prisma.workspaceBranch.findMany({
      where: { projectId, status: 'active' },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: {
        id: true,
        name: true,
        createdAt: true,
        _count: { select: { migrations: true } },
      },
    }),
  ])

  const branches: BranchSlashItem[] = await Promise.all(
    active.map(async (b) => {
      const d = await diffBranch(projectId, b.id).catch(() => null)
      const diffCount = d
        ? (d.recorded?.length ?? 0) + (d.migrations?.length ?? 0)
        : 0
      return {
        id: b.id,
        name: b.name,
        diffCount: Math.max(b._count.migrations, diffCount),
        createdAt: b.createdAt.toISOString(),
      }
    }),
  )

  return {
    projectName: project?.name || projectId,
    branches,
  }
}

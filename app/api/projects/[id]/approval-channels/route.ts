export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { withProjectAccess } from '@/lib/auth/route-protection'
import { canAdministerProject } from '@/lib/edition/guard'
import { prisma } from '@/lib/db/prisma'
import { encrypt, decrypt } from '@/lib/services/encryption'
import { postSlackApprovalCard } from '@/lib/approvals/channels/slack'
import { postDiscordApprovalCard } from '@/lib/approvals/channels/discord'
import { getLastTestChannelAction } from '@/lib/approvals/channels/test-events'
import { consoleApprovalUrl } from '@/lib/approvals/channels/types'
import { resolvePublicBaseUrl } from '@/lib/services/public-url'

/**
 * GET  /api/projects/[id]/approval-channels — Read masked Slack/Discord approval channel config
 * PUT  /api/projects/[id]/approval-channels — Save encrypted Slack/Discord config (Admin only)
 * POST /api/projects/[id]/approval-channels — Send a test interactive card (Admin only)
 */

function isMissingTable(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string } } | null
  return e?.code === 'P2021' || e?.meta?.code === '42P01'
}

export const GET = withProjectAccess(async (_req: NextRequest, { projectId }) => {
  let row = null
  try {
    row = await prisma.projectApprovalChannel.findUnique({ where: { projectId } })
  } catch (err) {
    if (!isMissingTable(err)) throw err
  }
  return NextResponse.json({
    slackEnabled: row?.slackEnabled ?? false,
    slackChannelId: row?.slackChannelId ?? '',
    slackHighRiskChannelId: row?.slackHighRiskChannelId ?? '',
    slackAutonomyChannelId: row?.slackAutonomyChannelId ?? '',
    hasSlackBotToken: !!row?.slackBotTokenEnc,
    hasSlackSigningSecret: !!row?.slackSigningSecretEnc,
    discordEnabled: row?.discordEnabled ?? false,
    discordChannelId: row?.discordChannelId ?? '',
    discordHighRiskChannelId: row?.discordHighRiskChannelId ?? '',
    discordAutonomyChannelId: row?.discordAutonomyChannelId ?? '',
    discordPublicKey: row?.discordPublicKey ?? '',
    hasDiscordBotToken: !!row?.discordBotTokenEnc,
    discordUserMap: (row?.discordUserMap as Record<string, string> | null) ?? {},
    lastTestAction: getLastTestChannelAction(projectId),
  })
})

export const PUT = withProjectAccess(async (req: NextRequest, { user, projectId }) => {
  if (!(await canAdministerProject(user.userId, projectId))) {
    return NextResponse.json({ error: 'Only project admins can update approval channels.' }, { status: 403 })
  }

  let body: {
    slackEnabled?: boolean
    slackChannelId?: string
    slackHighRiskChannelId?: string
    slackAutonomyChannelId?: string
    slackBotToken?: string
    slackSigningSecret?: string
    discordEnabled?: boolean
    discordChannelId?: string
    discordHighRiskChannelId?: string
    discordAutonomyChannelId?: string
    discordBotToken?: string
    discordPublicKey?: string
    discordUserMap?: Record<string, string>
  }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const existing = await prisma.projectApprovalChannel.findUnique({ where: { projectId } })

  const data = {
    slackEnabled: typeof body.slackEnabled === 'boolean' ? body.slackEnabled : (existing?.slackEnabled ?? false),
    slackChannelId:
      typeof body.slackChannelId === 'string' ? body.slackChannelId.trim() || null : existing?.slackChannelId ?? null,
    slackHighRiskChannelId:
      typeof body.slackHighRiskChannelId === 'string'
        ? body.slackHighRiskChannelId.trim() || null
        : existing?.slackHighRiskChannelId ?? null,
    slackAutonomyChannelId:
      typeof body.slackAutonomyChannelId === 'string'
        ? body.slackAutonomyChannelId.trim() || null
        : existing?.slackAutonomyChannelId ?? null,
    slackBotTokenEnc:
      typeof body.slackBotToken === 'string' && body.slackBotToken.trim()
        ? encrypt(body.slackBotToken.trim())
        : existing?.slackBotTokenEnc ?? null,
    slackSigningSecretEnc:
      typeof body.slackSigningSecret === 'string' && body.slackSigningSecret.trim()
        ? encrypt(body.slackSigningSecret.trim())
        : existing?.slackSigningSecretEnc ?? null,
    discordEnabled:
      typeof body.discordEnabled === 'boolean' ? body.discordEnabled : (existing?.discordEnabled ?? false),
    discordChannelId:
      typeof body.discordChannelId === 'string'
        ? body.discordChannelId.trim() || null
        : existing?.discordChannelId ?? null,
    discordHighRiskChannelId:
      typeof body.discordHighRiskChannelId === 'string'
        ? body.discordHighRiskChannelId.trim() || null
        : existing?.discordHighRiskChannelId ?? null,
    discordAutonomyChannelId:
      typeof body.discordAutonomyChannelId === 'string'
        ? body.discordAutonomyChannelId.trim() || null
        : existing?.discordAutonomyChannelId ?? null,
    discordBotTokenEnc:
      typeof body.discordBotToken === 'string' && body.discordBotToken.trim()
        ? encrypt(body.discordBotToken.trim())
        : existing?.discordBotTokenEnc ?? null,
    discordPublicKey:
      typeof body.discordPublicKey === 'string'
        ? body.discordPublicKey.trim() || null
        : existing?.discordPublicKey ?? null,
    ...(body.discordUserMap && typeof body.discordUserMap === 'object'
      ? { discordUserMap: body.discordUserMap }
      : {}),
  }

  const saved = await prisma.projectApprovalChannel.upsert({
    where: { projectId },
    create: { projectId, ...data },
    update: data,
  })

  return NextResponse.json({
    success: true,
    slackEnabled: saved.slackEnabled,
    slackChannelId: saved.slackChannelId ?? '',
    slackHighRiskChannelId: saved.slackHighRiskChannelId ?? '',
    slackAutonomyChannelId: saved.slackAutonomyChannelId ?? '',
    hasSlackBotToken: !!saved.slackBotTokenEnc,
    hasSlackSigningSecret: !!saved.slackSigningSecretEnc,
    discordEnabled: saved.discordEnabled,
    discordChannelId: saved.discordChannelId ?? '',
    discordHighRiskChannelId: saved.discordHighRiskChannelId ?? '',
    discordAutonomyChannelId: saved.discordAutonomyChannelId ?? '',
    discordPublicKey: saved.discordPublicKey ?? '',
    hasDiscordBotToken: !!saved.discordBotTokenEnc,
    discordUserMap: (saved.discordUserMap as Record<string, string> | null) ?? {},
  })
})

export const POST = withProjectAccess(async (req: NextRequest, { user, project, projectId }) => {
  if (!(await canAdministerProject(user.userId, projectId))) {
    return NextResponse.json({ error: 'Only project admins can test approval channels.' }, { status: 403 })
  }

  let body: { channel?: 'slack' | 'discord' }
  try {
    body = await req.json()
  } catch {
    body = {}
  }

  const cfg = await prisma.projectApprovalChannel.findUnique({ where: { projectId } })
  if (!cfg) {
    return NextResponse.json({ error: 'Approval channels not configured yet.' }, { status: 400 })
  }

  const forwardedHost = req.headers.get('x-forwarded-host')
  const forwardedProto = req.headers.get('x-forwarded-proto') || 'https'
  const originHeader = req.headers.get('origin')
  const baseUrl =
    originHeader?.startsWith('https://')
      ? originHeader
      : forwardedHost
        ? `${forwardedProto}://${forwardedHost}`
        : resolvePublicBaseUrl(req)

  const testPayload = {
    kind: 'mcp' as const,
    projectId,
    projectName: project.name,
    approvalId: 'test-card',
    title: 'Test Approval Card',
    summary: 'Connectivity check from Backenly Project Settings. No database changes are queued.',
    sqlOrDetails: '-- SELECT 1; (test card only)',
    requestedBy: user.email,
    riskLevel: 'normal' as const,
    consoleUrl: consoleApprovalUrl(projectId, 'mcp', baseUrl),
  }

  if (body.channel === 'slack') {
    if (!cfg.slackBotTokenEnc || !cfg.slackChannelId) {
      return NextResponse.json({ error: 'Slack Bot Token and Channel ID are required.' }, { status: 400 })
    }
    const res = await postSlackApprovalCard(decrypt(cfg.slackBotTokenEnc), cfg.slackChannelId, testPayload)
    return NextResponse.json(res, { status: res.ok ? 200 : 502 })
  }

  if (body.channel === 'discord') {
    if (!cfg.discordBotTokenEnc || !cfg.discordChannelId) {
      return NextResponse.json({ error: 'Discord Bot Token and Channel ID are required.' }, { status: 400 })
    }
    const res = await postDiscordApprovalCard(decrypt(cfg.discordBotTokenEnc), cfg.discordChannelId, testPayload)
    return NextResponse.json(res, { status: res.ok ? 200 : 502 })
  }

  return NextResponse.json({ error: 'Specify channel: "slack" or "discord".' }, { status: 400 })
})

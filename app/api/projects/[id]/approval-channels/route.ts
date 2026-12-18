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
    alertQuotaWarnings: row?.alertQuotaWarnings ?? true,
    alertDeploys: row?.alertDeploys ?? false,
    alertErrorSpikes: row?.alertErrorSpikes ?? false,
    digestEnabled: row?.digestEnabled ?? false,
    digestFrequency: row?.digestFrequency === 'daily' ? 'daily' : 'weekly',
    lastDigestSentAt: row?.lastDigestSentAt ? row.lastDigestSentAt.toISOString() : null,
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
    alertQuotaWarnings?: boolean
    alertDeploys?: boolean
    alertErrorSpikes?: boolean
    digestEnabled?: boolean
    digestFrequency?: string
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
    alertQuotaWarnings:
      typeof body.alertQuotaWarnings === 'boolean'
        ? body.alertQuotaWarnings
        : (existing?.alertQuotaWarnings ?? true),
    alertDeploys:
      typeof body.alertDeploys === 'boolean'
        ? body.alertDeploys
        : (existing?.alertDeploys ?? false),
    alertErrorSpikes:
      typeof body.alertErrorSpikes === 'boolean'
        ? body.alertErrorSpikes
        : (existing?.alertErrorSpikes ?? false),
    digestEnabled:
      typeof body.digestEnabled === 'boolean'
        ? body.digestEnabled
        : (existing?.digestEnabled ?? false),
    digestFrequency:
      body.digestFrequency === 'daily' || body.digestFrequency === 'weekly'
        ? body.digestFrequency
        : (existing?.digestFrequency ?? 'weekly'),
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
    alertQuotaWarnings: saved.alertQuotaWarnings,
    alertDeploys: saved.alertDeploys,
    alertErrorSpikes: saved.alertErrorSpikes,
    digestEnabled: saved.digestEnabled,
    digestFrequency: saved.digestFrequency === 'daily' ? 'daily' : 'weekly',
    lastDigestSentAt: saved.lastDigestSentAt ? saved.lastDigestSentAt.toISOString() : null,
  })
})

export const POST = withProjectAccess(async (req: NextRequest, { user, project, projectId }) => {
  if (!(await canAdministerProject(user.userId, projectId))) {
    return NextResponse.json({ error: 'Only project admins can test approval channels.' }, { status: 403 })
  }

  let body: {
    channel?: 'slack' | 'discord'
    action?: 'send_digest' | 'simulate_quota' | 'simulate_deploy' | 'simulate_error_spike'
  }
  try {
    body = await req.json()
  } catch {
    body = {}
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

  if (body.action === 'send_digest') {
    const { sendProjectDigest } = await import('@/lib/approvals/channels/alerts')
    const res = await sendProjectDigest(projectId, undefined, baseUrl)
    if (!res.ok) {
      return NextResponse.json(
        { error: ('error' in res && res.error) || 'Failed to send digest' },
        { status: 400 },
      )
    }
    return NextResponse.json(res)
  }

  if (
    body.action === 'simulate_quota' ||
    body.action === 'simulate_deploy' ||
    body.action === 'simulate_error_spike'
  ) {
    const { notifyDeployPublished, notifyErrorSpike, notifyQuotaWarning } = await import(
      '@/lib/approvals/channels/alerts'
    )
    const res =
      body.action === 'simulate_quota'
        ? await notifyQuotaWarning({
            projectId,
            resource: 'MAU',
            percentUsed: 80,
            currentValue: '8,000',
            limitValue: '10,000',
            force: true,
            baseUrl,
          })
        : body.action === 'simulate_deploy'
          ? await notifyDeployPublished({
              projectId,
              version: 14,
              tablesUpdated: 3,
              summary: 'Simulated deploy notification from Project Settings.',
              force: true,
              baseUrl,
            })
          : await notifyErrorSpike({
              projectId,
              route: '/api/v1/orders',
              errorRatePct: 12,
              sampleError: '502 Bad Gateway (simulated 5xx spike)',
              force: true,
              baseUrl,
            })

    if ('skipped' in res && res.skipped) {
      return NextResponse.json(
        { error: 'Enable Slack or Discord above and click Save channels first.' },
        { status: 400 },
      )
    }
    if ('errors' in res && res.errors.length > 0 && !res.slackSent && !res.discordSent) {
      return NextResponse.json({ error: res.errors.join(' | ') }, { status: 400 })
    }
    return NextResponse.json({ ok: true, ...res })
  }

  const cfg = await prisma.projectApprovalChannel.findUnique({ where: { projectId } })
  if (!cfg) {
    return NextResponse.json({ error: 'Approval channels not configured yet.' }, { status: 400 })
  }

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
    handoverSupported: true,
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

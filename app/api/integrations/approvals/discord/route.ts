export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { decrypt } from '@/lib/services/encryption'
import {
  executeChannelDecision,
  getChannelBranchesSummary,
  getChannelHistorySummary,
  getChannelSlashSummary,
} from '@/lib/approvals/channels/dispatcher'
import { formatHandoverReply } from '@/lib/approvals/channels/types'
import { recordTestChannelAction } from '@/lib/approvals/channels/test-events'
import {
  buildDiscordBranchesSlashResponse,
  buildDiscordHistorySlashResponse,
  buildDiscordSlashResponse,
  decodeDiscordCustomId,
  postDiscordThreadReply,
  verifyDiscordSignature,
} from '@/lib/approvals/channels/discord'

/**
 * POST /api/integrations/approvals/discord
 * Public Ed25519-signed Discord Interactions webhook for PING and button clicks.
 */
export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const signature = req.headers.get('x-signature-ed25519')
  const timestamp = req.headers.get('x-signature-timestamp')

  let interaction: {
    type?: number
    channel_id?: string
    message?: { id?: string }
    data?: { name?: string; options?: Array<{ name?: string }>; custom_id?: string }
    member?: { user?: { id?: string; username?: string } }
    user?: { id?: string; username?: string }
  }
  try {
    interaction = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid Discord JSON' }, { status: 400 })
  }

  // Discord PING verification (type === 1): verify against configured public key(s)
  const verifySignature = verifyDiscordSignature
  if (interaction.type === 1) {
    const channels = await prisma.projectApprovalChannel.findMany({
      where: { discordEnabled: true, discordPublicKey: { not: null } },
      select: { discordPublicKey: true },
    })
    const verified = channels.some(
      (c) => c.discordPublicKey && verifySignature(c.discordPublicKey, timestamp, rawBody, signature),
    )
    if (!verified) {
      return NextResponse.json({ error: 'Invalid Discord signature' }, { status: 401 })
    }
    return NextResponse.json({ type: 1 })
  }

  // Discord Slash Command (type === 2, /backenly pending | /backenly status)
  if (interaction.type === 2) {
    const channelId = interaction.channel_id || ''
    const channel = await prisma.projectApprovalChannel.findFirst({
      where: {
        discordEnabled: true,
        OR: [
          { discordChannelId: channelId },
          { discordHighRiskChannelId: channelId },
          { discordAutonomyChannelId: channelId },
        ],
      },
    })
    if (!channel?.discordPublicKey || !verifySignature(channel.discordPublicKey, timestamp, rawBody, signature)) {
      return NextResponse.json({ error: 'Invalid Discord signature' }, { status: 401 })
    }
    const subcommand = interaction.data?.options?.[0]?.name || 'pending'
    if (subcommand === 'history') {
      const hist = await getChannelHistorySummary(channel.projectId)
      return NextResponse.json(buildDiscordHistorySlashResponse(hist.projectName, hist.changes))
    }
    if (subcommand === 'branches') {
      const br = await getChannelBranchesSummary(channel.projectId)
      return NextResponse.json(
        buildDiscordBranchesSlashResponse(br.projectName, channel.projectId, br.branches),
      )
    }
    const summary = await getChannelSlashSummary(channel.projectId)
    return NextResponse.json(
      buildDiscordSlashResponse(subcommand, summary.projectName, channel.projectId, summary.pending),
    )
  }

  // Message Component click (type === 3)
  const customId = interaction.data?.custom_id
  if (interaction.type !== 3 || !customId) {
    return NextResponse.json({ type: 4, data: { content: 'Unsupported interaction.', flags: 64 } })
  }

  const button = decodeDiscordCustomId(customId)
  if (!button) {
    return NextResponse.json({ type: 4, data: { content: 'Invalid Backenly button payload.', flags: 64 } })
  }

  const channel = await prisma.projectApprovalChannel.findUnique({
    where: { projectId: button.projectId },
  })
  if (!channel?.discordEnabled || !channel.discordPublicKey) {
    return NextResponse.json({ type: 4, data: { content: 'Discord approvals are not enabled for this project.', flags: 64 } })
  }

  if (!verifyDiscordSignature(channel.discordPublicKey, timestamp, rawBody, signature)) {
    return NextResponse.json({ error: 'Invalid Discord signature' }, { status: 401 })
  }

  if (button.decision === 'handover') {
    return NextResponse.json({
      type: 4,
      data: {
        content: formatHandoverReply({
          projectId: button.projectId,
          kind: button.kind,
          approvalId: button.approvalId,
          maxChars: 1950,
        }),
        flags: 64,
      },
    })
  }

  const discordUser = interaction.member?.user ?? interaction.user
  const discordUserId = discordUser?.id
  if (!discordUserId) {
    return NextResponse.json({ type: 4, data: { content: 'Could not identify Discord user.', flags: 64 } })
  }

  // Resolve Backenly user via configured discordUserMap or linked Discord OAuth providerId
  const userMap = (channel.discordUserMap as Record<string, string> | null) ?? {}
  const mappedEmail = typeof userMap[discordUserId] === 'string' ? userMap[discordUserId].toLowerCase() : null

  const backenlyUser = mappedEmail
    ? await prisma.user.findUnique({
      where: { email: mappedEmail },
      select: { id: true, email: true, deletedAt: true, suspendedAt: true },
    })
    : await prisma.user.findFirst({
      where: { provider: 'discord', providerId: discordUserId, deletedAt: null, suspendedAt: null },
      select: { id: true, email: true, deletedAt: true, suspendedAt: true },
    })

  if (!backenlyUser || backenlyUser.deletedAt || backenlyUser.suspendedAt) {
    return NextResponse.json({
      type: 4,
      data: {
        content: `Your Discord ID (${discordUserId}) is not linked to an active Backenly account for this project.`,
        flags: 64,
      },
    })
  }

  const result = await executeChannelDecision({
    projectId: button.projectId,
    kind: button.kind,
    approvalId: button.approvalId,
    decision: button.decision,
    approverUserId: backenlyUser.id,
    digestOrVersion: button.digestOrVersion,
    via: 'discord',
  })

  if (!result.ok) {
    return NextResponse.json({
      type: 4,
      data: { content: `Refused: ${result.message}`, flags: 64 },
    })
  }

  const actor = discordUser?.username ? `@${discordUser.username}` : backenlyUser.email
  if (button.approvalId === 'test-card') {
    recordTestChannelAction(button.projectId, {
      channel: 'discord',
      decision: button.decision,
      actor,
      at: new Date().toISOString(),
    })
  }
  const verb = button.decision === 'approve' ? 'Approved & Executed' : 'Dismissed'
  const durationNote = typeof result.durationMs === 'number' ? ` (${(result.durationMs / 1000).toFixed(2)}s)` : ''

  if (
    button.approvalId !== 'test-card' &&
    channel.discordBotTokenEnc &&
    interaction.channel_id &&
    interaction.message?.id
  ) {
    void postDiscordThreadReply(
      decrypt(channel.discordBotTokenEnc),
      interaction.channel_id,
      interaction.message.id,
      `${verb} by **${actor}**${durationNote}: ${result.message}`,
    )
  }

  return NextResponse.json({
    type: 7, // UPDATE_MESSAGE
    data: {
      embeds: [
        {
          title: `Backenly Approval — ${verb}`,
          description: `${verb} by **${actor}**${durationNote}\n${result.message}`,
          color: button.decision === 'approve' ? 0x10b981 : 0x71717a,
        },
      ],
      components: [],
    },
  })
}

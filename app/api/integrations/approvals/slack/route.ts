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
import { recordTestChannelAction } from '@/lib/approvals/channels/test-events'
import {
  buildSlackBranchesSlashResponse,
  buildSlackHistorySlashResponse,
  buildSlackSlashResponse,
  resolveSlackUserEmail,
  updateSlackApprovalMessage,
  verifySlackSignature,
} from '@/lib/approvals/channels/slack'
import { formatHandoverReply, type ChannelButtonPayload } from '@/lib/approvals/channels/types'

/**
 * POST /api/integrations/approvals/slack
 * Public signed Slack Interactivity webhook for Approve & Run / Dismiss buttons.
 */
export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const params = new URLSearchParams(rawBody)
  const payloadRaw = params.get('payload')
  if (!payloadRaw) {
    // Support Slack /backenly slash commands (pending | status | history | branches)
    const command = params.get('command')
    const channelId = params.get('channel_id') || ''
    if (command && channelId) {
      const channel = await prisma.projectApprovalChannel.findFirst({
        where: {
          slackEnabled: true,
          OR: [
            { slackChannelId: channelId },
            { slackHighRiskChannelId: channelId },
            { slackAutonomyChannelId: channelId },
          ],
        },
      })
      if (!channel?.slackSigningSecretEnc) {
        return NextResponse.json({ response_type: 'ephemeral', text: 'Slack channel is not configured for Backenly.' })
      }
      const signingSecret = decrypt(channel.slackSigningSecretEnc)
      const timestamp = req.headers.get('x-slack-request-timestamp')
      const signature = req.headers.get('x-slack-signature')
      if (!verifySlackSignature(signingSecret, timestamp, rawBody, signature)) {
        return NextResponse.json({ error: 'Invalid Slack signature' }, { status: 401 })
      }
      const subcommand = (params.get('text') || 'pending').trim().split(/\s+/)[0]?.toLowerCase() || 'pending'
      if (subcommand === 'history') {
        const hist = await getChannelHistorySummary(channel.projectId)
        return NextResponse.json(buildSlackHistorySlashResponse(hist.projectName, hist.changes))
      }
      if (subcommand === 'branches') {
        const br = await getChannelBranchesSummary(channel.projectId)
        return NextResponse.json(
          buildSlackBranchesSlashResponse(br.projectName, channel.projectId, br.branches),
        )
      }
      const summary = await getChannelSlashSummary(channel.projectId)
      return NextResponse.json(
        buildSlackSlashResponse(subcommand, summary.projectName, channel.projectId, summary.pending),
      )
    }
    return NextResponse.json({ error: 'Missing Slack payload' }, { status: 400 })
  }

  let slackPayload: {
    user?: { id?: string; username?: string; name?: string }
    response_url?: string
    actions?: Array<{ action_id?: string; value?: string }>
  }
  try {
    slackPayload = JSON.parse(payloadRaw)
  } catch {
    return NextResponse.json({ error: 'Invalid Slack payload JSON' }, { status: 400 })
  }

  const action = slackPayload.actions?.[0]
  if (!action || action.action_id === 'backenly_open_console' || !action.value) {
    return NextResponse.json({ ok: true })
  }

  let button: ChannelButtonPayload
  try {
    button = JSON.parse(action.value) as ChannelButtonPayload
  } catch {
    return NextResponse.json({ text: 'Invalid approval action payload.' })
  }

  const channel = await prisma.projectApprovalChannel.findUnique({
    where: { projectId: button.projectId },
  })
  if (!channel?.slackEnabled || !channel.slackSigningSecretEnc || !channel.slackBotTokenEnc) {
    return NextResponse.json({ text: 'Slack approval channel is not enabled for this project.' })
  }

  const signingSecret = decrypt(channel.slackSigningSecretEnc)
  const timestamp = req.headers.get('x-slack-request-timestamp')
  const signature = req.headers.get('x-slack-signature')
  const verifySignature = verifySlackSignature
  if (!verifySignature(signingSecret, timestamp, rawBody, signature)) {
    return NextResponse.json({ error: 'Invalid Slack signature' }, { status: 401 })
  }

  const ephemeral = (text: string) => {
    if (slackPayload.response_url?.startsWith('https://hooks.slack.com/')) {
      void fetch(slackPayload.response_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response_type: 'ephemeral', replace_original: false, text }),
      }).catch(() => { })
    }
    return NextResponse.json({ ok: true })
  }

  if (button.decision === 'handover') {
    return ephemeral(
      formatHandoverReply({
        projectId: button.projectId,
        kind: button.kind,
        approvalId: button.approvalId,
        maxChars: 3800,
      }),
    )
  }

  const slackUserId = slackPayload.user?.id
  if (!slackUserId) {
    return ephemeral('Could not identify the Slack user.')
  }

  const botToken = decrypt(channel.slackBotTokenEnc)
  const email = await resolveSlackUserEmail(botToken, slackUserId)
  if (!email) {
    return ephemeral('Could not read your Slack email (ensure the bot has the users:read.email scope).')
  }

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, deletedAt: true, suspendedAt: true },
  })
  if (!user || user.deletedAt || user.suspendedAt) {
    return ephemeral(`No active Backenly account found for ${email}.`)
  }

  const result = await executeChannelDecision({
    projectId: button.projectId,
    kind: button.kind,
    approvalId: button.approvalId,
    decision: button.decision,
    approverUserId: user.id,
    digestOrVersion: button.digestOrVersion,
  })

  if (!result.ok) {
    return ephemeral(`Refused: ${result.message}`)
  }

  const actor = slackPayload.user?.username ? `@${slackPayload.user.username}` : email
  if (button.approvalId === 'test-card') {
    recordTestChannelAction(button.projectId, {
      channel: 'slack',
      decision: button.decision,
      actor,
      at: new Date().toISOString(),
    })
  }
  const verb = button.decision === 'approve' ? 'Approved & Executed' : 'Dismissed'
  const statusLine = `${verb} by ${actor} — ${result.message}`

  if (slackPayload.response_url) {
    void updateSlackApprovalMessage(slackPayload.response_url, 'Backenly Approval', statusLine)
  }

  return NextResponse.json({ ok: true })
}
export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { decrypt } from '@/lib/services/encryption'
import { executeChannelDecision, getChannelSlashSummary } from '@/lib/approvals/channels/dispatcher'
import { recordTestChannelAction } from '@/lib/approvals/channels/test-events'
import {
  buildSlackSlashResponse,
  postSlackThreadReply,
  resolveSlackUserEmail,
  updateSlackApprovalMessage,
  verifySlackSignature,
} from '@/lib/approvals/channels/slack'
import { buildAgentHandoverPrompt, type ChannelButtonPayload } from '@/lib/approvals/channels/types'

/**
 * POST /api/integrations/approvals/slack
 * Public signed Slack Interactivity webhook for Approve & Run / Dismiss buttons.
 */
export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const params = new URLSearchParams(rawBody)
  const payloadRaw = params.get('payload')

  // Handle Slack Slash Command (/backenly pending | /backenly status)
  if (!payloadRaw && params.get('command') === '/backenly') {
    const channelId = params.get('channel_id') || ''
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
      return NextResponse.json({
        response_type: 'ephemeral',
        text: 'No Backenly project is linked to this Slack channel.',
      })
    }
    const verifySignature = verifySlackSignature
    if (
      !verifySignature(
        decrypt(channel.slackSigningSecretEnc),
        req.headers.get('x-slack-request-timestamp'),
        rawBody,
        req.headers.get('x-slack-signature'),
      )
    ) {
      return NextResponse.json({ error: 'Invalid Slack signature' }, { status: 401 })
    }
    const subcommand = (params.get('text') || 'pending').trim().toLowerCase().split(/\s+/)[0] || 'pending'
    const summary = await getChannelSlashSummary(channel.projectId)
    return NextResponse.json(buildSlackSlashResponse(subcommand, summary.projectName, channel.projectId, summary.pending))
  }

  if (!payloadRaw) {
    return NextResponse.json({ error: 'Missing Slack payload' }, { status: 400 })
  }

  let slackPayload: {
    user?: { id?: string; username?: string; name?: string }
    channel?: { id?: string }
    message?: { ts?: string }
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
      }).catch(() => {})
    }
    return NextResponse.json({ ok: true })
  }

  if (button.decision === 'handover') {
    const prompt = buildAgentHandoverPrompt({
      projectId: button.projectId,
      kind: button.kind,
      approvalId: button.approvalId,
    })
    return ephemeral(`Copy this prompt into your coding agent (Claude Code / Cursor / Codex):\n\`\`\`\n${prompt}\n\`\`\``)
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
    via: 'slack',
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
  const durationNote = typeof result.durationMs === 'number' ? ` (${(result.durationMs / 1000).toFixed(2)}s)` : ''
  const statusLine = `${verb} by ${actor}${durationNote} — ${result.message}`

  if (slackPayload.response_url) {
    void updateSlackApprovalMessage(slackPayload.response_url, 'Backenly Approval', statusLine)
  }

  if (button.approvalId !== 'test-card' && slackPayload.channel?.id && slackPayload.message?.ts) {
    void postSlackThreadReply(botToken, slackPayload.channel.id, slackPayload.message.ts, statusLine)
  }

  return NextResponse.json({ ok: true })
}

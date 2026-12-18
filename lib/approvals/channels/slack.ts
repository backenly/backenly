/**
 * Slack Block Kit adapter for out-of-band interactive approvals.
 * Verifies X-Slack-Signature (v0 HMAC-SHA256) and posts/updates interactive cards.
 */

import { createHmac, timingSafeEqual } from 'crypto'
import { safeFetch } from '@/lib/security/outbound-guard'
import type { ApprovalNotificationPayload, ChannelButtonPayload } from './types'
import type { PendingSlashItem } from './dispatcher'

const SLACK_API_BASE = 'https://slack.com/api'
const MAX_SIGNATURE_AGE_SEC = 300

export function verifySlackSignature(
  signingSecret: string,
  timestampHeader: string | null,
  rawBody: string,
  signatureHeader: string | null,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!signingSecret || !timestampHeader || !signatureHeader) return false
  const ts = Number(timestampHeader)
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_SIGNATURE_AGE_SEC) return false

  const base = `v0:${timestampHeader}:${rawBody}`
  const expected = `v0=${createHmac('sha256', signingSecret).update(base, 'utf8').digest('hex')}`

  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(signatureHeader, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function truncateBlockText(text: string, max = 2600): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 15)}\n... (truncated)`
}

export function buildSlackApprovalBlocks(payload: ApprovalNotificationPayload) {
  const approveValue: ChannelButtonPayload = {
    projectId: payload.projectId,
    kind: payload.kind,
    approvalId: payload.approvalId,
    decision: 'approve',
    digestOrVersion: payload.digestOrVersion,
  }
  const rejectValue: ChannelButtonPayload = {
    projectId: payload.projectId,
    kind: payload.kind,
    approvalId: payload.approvalId,
    decision: 'reject',
    digestOrVersion: payload.digestOrVersion,
  }
  const handoverValue: ChannelButtonPayload = {
    projectId: payload.projectId,
    kind: payload.kind,
    approvalId: payload.approvalId,
    decision: 'handover',
    digestOrVersion: payload.digestOrVersion,
  }

  const riskBadge =
    payload.riskLevel === 'high' ? 'High risk' : payload.riskLevel === 'medium' ? 'Medium risk' : 'Review needed'

  const blocks: Array<Record<string, unknown>> = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: `Backenly Approval: ${payload.title}`.slice(0, 150),
      },
    },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Project:*\n${payload.projectName}` },
        { type: 'mrkdwn', text: `*Requested by:*\n${payload.requestedBy}` },
        { type: 'mrkdwn', text: `*Risk:*\n${riskBadge}` },
        { type: 'mrkdwn', text: `*Type:*\n${payload.kind}` },
      ],
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `${truncateBlockText(payload.summary, 2700)}\n<${payload.consoleUrl}|Open in Backenly Console>`,
      },
    },
  ]

  if (payload.sqlOrDetails) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `\`\`\`\n${truncateBlockText(payload.sqlOrDetails, 2600)}\n\`\`\``,
      },
    })
  }

  blocks.push({
    type: 'actions',
    elements: [
      {
        type: 'button',
        text: { type: 'plain_text', text: 'Approve & Run' },
        style: 'primary',
        action_id: 'backenly_approve',
        value: JSON.stringify(approveValue),
      },
      {
        type: 'button',
        text: { type: 'plain_text', text: 'Dismiss' },
        style: 'danger',
        action_id: 'backenly_reject',
        value: JSON.stringify(rejectValue),
      },
      ...(payload.handoverSupported
        ? [
            {
              type: 'button',
              text: { type: 'plain_text', text: 'Handover to Agent' },
              action_id: 'backenly_handover',
              value: JSON.stringify(handoverValue),
            },
          ]
        : []),
    ],
  })

  return blocks
}

export async function postSlackApprovalCard(
  botToken: string,
  channelId: string,
  payload: ApprovalNotificationPayload,
): Promise<{ ok: boolean; error?: string }> {
  const res = await safeFetch(`${SLACK_API_BASE}/chat.postMessage`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${botToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      channel: channelId,
      text: `Backenly approval required: ${payload.title} (${payload.projectName})`,
      unfurl_links: false,
      unfurl_media: false,
      blocks: buildSlackApprovalBlocks(payload),
    }),
  })
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }
  if (!res.ok || !data.ok) {
    return { ok: false, error: data.error || `Slack HTTP ${res.status}` }
  }
  return { ok: true }
}

export async function resolveSlackUserEmail(botToken: string, slackUserId: string): Promise<string | null> {
  const res = await safeFetch(`${SLACK_API_BASE}/users.info?user=${encodeURIComponent(slackUserId)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${botToken}` },
  })
  if (!res.ok) return null
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean
    user?: { profile?: { email?: string } }
  }
  return data.ok && typeof data.user?.profile?.email === 'string'
    ? data.user.profile.email.toLowerCase()
    : null
}

export async function updateSlackApprovalMessage(
  responseUrl: string,
  title: string,
  statusLine: string,
): Promise<void> {
  if (!responseUrl.startsWith('https://hooks.slack.com/')) return
  await safeFetch(responseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      replace_original: true,
      text: `${title} — ${statusLine}`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*${title}*\n${statusLine}`,
          },
        },
      ],
    }),
  }).catch(() => {})
}

export async function postSlackThreadReply(
  botToken: string,
  channelId: string,
  threadTs: string,
  text: string,
): Promise<void> {
  await safeFetch(`${SLACK_API_BASE}/chat.postMessage`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${botToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      channel: channelId,
      thread_ts: threadTs,
      text,
    }),
  }).catch(() => {})
}

export function buildSlackSlashResponse(
  subcommand: string,
  projectName: string,
  projectId: string,
  pending: PendingSlashItem[],
) {
  if (subcommand === 'status') {
    return {
      response_type: 'ephemeral',
      text: `*${projectName}*: ${pending.length} pending approval(s).`,
    }
  }

  if (pending.length === 0) {
    return {
      response_type: 'ephemeral',
      text: `*${projectName}*: No pending approvals right now.`,
    }
  }

  const blocks: Array<Record<string, unknown>> = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*${projectName}* — ${pending.length} pending approval(s):`,
      },
    },
  ]

  for (const item of pending) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `• *${item.title}* (\`${item.kind}\`)`,
      },
      ...(item.handoverSupported
        ? {
            accessory: {
              type: 'button',
              text: { type: 'plain_text', text: 'Handover to Agent' },
              action_id: 'backenly_handover',
              value: JSON.stringify({
                projectId,
                kind: item.kind,
                approvalId: item.id,
                decision: 'handover',
              } satisfies ChannelButtonPayload),
            },
          }
        : {}),
    })
  }

  return {
    response_type: 'ephemeral',
    blocks,
  }
}

export function buildSlackHistorySlashResponse(
  projectName: string,
  changes: Array<{ seq: number; summary: string; status: string; actor: string; via?: 'slack' | 'discord' }>,
) {
  if (changes.length === 0) {
    return {
      response_type: 'ephemeral',
      text: `*${projectName}*: No governed changes recorded yet.`,
    }
  }
  const lines = changes.map((c) => {
    const viaTag = c.via ? ` _via ${c.via === 'slack' ? 'Slack' : 'Discord'}_` : ''
    return `• *#${c.seq}* — ${c.summary} (\`${c.status}\`, by ${c.actor}${viaTag})`
  })
  return {
    response_type: 'ephemeral',
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*${projectName}* — Last ${changes.length} governed change(s):\n${lines.join('\n')}`,
        },
      },
    ],
  }
}

export function buildSlackBranchesSlashResponse(
  projectName: string,
  projectId: string,
  branches: Array<{ id: string; name: string; diffCount: number }>,
) {
  if (branches.length === 0) {
    return {
      response_type: 'ephemeral',
      text: `*${projectName}*: No active preview branches right now.`,
    }
  }

  const blocks: Array<Record<string, unknown>> = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*${projectName}* — ${branches.length} active preview branch(es):`,
      },
    },
  ]

  for (const b of branches) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `• *\`${b.name}\`* (${b.diffCount} change(s))`,
      },
    })
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Merge' },
          style: 'primary',
          action_id: 'backenly_approve',
          value: JSON.stringify({
            projectId,
            kind: 'branch_merge',
            approvalId: b.id,
            decision: 'approve',
          } satisfies ChannelButtonPayload),
        },
        ...(b.diffCount > 0
          ? [
              {
                type: 'button',
                text: { type: 'plain_text', text: 'Handover to Agent' },
                action_id: 'backenly_handover',
                value: JSON.stringify({
                  projectId,
                  kind: 'branch_merge',
                  approvalId: b.id,
                  decision: 'handover',
                } satisfies ChannelButtonPayload),
              },
            ]
          : []),
      ],
    })
  }

  return {
    response_type: 'ephemeral',
    blocks,
  }
}

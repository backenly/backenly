/**
 * Discord Interactions adapter for out-of-band interactive approvals.
 * Verifies X-Signature-Ed25519 and posts/updates Embed + Button components.
 */

import { createPublicKey, verify } from 'crypto'
import { safeFetch } from '@/lib/security/outbound-guard'
import type { ApprovalDecision, ApprovalKind, ApprovalNotificationPayload, ChannelButtonPayload } from './types'
import type { PendingSlashItem } from './dispatcher'

const DISCORD_API_BASE = 'https://discord.com/api/v10'

export function verifyDiscordSignature(
  publicKeyHex: string,
  timestamp: string | null,
  rawBody: string,
  signatureHex: string | null,
): boolean {
  if (!publicKeyHex || !timestamp || !signatureHex) return false
  if (!/^[0-9a-fA-F]{64}$/.test(publicKeyHex) || !/^[0-9a-fA-F]{128}$/.test(signatureHex)) {
    return false
  }
  try {
    // Wrap raw 32-byte Ed25519 public key in SPKI DER prefix (RFC 8410).
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex')
    const keyDer = Buffer.concat([spkiPrefix, Buffer.from(publicKeyHex, 'hex')])
    const keyObj = createPublicKey({ key: keyDer, format: 'der', type: 'spki' })
    const message = Buffer.from(`${timestamp}${rawBody}`, 'utf8')
    const sig = Buffer.from(signatureHex, 'hex')
    return verify(null, message, keyObj, sig)
  } catch {
    return false
  }
}

/**
 * Discord custom_id max length is 100 chars. Compact encoding:
 * bkn:<projectId>:<kindCode>:<approvalId>:<decisionCode>[:digestOrVersion]
 */
const KIND_TO_CODE: Record<ApprovalKind, string> = {
  mcp: 'm',
  health_finding: 'h',
  architecture: 'a',
  branch_merge: 'b',
  error_spike: 'e',
}
const CODE_TO_KIND: Record<string, ApprovalKind> = {
  m: 'mcp',
  h: 'health_finding',
  a: 'architecture',
  b: 'branch_merge',
  e: 'error_spike',
}

export function encodeDiscordCustomId(payload: ChannelButtonPayload): string {
  const k = KIND_TO_CODE[payload.kind]
  const d = payload.decision === 'approve' ? '1' : payload.decision === 'handover' ? '2' : '0'
  const base = `bkn:${payload.projectId}:${k}:${payload.approvalId}:${d}`
  if (!payload.digestOrVersion) return base.slice(0, 100)
  return `${base}:${payload.digestOrVersion}`.slice(0, 100)
}

export function decodeDiscordCustomId(customId: string): ChannelButtonPayload | null {
  const parts = customId.split(':')
  if (parts.length < 5 || parts[0] !== 'bkn') return null
  const [, projectId, kindCode, approvalId, decisionCode, ...rest] = parts
  const kind = CODE_TO_KIND[kindCode]
  if (!kind || !projectId || !approvalId) return null
  const decision: ApprovalDecision =
    decisionCode === '1' ? 'approve' : decisionCode === '2' ? 'handover' : 'reject'
  const digestOrVersion = rest.length > 0 ? rest.join(':') : undefined
  return { projectId, kind, approvalId, decision, digestOrVersion }
}

export function buildDiscordApprovalMessage(payload: ApprovalNotificationPayload) {
  const color = payload.riskLevel === 'high' ? 0xef4444 : payload.riskLevel === 'medium' ? 0xf59e0b : 0x8b5cf6
  const descriptionParts = [payload.summary]
  if (payload.sqlOrDetails) {
    const trimmed =
      payload.sqlOrDetails.length > 1400 ? `${payload.sqlOrDetails.slice(0, 1385)}\n... (truncated)` : payload.sqlOrDetails
    descriptionParts.push(`\`\`\`sql\n${trimmed}\n\`\`\``)
  }

  return {
    embeds: [
      {
        title: `Backenly Approval: ${payload.title}`.slice(0, 256),
        description: descriptionParts.join('\n\n').slice(0, 4000),
        color,
        fields: [
          { name: 'Project', value: payload.projectName, inline: true },
          { name: 'Requested by', value: payload.requestedBy, inline: true },
          { name: 'Type', value: payload.kind, inline: true },
        ],
      },
    ],
    components: [
      {
        type: 1, // ActionRow
        components: [
          {
            type: 2, // Button
            style: 3, // Success (green)
            label: 'Approve & Run',
            custom_id: encodeDiscordCustomId({
              projectId: payload.projectId,
              kind: payload.kind,
              approvalId: payload.approvalId,
              decision: 'approve',
              digestOrVersion: payload.digestOrVersion,
            }),
          },
          {
            type: 2, // Button
            style: 4, // Danger (red)
            label: 'Dismiss',
            custom_id: encodeDiscordCustomId({
              projectId: payload.projectId,
              kind: payload.kind,
              approvalId: payload.approvalId,
              decision: 'reject',
              digestOrVersion: payload.digestOrVersion,
            }),
          },
          ...(payload.handoverSupported
            ? [
                {
                  type: 2, // Button
                  style: 2, // Secondary (grey)
                  label: 'Handover to Agent',
                  custom_id: encodeDiscordCustomId({
                    projectId: payload.projectId,
                    kind: payload.kind,
                    approvalId: payload.approvalId,
                    decision: 'handover',
                    digestOrVersion: payload.digestOrVersion,
                  }),
                },
              ]
            : []),
          {
            type: 2, // Link Button
            style: 5,
            label: 'Open Console',
            url: payload.consoleUrl,
          },
        ],
      },
    ],
  }
}

export async function postDiscordApprovalCard(
  botToken: string,
  channelId: string,
  payload: ApprovalNotificationPayload,
): Promise<{ ok: boolean; error?: string }> {
  const res = await safeFetch(`${DISCORD_API_BASE}/channels/${encodeURIComponent(channelId)}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bot ${botToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(buildDiscordApprovalMessage(payload)),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string }
    return { ok: false, error: body.message || `Discord HTTP ${res.status}` }
  }
  return { ok: true }
}

export async function postDiscordThreadReply(
  botToken: string,
  channelId: string,
  messageId: string,
  content: string,
): Promise<void> {
  await safeFetch(`${DISCORD_API_BASE}/channels/${encodeURIComponent(channelId)}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bot ${botToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      content,
      message_reference: { message_id: messageId },
    }),
  }).catch(() => {})
}

export function buildDiscordSlashResponse(
  subcommand: string,
  projectName: string,
  projectId: string,
  pending: PendingSlashItem[],
) {
  if (subcommand === 'status') {
    return {
      type: 4,
      data: {
        flags: 64,
        embeds: [
          {
            title: `Backenly Status — ${projectName}`,
            description: `${pending.length} pending approval(s) waiting in queue.`,
            color: pending.length > 0 ? 0xf59e0b : 0x10b981,
          },
        ],
      },
    }
  }

  if (pending.length === 0) {
    return {
      type: 4,
      data: {
        flags: 64,
        content: `**${projectName}**: No pending approvals right now.`,
      },
    }
  }

  const lines = pending.map((p, i) => `${i + 1}. **${p.title}** (\`${p.kind}\`)`).join('\n')
  const firstHandover = pending.find((p) => p.handoverSupported)
  return {
    type: 4,
    data: {
      flags: 64,
      embeds: [
        {
          title: `${projectName} — Pending Approvals (${pending.length})`,
          description: lines,
          color: 0x8b5cf6,
        },
      ],
      ...(firstHandover
        ? {
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    style: 2,
                    label: 'Handover Latest to Agent',
                    custom_id: encodeDiscordCustomId({
                      projectId,
                      kind: firstHandover.kind,
                      approvalId: firstHandover.id,
                      decision: 'handover',
                    }),
                  },
                ],
              },
            ],
          }
        : {}),
    },
  }
}

export function buildDiscordHistorySlashResponse(
  projectName: string,
  changes: Array<{ seq: number; summary: string; status: string; actor: string; via?: 'slack' | 'discord' }>,
) {
  if (changes.length === 0) {
    return {
      type: 4,
      data: {
        flags: 64,
        content: `**${projectName}**: No governed changes recorded yet.`,
      },
    }
  }
  const lines = changes
    .map((c) => {
      const viaTag = c.via ? ` *via ${c.via === 'slack' ? 'Slack' : 'Discord'}*` : ''
      return `• **#${c.seq}** — ${c.summary} (\`${c.status}\`, by ${c.actor}${viaTag})`
    })
    .join('\n')
  return {
    type: 4,
    data: {
      flags: 64,
      embeds: [
        {
          title: `${projectName} — Last ${changes.length} Governed Change(s)`,
          description: lines,
          color: 0x3b82f6,
        },
      ],
    },
  }
}

export function buildDiscordBranchesSlashResponse(
  projectName: string,
  projectId: string,
  branches: Array<{ id: string; name: string; diffCount: number }>,
) {
  if (branches.length === 0) {
    return {
      type: 4,
      data: {
        flags: 64,
        content: `**${projectName}**: No active preview branches right now.`,
      },
    }
  }
  const lines = branches
    .map((b, i) => `${i + 1}. **\`${b.name}\`** — ${b.diffCount} change(s)`)
    .join('\n')
  const first = branches[0]
  return {
    type: 4,
    data: {
      flags: 64,
      embeds: [
        {
          title: `${projectName} — Active Branches (${branches.length})`,
          description: lines,
          color: 0x10b981,
        },
      ],
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: `Merge ${first.name.slice(0, 30)}`,
              custom_id: encodeDiscordCustomId({
                projectId,
                kind: 'branch_merge',
                approvalId: first.id,
                decision: 'approve',
              }),
            },
            ...(first.diffCount > 0
              ? [
                  {
                    type: 2,
                    style: 2,
                    label: 'Handover to Agent',
                    custom_id: encodeDiscordCustomId({
                      projectId,
                      kind: 'branch_merge',
                      approvalId: first.id,
                      decision: 'handover',
                    }),
                  },
                ]
              : []),
          ],
        },
      ],
    },
  }
}

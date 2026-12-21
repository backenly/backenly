import { prisma } from '@/lib/db/prisma'
import { decrypt } from '@/lib/services/encryption'
import { consoleApprovalUrl, type ChannelButtonPayload } from './types'
import { encodeDiscordCustomId } from './discord'

type RoutingTier = 'default' | 'high_risk' | 'autonomy'

async function postAlertToChannels(params: {
  projectId: string
  routingTier: RoutingTier
  slackText: string
  slackBlocks: Array<Record<string, unknown>>
  discordEmbed: Record<string, unknown>
  discordComponents?: Array<Record<string, unknown>>
}): Promise<{ slackSent: boolean; discordSent: boolean; errors: string[] }> {
  const channel = await prisma.projectApprovalChannel.findUnique({
    where: { projectId: params.projectId },
  })
  if (!channel) {
    return { slackSent: false, discordSent: false, errors: ['No approval channels configured'] }
  }

  let slackSent = false
  let discordSent = false
  const errors: string[] = []

  const slackTarget =
    params.routingTier === 'high_risk'
      ? channel.slackHighRiskChannelId || channel.slackChannelId
      : params.routingTier === 'autonomy'
        ? channel.slackAutonomyChannelId || channel.slackChannelId
        : channel.slackChannelId

  if (channel.slackEnabled && slackTarget && channel.slackBotTokenEnc) {
    try {
      const token = decrypt(channel.slackBotTokenEnc)
      const res = await fetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({
          channel: slackTarget,
          text: params.slackText,
          blocks: params.slackBlocks,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }
      if (res.ok && data.ok) {
        slackSent = true
      } else {
        errors.push(`Slack: ${data.error || `HTTP ${res.status}`}`)
      }
    } catch (err) {
      errors.push(`Slack: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const discordTarget =
    params.routingTier === 'high_risk'
      ? channel.discordHighRiskChannelId || channel.discordChannelId
      : params.routingTier === 'autonomy'
        ? channel.discordAutonomyChannelId || channel.discordChannelId
        : channel.discordChannelId

  if (channel.discordEnabled && discordTarget && channel.discordBotTokenEnc) {
    try {
      const token = decrypt(channel.discordBotTokenEnc)
      const res = await fetch(`https://discord.com/api/v10/channels/${discordTarget}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          embeds: [params.discordEmbed],
          ...(params.discordComponents ? { components: params.discordComponents } : {}),
        }),
      })
      if (res.ok) {
        discordSent = true
      } else {
        const body = await res.text().catch(() => '')
        errors.push(`Discord: HTTP ${res.status} ${body.slice(0, 120)}`)
      }
    } catch (err) {
      errors.push(`Discord: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { slackSent, discordSent, errors }
}

export async function notifyDeployPublished(input: {
  projectId: string
  version: number
  tablesUpdated: number
  summary?: string
  force?: boolean
  baseUrl?: string
}) {
  const channel = await prisma.projectApprovalChannel.findUnique({
    where: { projectId: input.projectId },
    select: {
      alertDeploys: true,
      slackEnabled: true,
      discordEnabled: true,
      project: { select: { name: true } },
    },
  })
  if ((!input.force && !channel?.alertDeploys) || (!channel?.slackEnabled && !channel?.discordEnabled)) {
    return { skipped: true }
  }

  const projectName = channel.project.name
  const tableLabel = input.tablesUpdated === 1 ? '1 table' : `${input.tablesUpdated} tables`
  const headline = `🚀 Published v${input.version} to production (${tableLabel} updated)`
  const consoleUrl = consoleApprovalUrl(input.projectId, undefined, input.baseUrl)

  return postAlertToChannels({
    projectId: input.projectId,
    routingTier: 'default',
    slackText: `${projectName}: ${headline}`,
    slackBlocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `🚀 Deploy Published — ${projectName}`, emoji: true },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*Published v${input.version}* to production (${tableLabel} updated).${input.summary ? `\n${input.summary}` : ''}`,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Open Console' },
            url: consoleUrl,
            action_id: 'backenly_open_console',
          },
        ],
      },
    ],
    discordEmbed: {
      title: `🚀 Deploy Published — ${projectName}`,
      description: `**Published v${input.version}** to production (${tableLabel} updated).${input.summary ? `\n${input.summary}` : ''}`,
      color: 0x10b981,
      timestamp: new Date().toISOString(),
    },
    discordComponents: [
      {
        type: 1,
        components: [{ type: 2, style: 5, label: 'Open Console', url: consoleUrl }],
      },
    ],
  })
}

export async function notifyErrorSpike(input: {
  projectId: string
  route: string
  errorRatePct: number
  sampleError?: string
  force?: boolean
  baseUrl?: string
}) {
  const channel = await prisma.projectApprovalChannel.findUnique({
    where: { projectId: input.projectId },
    select: {
      alertErrorSpikes: true,
      slackEnabled: true,
      discordEnabled: true,
      project: { select: { name: true } },
    },
  })
  if ((!input.force && !channel?.alertErrorSpikes) || (!channel?.slackEnabled && !channel?.discordEnabled)) {
    return { skipped: true }
  }

  const projectName = channel.project.name
  const consoleUrl = consoleApprovalUrl(input.projectId, undefined, input.baseUrl)
  const handoverPayload: ChannelButtonPayload = {
    projectId: input.projectId,
    kind: 'error_spike',
    approvalId: input.route.slice(0, 48),
    decision: 'handover',
  }
  const headline = `⚠️ ${input.route} 5xx rate jumped to ${input.errorRatePct}%`

  return postAlertToChannels({
    projectId: input.projectId,
    routingTier: 'high_risk',
    slackText: `${projectName}: ${headline}`,
    slackBlocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `⚠️ Error / 5xx Spike — ${projectName}`, emoji: true },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*\`${input.route}\`* 5xx error rate jumped to *${input.errorRatePct}%*.${input.sampleError ? `\n\`\`\`${input.sampleError.slice(0, 400)}\`\`\`` : ''}`,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Handover to Agent' },
            action_id: 'backenly_handover',
            value: JSON.stringify(handoverPayload),
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Open Console' },
            url: consoleUrl,
            action_id: 'backenly_open_console',
          },
        ],
      },
    ],
    discordEmbed: {
      title: `⚠️ Error / 5xx Spike — ${projectName}`,
      description: `\`${input.route}\` 5xx error rate jumped to **${input.errorRatePct}%**.${input.sampleError ? `\n\`\`\`\n${input.sampleError.slice(0, 400)}\n\`\`\`` : ''}`,
      color: 0xef4444,
      timestamp: new Date().toISOString(),
    },
    discordComponents: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 2,
            label: 'Handover to Agent',
            custom_id: encodeDiscordCustomId(handoverPayload),
          },
          {
            type: 2,
            style: 5,
            label: 'Open Console',
            url: consoleUrl,
          },
        ],
      },
    ],
  })
}

export async function notifyQuotaWarning(input: {
  projectId: string
  resource: string
  percentUsed: number
  currentValue?: string
  limitValue?: string
  force?: boolean
  baseUrl?: string
}) {
  const channel = await prisma.projectApprovalChannel.findUnique({
    where: { projectId: input.projectId },
    select: {
      alertQuotaWarnings: true,
      slackEnabled: true,
      discordEnabled: true,
      project: { select: { name: true } },
    },
  })
  if ((!input.force && !channel?.alertQuotaWarnings) || (!channel?.slackEnabled && !channel?.discordEnabled)) {
    return { skipped: true }
  }

  const projectName = channel.project.name
  const usageLine =
    input.currentValue && input.limitValue ? ` (${input.currentValue} / ${input.limitValue})` : ''
  const headline = `📊 Project reached ${input.percentUsed}% of monthly ${input.resource} limit${usageLine}`
  const consoleUrl = consoleApprovalUrl(input.projectId, undefined, input.baseUrl)

  return postAlertToChannels({
    projectId: input.projectId,
    routingTier: 'autonomy',
    slackText: `${projectName}: ${headline}`,
    slackBlocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `📊 Quota Warning — ${projectName}`, emoji: true },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `Project reached *${input.percentUsed}%* of monthly *${input.resource}* limit${usageLine}.`,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Open Console' },
            url: consoleUrl,
            action_id: 'backenly_open_console',
          },
        ],
      },
    ],
    discordEmbed: {
      title: `📊 Quota Warning — ${projectName}`,
      description: `Project reached **${input.percentUsed}%** of monthly **${input.resource}** limit${usageLine}.`,
      color: 0xf59e0b,
      timestamp: new Date().toISOString(),
    },
    discordComponents: [
      {
        type: 1,
        components: [{ type: 2, style: 5, label: 'Open Console', url: consoleUrl }],
      },
    ],
  })
}

export interface ProjectDigestSummary {
  projectId: string
  projectName: string
  period: 'daily' | 'weekly'
  changesCount: number
  deploysCount: number
  openFindingsCount: number
  activeBranchesCount: number
  zeroIncidentStreakDays: number
}

export async function buildProjectDigest(
  projectId: string,
  period: 'daily' | 'weekly',
): Promise<ProjectDigestSummary | null> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, name: true, createdAt: true },
  })
  if (!project) return null

  const windowMs = period === 'daily' ? 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000
  const since = new Date(Date.now() - windowMs)

  const [changesCount, deploysCount, openFindingsCount, activeBranchesCount, latestCritical] =
    await Promise.all([
      prisma.backendChange.count({
        where: { projectId, createdAt: { gte: since }, status: { not: 'failed' } },
      }),
      prisma.deployment.count({
        where: { projectId, createdAt: { gte: since }, environment: 'live' },
      }),
      prisma.healthFinding.count({
        where: { projectId, status: { in: ['open', 'pending_approval'] } },
      }),
      prisma.workspaceBranch.count({
        where: { projectId, status: 'active' },
      }),
      prisma.healthFinding.findFirst({
        where: { projectId, severity: { in: ['critical', 'high'] } },
        orderBy: { detectedAt: 'desc' },
        select: { detectedAt: true },
      }),
    ])

  const referenceDate = latestCritical?.detectedAt ?? project.createdAt
  const zeroIncidentStreakDays = Math.max(
    0,
    Math.floor((Date.now() - referenceDate.getTime()) / (24 * 60 * 60 * 1000)),
  )

  return {
    projectId: project.id,
    projectName: project.name,
    period,
    changesCount,
    deploysCount,
    openFindingsCount,
    activeBranchesCount,
    zeroIncidentStreakDays,
  }
}

export async function sendProjectDigest(
  projectId: string,
  forcePeriod?: 'daily' | 'weekly',
  baseUrl?: string,
) {
  const channel = await prisma.projectApprovalChannel.findUnique({
    where: { projectId },
    select: { digestFrequency: true, slackEnabled: true, discordEnabled: true },
  })
  if (!channel || (!channel.slackEnabled && !channel.discordEnabled)) {
    return { ok: false, error: 'Enable Slack or Discord before sending a digest.' }
  }

  const period: 'daily' | 'weekly' =
    forcePeriod || (channel.digestFrequency === 'daily' ? 'daily' : 'weekly')
  const summary = await buildProjectDigest(projectId, period)
  if (!summary) {
    return { ok: false, error: 'Project not found.' }
  }

  const periodLabel = period === 'daily' ? 'Daily' : 'Weekly'
  const consoleUrl = consoleApprovalUrl(projectId, undefined, baseUrl)
  const streakLabel =
    summary.zeroIncidentStreakDays === 1
      ? '1 day'
      : `${summary.zeroIncidentStreakDays} days`

  const res = await postAlertToChannels({
    projectId,
    routingTier: 'default',
    slackText: `${summary.projectName} ${periodLabel} Digest: ${summary.changesCount} changes, ${summary.deploysCount} deploys, ${streakLabel} zero-incident streak.`,
    slackBlocks: [
      {
        type: 'header',
        text: {
          type: 'plain_text',
          text: `☀️ ${periodLabel} Backend Digest — ${summary.projectName}`,
          emoji: true,
        },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Governed Changes:*\n${summary.changesCount}` },
          { type: 'mrkdwn', text: `*Production Deploys:*\n${summary.deploysCount}` },
          { type: 'mrkdwn', text: `*Active Branches:*\n${summary.activeBranchesCount}` },
          { type: 'mrkdwn', text: `*Zero-Incident Streak:*\n${streakLabel}` },
        ],
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: `Open Autonomy findings: ${summary.openFindingsCount}`,
          },
        ],
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Open Console' },
            url: consoleUrl,
            action_id: 'backenly_open_console',
          },
        ],
      },
    ],
    discordEmbed: {
      title: `☀️ ${periodLabel} Backend Digest — ${summary.projectName}`,
      color: 0x8b5cf6,
      fields: [
        { name: 'Governed Changes', value: String(summary.changesCount), inline: true },
        { name: 'Production Deploys', value: String(summary.deploysCount), inline: true },
        { name: 'Active Branches', value: String(summary.activeBranchesCount), inline: true },
        { name: 'Zero-Incident Streak', value: streakLabel, inline: true },
        { name: 'Open Findings', value: String(summary.openFindingsCount), inline: true },
      ],
      timestamp: new Date().toISOString(),
    },
    discordComponents: [
      {
        type: 1,
        components: [{ type: 2, style: 5, label: 'Open Console', url: consoleUrl }],
      },
    ],
  })

  if (res.slackSent || res.discordSent) {
    await prisma.projectApprovalChannel.update({
      where: { projectId },
      data: { lastDigestSentAt: new Date() },
    })
  }

  return {
    ok: res.slackSent || res.discordSent,
    ...res,
    summary,
  }
}

export async function runDueDigests(now = new Date()) {
  const channels = await prisma.projectApprovalChannel.findMany({
    where: {
      digestEnabled: true,
      OR: [{ slackEnabled: true }, { discordEnabled: true }],
    },
    select: {
      projectId: true,
      digestFrequency: true,
      lastDigestSentAt: true,
    },
  })

  let sent = 0
  let skipped = 0
  const errors: string[] = []

  for (const ch of channels) {
    const period: 'daily' | 'weekly' = ch.digestFrequency === 'daily' ? 'daily' : 'weekly'
    const minIntervalMs =
      period === 'daily' ? 23 * 60 * 60 * 1000 : (7 * 24 - 1) * 60 * 60 * 1000
    if (ch.lastDigestSentAt && now.getTime() - ch.lastDigestSentAt.getTime() < minIntervalMs) {
      skipped++
      continue
    }
    const res = await sendProjectDigest(ch.projectId, period)
    if (res.ok) {
      sent++
    } else if ('error' in res && res.error) {
      errors.push(`${ch.projectId}: ${res.error}`)
    }
  }

  return { checked: channels.length, sent, skipped, errors }
}

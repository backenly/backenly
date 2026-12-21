/**
 * Unit tests for Slack & Discord interactive approval adapters:
 * - Slack HMAC-SHA256 signature verification & Block Kit builder
 * - Discord Ed25519 signature verification & compact custom_id encoding
 */

import { createHmac, generateKeyPairSync, sign } from 'crypto'
import {
  buildSlackApprovalBlocks,
  buildSlackBranchesSlashResponse,
  buildSlackHistorySlashResponse,
  buildSlackSlashResponse,
  verifySlackSignature,
} from '@/lib/approvals/channels/slack'
import {
  buildDiscordApprovalMessage,
  buildDiscordBranchesSlashResponse,
  buildDiscordHistorySlashResponse,
  buildDiscordSlashResponse,
  decodeDiscordCustomId,
  encodeDiscordCustomId,
  verifyDiscordSignature,
} from '@/lib/approvals/channels/discord'
import { pickTargetChannel } from '@/lib/approvals/channels/dispatcher'
import {
  buildAgentHandoverPrompt,
  formatHandoverReply,
  hasHealthFindingHandover,
} from '@/lib/approvals/channels/types'
import type { ApprovalNotificationPayload } from '@/lib/approvals/channels/types'

const SAMPLE_PAYLOAD: ApprovalNotificationPayload = {
  kind: 'mcp',
  projectId: 'proj-123',
  projectName: 'shop-prod',
  approvalId: 'app-456',
  title: 'merge_branch: add-payments',
  handoverSupported: true,
  summary: 'Merge 2 DDL statements onto main.',
  sqlOrDetails: 'CREATE TABLE payments (id UUID PRIMARY KEY);\nALTER TABLE orders ADD COLUMN payment_id UUID;',
  requestedBy: 'MCP Agent',
  riskLevel: 'medium',
  digestOrVersion: 'digest-abc',
  consoleUrl: 'https://backenly.com/app/projects/proj-123/review-queue',
}

describe('Slack approval adapter', () => {
  const secret = 'slack-signing-secret-test'
  const body = 'payload=%7B%22test%22%3Atrue%7D'

  it('accepts a valid v0 HMAC-SHA256 signature within 5 minutes', () => {
    const now = 1_700_000_000
    const ts = String(now - 30)
    const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`
    expect(verifySlackSignature(secret, ts, body, sig, now)).toBe(true)
  })

  it('rejects expired timestamps and tampered bodies', () => {
    const now = 1_700_000_000
    const staleTs = String(now - 400)
    const staleSig = `v0=${createHmac('sha256', secret).update(`v0:${staleTs}:${body}`).digest('hex')}`
    expect(verifySlackSignature(secret, staleTs, body, staleSig, now)).toBe(false)

    const freshTs = String(now)
    const sig = `v0=${createHmac('sha256', secret).update(`v0:${freshTs}:${body}`).digest('hex')}`
    expect(verifySlackSignature(secret, freshTs, `${body}tamper`, sig, now)).toBe(false)
  })

  it('builds Block Kit cards with SQL preview and Approve/Dismiss actions', () => {
    const blocks = buildSlackApprovalBlocks(SAMPLE_PAYLOAD)
    const actions = blocks.find((b) => b.type === 'actions') as { elements: Array<{ action_id?: string; value?: string }> }
    expect(actions.elements).toHaveLength(3)
    expect(actions.elements[0].action_id).toBe('backenly_approve')
    expect(JSON.parse(actions.elements[0].value!)).toMatchObject({
      projectId: 'proj-123',
      approvalId: 'app-456',
      decision: 'approve',
      digestOrVersion: 'digest-abc',
    })
  })
})

describe('Discord approval adapter', () => {
  it('verifies Ed25519 signatures and rejects tampered payloads', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
    const rawPubHex = spki.subarray(spki.length - 32).toString('hex')

    const timestamp = '1700000000'
    const body = JSON.stringify({ type: 1 })
    const sig = sign(null, Buffer.from(`${timestamp}${body}`, 'utf8'), privateKey).toString('hex')

    expect(verifyDiscordSignature(rawPubHex, timestamp, body, sig)).toBe(true)
    expect(verifyDiscordSignature(rawPubHex, timestamp, '{"type":2}', sig)).toBe(false)
    expect(verifyDiscordSignature('invalid', timestamp, body, sig)).toBe(false)
  })

  it('round-trips compact custom_id within 100 chars and builds embed + components', () => {
    const customId = encodeDiscordCustomId({
      projectId: 'proj-123',
      kind: 'architecture',
      approvalId: 'finding-789',
      decision: 'approve',
      digestOrVersion: 'v12',
    })
    expect(customId.length).toBeLessThanOrEqual(100)
    expect(decodeDiscordCustomId(customId)).toEqual({
      projectId: 'proj-123',
      kind: 'architecture',
      approvalId: 'finding-789',
      decision: 'approve',
      digestOrVersion: 'v12',
    })

    const msg = buildDiscordApprovalMessage(SAMPLE_PAYLOAD)
    expect(msg.embeds[0].title).toContain('merge_branch: add-payments')
    expect(msg.components[0].components).toHaveLength(4)
  })
})

describe('Channel routing and slash commands', () => {
  it('routes high-risk and autonomy notifications to dedicated channels with fallback', () => {
    expect(
      pickTargetChannel('C_DEFAULT', 'C_PROD', 'C_DEV', { riskLevel: 'high', kind: 'mcp' }),
    ).toBe('C_PROD')
    expect(
      pickTargetChannel('C_DEFAULT', 'C_PROD', 'C_DEV', { riskLevel: 'medium', kind: 'health_finding' }),
    ).toBe('C_DEV')
    expect(
      pickTargetChannel('C_DEFAULT', null, null, { riskLevel: 'high', kind: 'mcp' }),
    ).toBe('C_DEFAULT')
  })

  it('builds /backenly status and pending responses for Slack and Discord', () => {
    const items = [
      {
        id: 'app-1',
        kind: 'mcp' as const,
        title: 'drop_table: temp',
        target: 'temp',
        handoverSupported: true,
        createdAt: new Date().toISOString(),
      },
    ]
    const slackStatus = buildSlackSlashResponse('status', 'shop-prod', 'proj-1', items)
    expect(slackStatus.text).toContain('1 pending')

    const slackPending = buildSlackSlashResponse('pending', 'shop-prod', 'proj-1', items)
    expect(slackPending.blocks).toHaveLength(2)

    const discordPending = buildDiscordSlashResponse('pending', 'shop-prod', 'proj-1', items)
    expect(discordPending.data.embeds?.[0].title).toContain('Pending Approvals (1)')
  })

  it('falls back to console link + compact prompt when handover exceeds channel character limit', () => {
    const hugeSql = 'SELECT 1;\n'.repeat(400)
    const reply = formatHandoverReply({
      projectId: 'proj-1',
      kind: 'mcp',
      approvalId: 'app-999',
      title: 'huge_migration',
      sqlOrDetails: hugeSql,
      maxChars: 1950,
      consoleUrl: 'https://backenly.com/app/projects/proj-1/autonomy',
    })
    expect(reply.length).toBeLessThanOrEqual(1950)
    expect(reply).toContain('too large for this chat channel')
    expect(reply).toContain('https://backenly.com/app/projects/proj-1/autonomy')
    expect(reply).toContain('check_approval')
  })

  it('builds /backenly history and /backenly branches responses for Slack and Discord', () => {
    const slackHist = buildSlackHistorySlashResponse('shop-prod', [
      { seq: 48, summary: 'add orders index', status: 'healthy', actor: 'alice@co.io', via: 'slack' },
    ])
    expect(JSON.stringify(slackHist)).toContain('#48')
    expect(JSON.stringify(slackHist)).toContain('via Slack')

    const discordHist = buildDiscordHistorySlashResponse('shop-prod', [
      { seq: 49, summary: 'create invoices', status: 'healthy', actor: 'bob@co.io', via: 'discord' },
    ])
    expect(discordHist.data.embeds?.[0].description).toContain('#49')
    expect(discordHist.data.embeds?.[0].description).toContain('via Discord')

    const slackBranches = buildSlackBranchesSlashResponse('shop-prod', 'proj-1', [
      { id: 'br-1', name: 'feat-checkout', diffCount: 3 },
    ])
    expect(JSON.stringify(slackBranches)).toContain('feat-checkout')
    expect(JSON.stringify(slackBranches)).toContain('branch_merge')

    const discordBranches = buildDiscordBranchesSlashResponse('shop-prod', 'proj-1', [
      { id: 'br-1', name: 'feat-checkout', diffCount: 3 },
    ])
    expect(discordBranches.data.embeds?.[0].description).toContain('feat-checkout')
    expect(discordBranches.data.components?.[0].components).toHaveLength(2)
  })

  it('builds tailored handover prompts for error_spike and branch_merge', () => {
    const errPrompt = buildAgentHandoverPrompt({
      projectId: 'proj-1',
      kind: 'error_spike',
      approvalId: '/api/v1/orders',
      title: '5xx spike on /api/v1/orders',
    })
    expect(errPrompt).toContain('5xx errors')
    expect(errPrompt).toContain('/api/v1/orders')

    const brPrompt = buildAgentHandoverPrompt({
      projectId: 'proj-1',
      kind: 'branch_merge',
      approvalId: 'br-1',
      title: 'Merge feat-checkout',
    })
    expect(brPrompt).toContain('preview branch')
    expect(brPrompt).toContain('br-1')
  })

  it('gates Handover to Agent button by handoverSupported and backend finding context', () => {
    expect(hasHealthFindingHandover({ title: 'Informational warning' })).toBe(false)
    expect(hasHealthFindingHandover({ sql: 'ALTER TABLE orders ENABLE ROW LEVEL SECURITY;' })).toBe(true)
    expect(hasHealthFindingHandover({ fix: { type: 'add_rls' } })).toBe(true)

    const archPayload: ApprovalNotificationPayload = {
      ...SAMPLE_PAYLOAD,
      kind: 'architecture',
      handoverSupported: false,
    }
    const slackBlocks = buildSlackApprovalBlocks(archPayload)
    expect(JSON.stringify(slackBlocks)).not.toContain('backenly_handover')

    const discordMsg = buildDiscordApprovalMessage(archPayload)
    expect(discordMsg.components[0].components).toHaveLength(3)
    expect(JSON.stringify(discordMsg.components)).not.toContain('Handover to Agent')

    const noHandoverItems = [
      {
        id: 'arch-1',
        kind: 'architecture' as const,
        title: 'Extract refunds table',
        target: 'architecture_evolution',
        handoverSupported: false,
        createdAt: new Date().toISOString(),
      },
    ]
    const slackPending = buildSlackSlashResponse('pending', 'shop-prod', 'proj-1', noHandoverItems)
    expect(JSON.stringify(slackPending)).not.toContain('backenly_handover')
    const discordPending = buildDiscordSlashResponse('pending', 'shop-prod', 'proj-1', noHandoverItems)
    expect(discordPending.data.components).toBeUndefined()

    const emptyBranchSlack = buildSlackBranchesSlashResponse('shop-prod', 'proj-1', [
      { id: 'br-0', name: 'empty-branch', diffCount: 0 },
    ])
    expect(JSON.stringify(emptyBranchSlack)).not.toContain('backenly_handover')
    const emptyBranchDiscord = buildDiscordBranchesSlashResponse('shop-prod', 'proj-1', [
      { id: 'br-0', name: 'empty-branch', diffCount: 0 },
    ])
    expect(emptyBranchDiscord.data.components[0].components).toHaveLength(1)
  })
})

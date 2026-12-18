export type ApprovalKind = 'mcp' | 'health_finding' | 'architecture'

export type ApprovalDecision = 'approve' | 'reject' | 'handover'

export interface ApprovalNotificationPayload {
  kind: ApprovalKind
  projectId: string
  projectName: string
  approvalId: string
  title: string
  summary: string
  sqlOrDetails?: string
  requestedBy: string
  riskLevel: 'high' | 'medium' | 'normal'
  /** Bound shownDigest (regional Cloud MCP) or planVersion (architecture evolution). */
  digestOrVersion?: string
  consoleUrl: string
}

export interface ChannelButtonPayload {
  projectId: string
  kind: ApprovalKind
  approvalId: string
  decision: ApprovalDecision
  digestOrVersion?: string
}

export function consoleApprovalUrl(projectId: string, _kind?: ApprovalKind, baseUrl?: string): string {
  const base = (baseUrl || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/$/, '')
  return `${base}/app/projects/${projectId}/autonomy`
}

export function buildAgentHandoverPrompt(input: {
  projectId: string
  kind: ApprovalKind
  approvalId: string
  title?: string
  sqlOrDetails?: string
}): string {
  const isTest = input.approvalId === 'test-card'
  const title = input.title || (isTest ? 'Test Approval Card — Add payments & payment_events tables + RLS' : `${input.kind} approval`)
  const details =
    input.sqlOrDetails ||
    (isTest
      ? [
          'CREATE TABLE IF NOT EXISTS payments (',
          '  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),',
          '  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,',
          '  user_id UUID NOT NULL REFERENCES users(id),',
          '  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),',
          '  currency TEXT NOT NULL DEFAULT \'usd\',',
          '  status TEXT NOT NULL DEFAULT \'pending\',',
          '  created_at TIMESTAMPTZ NOT NULL DEFAULT now()',
          ');',
          'CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments(order_id);',
          'ALTER TABLE payments ENABLE ROW LEVEL SECURITY;',
          'CREATE POLICY payments_owner_select ON payments FOR SELECT USING (user_id = auth.uid());',
        ].join('\n')
      : undefined)

  return [
    `I am handing over a pending Backenly ${input.kind} approval for deep review before execution.`,
    ``,
    `Context:`,
    `- Project ID: ${input.projectId}`,
    `- Approval ID: ${input.approvalId}`,
    `- Type: ${input.kind}`,
    `- Request: ${title}`,
    details ? `\nProposed Changes / SQL:\n${details}` : null,
    ``,
    `Instructions for you (Coding Agent):`,
    `1. Call the Backenly MCP \`check_approval\` tool for approval "${input.approvalId}" on project "${input.projectId}" to inspect the full queued payload, target, and current status.`,
    `2. Verify whether this change has any destructive side effects, missing indexes, foreign-key table locks, or data-loss risks.`,
    `3. Audit Row-Level Security (RLS) policies and multi-tenant isolation to confirm no unauthorized role can read or mutate rows.`,
    `4. Check if any frontend SDK types, REST endpoints, or webhook consumers will break after this change applies.`,
    `5. Confirm how this change can be rolled back safely via Backenly's governed change history if a regression occurs.`,
    `6. Summarize the exact risk level and either confirm it is safe to approve or propose a safer, non-breaking alternative plan.`,
  ]
    .filter((line) => line !== null)
    .join('\n')
}

export function formatHandoverReply(input: {
  projectId: string
  kind: ApprovalKind
  approvalId: string
  title?: string
  sqlOrDetails?: string
  maxChars: number
  consoleUrl?: string
}): string {
  const fullPrompt = buildAgentHandoverPrompt(input)
  const wrapped = `Copy this prompt into your coding agent (Claude Code / Cursor / Codex):\n\`\`\`\n${fullPrompt}\n\`\`\``
  if (wrapped.length <= input.maxChars) {
    return wrapped
  }

  const url = input.consoleUrl || consoleApprovalUrl(input.projectId, input.kind)
  const compactPrompt = [
    `Review Backenly ${input.kind} approval "${input.approvalId}" on project "${input.projectId}".`,
    input.title ? `Request: ${input.title}` : null,
    `The full SQL/diff was too large for chat. Call MCP \`check_approval\` for "${input.approvalId}" to read the full payload before applying.`,
  ]
    .filter(Boolean)
    .join('\n')

  const fallback = [
    `The full prompt is too large for this chat channel (${wrapped.length.toLocaleString()} chars).`,
    `Open the Backenly Console to inspect the full diff: ${url}`,
    ``,
    `Or paste this compact handover prompt into your coding agent:`,
    `\`\`\`\n${compactPrompt}\n\`\`\``,
  ].join('\n')

  return fallback.length <= input.maxChars
    ? fallback
    : `Prompt is too large for chat. Open the Backenly Console to review approval "${input.approvalId}": ${url}`
}

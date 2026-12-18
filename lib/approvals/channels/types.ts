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
  summary?: string
  sqlOrDetails?: string
}): string {
  const details = input.sqlOrDetails
    ? input.sqlOrDetails.length > 550
      ? `${input.sqlOrDetails.slice(0, 535)}\n... (truncated)`
      : input.sqlOrDetails
    : undefined

  return [
    `# Backenly Change Handover — Review & Safe Execution`,
    `A team member handed over a pending Backenly approval for you to inspect, verify, and either refine or guide to safe execution.`,
    ``,
    `- Project ID: ${input.projectId}`,
    `- Approval Kind: ${input.kind}`,
    `- Approval ID: ${input.approvalId}`,
    input.title ? `- Request: ${input.title}` : null,
    input.summary ? `- Summary: ${input.summary}` : null,
    details ? `\nProposed SQL / Statements:\n${details}` : null,
    ``,
    `## Instructions for Coding Agent`,
    `1. Inspect the current approval state using the Backenly MCP tool \`check_approval\` (approvalId: "${input.approvalId}", projectId: "${input.projectId}").`,
    `2. Inspect the live database schema, RLS policies, and recent change history on the project to verify there are no unintended side effects, data loss, or breaking frontend contract changes.`,
    `3. If the proposed change is unsafe or incomplete, do NOT bypass governance — propose a safer, backward-compatible alternative (or use a preview branch first) and explain the exact impact.`,
    `4. Remember: only a project admin can approve destructive changes, restores, or merges. Summarize your findings clearly so the admin can decide in Backenly, Slack, or Discord.`,
  ]
    .filter((line) => line !== null)
    .join('\n')
}

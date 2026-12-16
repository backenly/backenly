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
  return [
    `Review Backenly ${input.kind} approval "${input.approvalId}" on project "${input.projectId}".`,
    input.title ? `Request: ${input.title}` : null,
    input.sqlOrDetails ? `Details:\n${input.sqlOrDetails}` : null,
    `Check its status via MCP (check_approval) or propose an updated plan before applying.`,
  ]
    .filter(Boolean)
    .join('\n')
}

export type ApprovalKind = 'mcp' | 'health_finding' | 'architecture'

export type ApprovalDecision = 'approve' | 'reject'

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

export function consoleApprovalUrl(projectId: string, kind: ApprovalKind): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/$/, '')
  if (kind === 'mcp') return `${base}/app/projects/${projectId}/review-queue`
  return `${base}/app/projects/${projectId}/autonomy`
}

/**
 * Lightweight in-memory store for recent test-card button clicks from Slack/Discord
 * so the Settings UI can show live confirmation when a user tests Approve/Dismiss.
 */

export interface TestChannelAction {
  channel: 'slack' | 'discord'
  decision: 'approve' | 'reject'
  actor: string
  at: string
}

const lastTestActions = new Map<string, TestChannelAction>()

export function recordTestChannelAction(projectId: string, action: TestChannelAction): void {
  if (lastTestActions.size > 500) lastTestActions.clear()
  lastTestActions.set(projectId, action)
}

export function getLastTestChannelAction(projectId: string): TestChannelAction | null {
  return lastTestActions.get(projectId) ?? null
}

/**
 * How a change reads in the console: one status label per outcome, and the
 * plain names of its lifecycle events. Shared by the list, the details and the
 * restore dialog so a state is never called two different things.
 */

import type { StatusTone } from '@/components/inspector/kit'
import type { ChangeOutcomeState, ChangeSummary } from '@/lib/changes/history'

export const OUTCOME: Record<ChangeOutcomeState, { tone: StatusTone; label: string }> = {
  healthy: { tone: 'operational', label: 'Verified' },
  unverified: { tone: 'attention', label: 'Not verified' },
  recovered: { tone: 'managed', label: 'Recovered automatically' },
  restored: { tone: 'neutral', label: 'Restored' },
  awaiting_approval: { tone: 'attention', label: 'Restore requires approval' },
  kept: { tone: 'attention', label: 'Kept, checks failed' },
  needs_attention: { tone: 'failed', label: 'Needs attention' },
  in_progress: { tone: 'beta', label: 'In progress' },
  failed: { tone: 'paused', label: 'Not applied' },
}

export function outcomeOf(c: Pick<ChangeSummary, 'outcome' | 'status'>): { tone: StatusTone; label: string } {
  if (c.outcome.state === 'in_progress') {
    return { tone: 'beta', label: c.status === 'recovering' ? 'Restoring…' : c.status === 'verifying' ? 'Verifying…' : 'Applying…' }
  }
  return OUTCOME[c.outcome.state] ?? { tone: 'neutral', label: c.status }
}

/** Waiting for a person's decision: the row offers it directly. */
export function awaitsDecision(c: Pick<ChangeSummary, 'outcome'>): boolean {
  return c.outcome.state === 'awaiting_approval' || c.outcome.state === 'needs_attention'
}

/**
 * Who a change is credited to, in the row and the drawer: who made it, or for
 * a branch merge who merged it and who wrote it, so the two are never read as
 * one person ("Ada, merging branch add-refunds, written by MCP Key (Lin's
 * agent)"). The person merging leads it, as their mark leads the row.
 */
export function creditOf(c: Pick<ChangeSummary, 'actor'> & { merge?: ChangeSummary['merge'] }): string {
  return c.merge?.credit ?? c.actor.label
}

/**
 * The parts of the backend a change can touch, in the sidebar's order: the
 * History page's filter and each row's facts (ChangeSummary.resources).
 * Function environment values are called secrets everywhere now (project
 * decision 3); the id stays `env`, so ?part=env links keep working.
 */
export const RESOURCES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'database', label: 'Database' },
  { id: 'auth', label: 'Auth' },
  { id: 'storage', label: 'Storage' },
  { id: 'functions', label: 'Functions' },
  { id: 'integrations', label: 'Integrations' },
  { id: 'webhooks', label: 'Webhooks' },
  { id: 'env', label: 'Secrets' },
  { id: 'keys', label: 'API keys' },
  { id: 'frontends', label: 'Allowed origins' },
  { id: 'addresses', label: 'Allowed addresses' },
]
const RESOURCE_LABEL = new Map(RESOURCES.map((r) => [r.id, r.label]))

export function resourceLabels(ids: readonly string[]): string {
  return RESOURCES.filter((r) => ids.includes(r.id)).map((r) => r.label).join(', ') || RESOURCE_LABEL.get('database')!
}

export const EVENT: Record<string, string> = {
  checkpointed: 'Checkpoint taken',
  applied: 'Applied',
  apply_failed: 'Failed before changing anything',
  partially_applied: 'Failed part-way',
  verified: 'Verified',
  verification_inconclusive: 'Could not be fully verified',
  verification_failed: 'Failed verification',
  recovery_planned: 'Recovery checked',
  recovery_escalated: 'Sent for approval',
  recovery_started: 'Restore started',
  recovery_completed: 'Recovered',
  recovery_verified: 'Restore verified',
  recovery_failed: 'Restore did not complete',
  restored: 'Previous state restored',
  reapplied: 'Reapplied',
  manual_intervention_required: 'Automation stopped for a person',
  kept: 'Kept as it is',
  reconciled: 'Settled after an interruption',
}

/** Older relative wording, kept for the pages that still import it (Auth email settings). New code uses formatTime. */
export function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

/** Kept for Monitoring's older log explorer. New code uses formatTime. */
export function when(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })
}

/**
 * How long a restore point is kept, and how long its vault keeps data.
 *
 * This is retention, not a promise that a change can be undone. Whether a
 * restore is possible, lossless, or needs a person is decided per change, from
 * its own record and today's data (lib/changes/recovery.ts). What the plan
 * decides is only how long the restore point and the data it kept are held:
 * the plan's log retention (7 days on Free, 30 on Pro, 90 on Enterprise, 365
 * self-hosted). Kept data outlives that by a grace week before it is purged, so
 * a restore started at the edge of the window never finds its vault emptied
 * under it.
 *
 * The plan is the one the project bills to: its organization's, as deploy
 * rollback reads it (lib/deployment/rollback.ts). It used to be the plan of
 * the person who created the project, whose own organization is a different
 * account: a Pro team's project showed "Restorable for 7 days", refused older
 * restores and had its kept data dropped at 14 days instead of 37.
 */

import { prisma } from '@/lib/db/prisma'
import { accountOf } from '@/lib/usage/account'

export const DEFAULT_WINDOW_DAYS = 7
export const VAULT_GRACE_DAYS = 7

/**
 * The project's restore window in days, or null when its plan cannot be read
 * right now. Null is not a short window: the purge keeps the data and restores
 * are not refused for their age (lib/changes/retention.ts, recovery.ts), so a
 * billing fault can never be what deletes a customer's kept data.
 */
export async function rollbackWindowDays(projectId: string): Promise<number | null> {
  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { userId: true, organizationId: true },
    })
    if (!project) return null
    const account = accountOf(project)
    if (!account) return DEFAULT_WINDOW_DAYS
    const { getAccountEntitlements } = await import('@/lib/entitlements')
    const ent = await getAccountEntitlements(account)
    const days = ent?.logRetentionDays
    return typeof days === 'number' && days > 0 ? days : DEFAULT_WINDOW_DAYS
  } catch (err) {
    console.warn(`[ChangeRetention] project=${projectId}: the plan could not be read, so no restore window applies this time:`, err instanceof Error ? err.message : String(err))
    return null
  }
}

/** When a restore point's window ends; null when the window is not known. */
export function windowEndsAt(createdAt: Date, windowDays: number | null): Date | null {
  if (windowDays === null) return null
  return new Date(createdAt.getTime() + windowDays * 24 * 60 * 60 * 1000)
}

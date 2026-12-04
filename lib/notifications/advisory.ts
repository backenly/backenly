/**
 * Advisory notices: what a background pass found and filed for review.
 *
 * Three passes tell the owner what they filed: the infrastructure scan
 * (lib/ai/infra-intelligence.ts, every minute), the architecture stage
 * (lib/ai/architecture-evolution.ts, daily) and frontend-backend alignment
 * (lib/ai/frontend-coevolution.ts, daily). Their findings are on the Autonomy
 * page either way; the notice only points there.
 *
 * Each wrote its notice straight into platform_notifications with a field the
 * table does not have, and swallowed the error, so none ever appeared. They now
 * go through createPlatformNotification, under the `autonomous_action`
 * preference, with three rules:
 *   - in-app only: advice is not worth an email, and the infrastructure scan
 *     runs every minute;
 *   - at most one per project and kind a day (lib/notifications/slots.ts);
 *   - a notice that could not be saved is logged, and its day is given back so
 *     the next pass tries again.
 */
import { createPlatformNotification } from './platform'
import { claimProjectSlot, releaseProjectSlot } from './slots'

export type AdvisoryKind = 'infra_intelligence' | 'architecture_evolution' | 'frontend_coevolution'

/** At most one advisory notice per project and kind in this window. */
export const ADVISORY_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * Tell the project's owner, in the app only, what a pass filed. Answers
 * whether a notice was saved. Never throws: a notice must not fail the pass.
 */
export async function notifyAdvisory(
  projectId: string,
  userId: string | null | undefined,
  kind: AdvisoryKind,
  notice: { title: string; body: string; metadata?: Record<string, unknown> },
): Promise<boolean> {
  if (!userId) return false
  const now = new Date()
  const key = `advisory:${kind}`
  try {
    if (!(await claimProjectSlot(projectId, key, ADVISORY_WINDOW_MS, now))) return false
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://backenly.com'
    const outcome = await createPlatformNotification({
      userId,
      type: 'autonomous_action',
      title: notice.title,
      body: notice.body,
      metadata: { ...notice.metadata, projectId, source: kind, actionUrl: `${appUrl}/app/projects/${projectId}/autonomy` },
      channels: { inApp: true, email: false },
    })
    if (outcome.inApp === 'failed') {
      await releaseProjectSlot(projectId, key, now)
      console.warn(`[AdvisoryNotice] ${kind} notice for project ${projectId} was not saved; the next pass tries again`)
      return false
    }
    return outcome.inApp === 'created'
  } catch (err) {
    console.warn(`[AdvisoryNotice] ${kind} notice for project ${projectId} failed:`, err instanceof Error ? err.message : String(err))
    return false
  }
}

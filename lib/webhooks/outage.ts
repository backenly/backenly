/**
 * ONE "ENDPOINT PERSISTENTLY FAILING" NOTICE PER OUTAGE
 * =====================================================
 *
 * A delivery gives up after its fifth attempt, about 36 minutes after its event
 * (./index.ts). Each one that did used to tell the endpoint's owner on its own,
 * by notice and by email, and start a full observer scan, so an endpoint down
 * for three hours at two events a minute sent hundreds of emails, still coming
 * after it recovered (production audit 2026-12-05, J1).
 *
 * An outage is a fact about the endpoint now, `webhooks."failureNoticeAt"`. The
 * first delivery that gives up claims it, and only that one tells the owner and
 * starts the scan. The endpoint's next successful delivery (an event, a retry, a
 * test or a send-again) ends the outage and marks its notice resolved, with no
 * email. A delivery that gives up after that starts a new outage.
 *
 * The claim is one conditional UPDATE, so deliveries giving up at the same
 * moment cannot both win, and it does not depend on which notification channels
 * the owner has turned on: with in-app notices off there is no notice row to
 * find, and the email must still go once, not never and not every time.
 */

import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'

/** Mark the endpoint failing. True for the delivery that starts the outage, false while one is already open. */
export async function claimFailureNotice(webhookId: string): Promise<boolean> {
  // history: delivery state, not configuration: when the owner was told the endpoint is failing
  const { count } = await prisma.webhook.updateMany({
    where: { id: webhookId, failureNoticeAt: null },
    data: { failureNoticeAt: new Date() },
  })
  return count === 1
}

/**
 * A delivery to the endpoint succeeded: end its outage, if one is open, and
 * mark the outage's notice resolved. Nobody is told; the notice stays in the
 * owner's list, read, with when it was resolved.
 */
export async function endFailureNotice(webhookId: string): Promise<void> {
  // history: delivery state, not configuration: the endpoint answered again
  const { count } = await prisma.webhook.updateMany({
    where: { id: webhookId, failureNoticeAt: { not: null } },
    data: { failureNoticeAt: null },
  })
  if (count === 0) return

  const open = await prisma.platformNotification.findMany({
    where: {
      read: false,
      AND: [
        { metadata: { path: ['notice'], equals: 'webhook_failing' } },
        { metadata: { path: ['webhookId'], equals: webhookId } },
      ],
    },
    select: { id: true, metadata: true },
  })
  const resolvedAt = new Date()
  for (const notice of open) {
    const metadata = (notice.metadata ?? {}) as Prisma.JsonObject
    await prisma.platformNotification.update({
      where: { id: notice.id },
      data: { read: true, readAt: resolvedAt, metadata: { ...metadata, resolvedAt: resolvedAt.toISOString() } },
    })
  }
}

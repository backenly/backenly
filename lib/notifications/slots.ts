/**
 * Once-per-window notice slots, one row per project and key.
 *
 * A notice that must go out at most once in a window (a project's critical
 * alert once a day, an advisory once a day) claims its slot with a
 * compare-and-set on one project_preferences row: the UPDATE matches only while
 * the last claim is older than the window, and PostgreSQL lets exactly one
 * concurrent writer match. The slot does not depend on any channel the owner
 * chose: looking for the in-app notice instead is how an owner with in-app
 * notices off got an email on every pass.
 *
 * A claim whose notice could not be delivered is released, so the next pass
 * tries again: a notice counts as sent once it was delivered, not once it was
 * attempted.
 */
import { prisma } from '@/lib/db/prisma'

const SLOT_TYPE = 'alerting'

/** Create the slot's row if it is missing, last claimed at `lastClaimed` (never, by default). */
async function ensureSlot(projectId: string, key: string, lastClaimed: Date): Promise<void> {
  await prisma.projectPreference
    .upsert({
      where: { projectId_type_key: { projectId, type: SLOT_TYPE, key } },
      create: { projectId, type: SLOT_TYPE, key, value: '', confidence: 1, lastSeen: lastClaimed },
      update: {},
    })
    .catch(() => {
      /* a concurrent creator won; the conditional update below still decides */
    })
}

/** When the slot was last claimed, or null when it never was. */
export async function slotLastClaimed(projectId: string, key: string): Promise<Date | null> {
  const row = await prisma.projectPreference.findUnique({
    where: { projectId_type_key: { projectId, type: SLOT_TYPE, key } },
    select: { lastSeen: true },
  })
  return row && row.lastSeen.getTime() > 0 ? row.lastSeen : null
}

/**
 * Claim the slot at `now` when its last claim is older than `windowMs`.
 * `firstLastClaimed` seeds a slot that does not exist yet, for a slot that
 * takes over from another one.
 */
export async function claimProjectSlot(
  projectId: string,
  key: string,
  windowMs: number,
  now: Date,
  firstLastClaimed: Date = new Date(0),
): Promise<boolean> {
  await ensureSlot(projectId, key, firstLastClaimed)
  const claimed = await prisma.projectPreference.updateMany({
    where: { projectId, type: SLOT_TYPE, key, lastSeen: { lt: new Date(now.getTime() - windowMs) } },
    data: { lastSeen: now, value: now.toISOString() },
  })
  return claimed.count === 1
}

/** Give back a claim made at `claimedAt`, when nothing has claimed the slot since. */
export async function releaseProjectSlot(projectId: string, key: string, claimedAt: Date): Promise<void> {
  await prisma.projectPreference.updateMany({
    where: { projectId, type: SLOT_TYPE, key, lastSeen: claimedAt },
    data: { lastSeen: new Date(0), value: '' },
  })
}

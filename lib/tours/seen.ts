/**
 * Which one-time tours a user has already seen (the `user_tours_seen` table).
 *
 * A tour is shown at most once per user: finishing it and skipping it both
 * write the row. Reads FAIL CLOSED: if the table is not there yet (a release
 * ahead of its migration) the answer is "unavailable" and the tour does not
 * run, rather than "not seen", which would show it on every visit.
 */

import { prisma } from '@/lib/db/prisma'

/** Every tour the console knows. A client cannot mark anything else. */
export const TOUR_IDS = ['console', 'start-choice'] as const
export type TourId = (typeof TOUR_IDS)[number]

export function isTourId(value: unknown): value is TourId {
  return typeof value === 'string' && (TOUR_IDS as readonly string[]).includes(value)
}

export interface ToursSeen {
  /** False when the table is missing: callers must not show any tour. */
  available: boolean
  seen: TourId[]
}

function isMissingTable(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string } } | null
  return e?.code === 'P2021' || e?.meta?.code === '42P01'
}

/**
 * The first-run introduction (the `start-choice` tour, components/onboarding/intro) is
 * for accounts made after it shipped, never for people who already had a Backenly
 * account (founder, 2026-12-02: "only to new upcoming users, not to current users who
 * already building or already took account in backenly before"). An account made before
 * this moment reads `start-choice` as answered, so the introduction never opens by itself
 * for it; anyone can still open it from Help → Introduction or ⌘K.
 */
export const INTRODUCTION_SINCE = new Date('2026-12-02T00:00:00.000Z')

/**
 * True for an account made before the introduction existed. An account whose age cannot
 * be read counts as existing: like every read here, it fails closed (no introduction)
 * rather than showing it to someone it was not made for.
 */
export function predatesIntroduction(createdAt: Date | null | undefined, since: Date = INTRODUCTION_SINCE): boolean {
  if (!(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())) return true
  return createdAt.getTime() < since.getTime()
}

export async function readToursSeen(userId: string): Promise<ToursSeen> {
  try {
    const [rows, account] = await Promise.all([
      prisma.userTourSeen.findMany({ where: { userId }, select: { tourId: true } }),
      prisma.user.findUnique({ where: { id: userId }, select: { createdAt: true } }),
    ])
    const seen = rows.map((r) => r.tourId).filter(isTourId)
    if (!seen.includes('start-choice') && predatesIntroduction(account?.createdAt)) seen.push('start-choice')
    return { available: true, seen }
  } catch (err) {
    if (isMissingTable(err)) return { available: false, seen: [] }
    throw err
  }
}

/** Idempotent: a second tab finishing the same tour changes nothing. */
export async function markTourSeen(userId: string, tourId: TourId): Promise<boolean> {
  try {
    await prisma.userTourSeen.createMany({ data: [{ userId, tourId }], skipDuplicates: true })
    return true
  } catch (err) {
    if (isMissingTable(err)) return false
    throw err
  }
}

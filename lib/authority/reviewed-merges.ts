/**
 * The merges a person reviewed that changed a table lately, from the change
 * ledger: what keeps Backenly's own repairs of that table waiting for a
 * person for a while after the merge (lib/authority/decision.ts,
 * `recently_merged`).
 *
 * Production, 2026-12-01: a teammate approved a branch merge that created a
 * table, and 3.5 seconds later autonomy added an index to it on its own. The
 * index was sensible, but it was the next change to a table a person had just
 * reviewed, and nobody reviewed it. Every governed change records where it
 * came from and on whose authority (BackendChange.source, actorUserId), and
 * the tables it left changed (its footprint), so the ledger can say which
 * tables a reviewed merge touched and who approved it.
 */
import { prisma } from '@/lib/db/prisma'
import { footprintTables } from '@/lib/changes/diff'
import type { TableChange } from '@/lib/changes/types'

/** How long after a reviewed merge Backenly leaves the tables it changed to people. */
export const MERGE_HOLD_MS = 24 * 60 * 60 * 1000

/** Change states in which a merge left nothing on production. */
const LEFT_NOTHING = new Set(['failed', 'recovered'])

export interface ReviewedMerge {
  /** The merge's change number: "change #157". */
  seq: number
  /** The name of the person who approved it, when it can be read. */
  approvedBy: string | null
  minutesBefore: number
  /** When the merge was recorded (ISO): its hold ends MERGE_HOLD_MS after. */
  at: string
}

const bare = (name: string) => name.replace(/^.*\./, '').replace(/"/g, '')

/**
 * The reviewed merges of the last MERGE_HOLD_MS that left `table` changed,
 * newest first. Throws when the ledger cannot be read: the caller must treat
 * that as unknown, not as "no merge".
 */
export async function reviewedMergesOf(projectId: string, table: string, now: Date = new Date()): Promise<ReviewedMerge[]> {
  const rows = await prisma.backendChange.findMany({
    where: { projectId, source: 'branch_merge', createdAt: { gte: new Date(now.getTime() - MERGE_HOLD_MS) } },
    orderBy: { seq: 'desc' },
    select: { seq: true, actorUserId: true, createdAt: true, footprint: true, status: true },
  })
  const target = bare(table)
  const touching = rows.filter((r) => {
    if (LEFT_NOTHING.has(r.status)) return false
    const footprint = Array.isArray(r.footprint) ? (r.footprint as unknown as TableChange[]) : []
    return footprintTables(footprint).after.some((t) => bare(t) === target)
  })
  if (touching.length === 0) return []

  const actorIds = [...new Set(touching.map((r) => r.actorUserId).filter((id): id is string => !!id))]
  const actors = actorIds.length
    ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
    : []
  const nameOf = new Map(actors.map((a) => [a.id, a.name?.trim() || null]))
  return touching.map((r) => ({
    seq: r.seq,
    approvedBy: r.actorUserId ? nameOf.get(r.actorUserId) ?? null : null,
    minutesBefore: Math.max(0, Math.round((now.getTime() - r.createdAt.getTime()) / 60_000)),
    at: r.createdAt.toISOString(),
  }))
}

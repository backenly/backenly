/**
 * Move server keys still on the old default rate to their plan's rate.
 *
 * Until December 2026 every key was created with 1,000 requests an hour unless
 * its creator named a rate: the schema's default (prisma/schema.prisma, ApiKey)
 * and the API key route's. A server key now gets its plan's per-minute rate
 * (lib/quota/kernel.ts defaultServerKeyRate). This moves the server keys that
 * still carry exactly 1,000 per 3,600 seconds onto that rate. It runs once, at
 * release, from scripts/raise-default-key-rates.ts, which reports what it would
 * change unless it is given --apply.
 *
 * A one-off step rather than a marker read on every request: the request path
 * keeps reading the key's own numbers, with no plan lookup and no special
 * value to recognise.
 *
 * Which keys:
 *   - a server key: the service role, or a dashboard key. A browser key is
 *     limited per address, and the schema's default is what gives it the
 *     burst brake (lib/security/shared-key.ts), so it is left alone;
 *   - not an agent's key (scope mcp), which has 600 an hour by design;
 *   - not expired;
 *   - exactly 1,000 per 3,600 seconds. A rate anyone set by hand to anything
 *     else stays as it is.
 *
 * What cannot be told apart: a key whose owner sent exactly 1,000 per 3,600
 * seconds, on creating it or since. No marker is stored, and the console has
 * never sent a rate when it creates a key. Such a key moves too, to a higher
 * rate than it had.
 *
 * Each project's keys change in one governed change (lib/changes/ledger.ts):
 * the project's history says what happened, and restoring it puts the old
 * rates back.
 */
import { prisma } from '@/lib/db/prisma'
import { governedChange } from '@/lib/changes/ledger'
import { withChangeAttribution } from '@/lib/changes/attribution'
import { DEFAULT_KEY_RATE } from '@/lib/security/shared-key'
import { defaultServerKeyRate } from '@/lib/quota/kernel'

export interface RaisedKeyRates {
  /** Server keys found on the old default. */
  found: number
  /** Keys moved (0 on a dry run). */
  moved: number
  /** What they move to, "60 per 60 s" → how many keys. */
  byRate: Record<string, number>
}

export async function raiseDefaultServerKeyRates(opts: { apply: boolean; now?: Date }): Promise<RaisedKeyRates> {
  const now = opts.now ?? new Date()
  const keys = await prisma.apiKey.findMany({
    where: {
      rateLimit: DEFAULT_KEY_RATE.limit,
      rateLimitWindow: DEFAULT_KEY_RATE.windowSeconds,
      scope: { not: 'mcp' },
      AND: [
        { OR: [{ serviceRole: true }, { keyType: { not: 'public' } }] },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ],
    },
    select: { id: true, projectId: true, userId: true },
    orderBy: { createdAt: 'asc' },
  })

  // One rate per project (its account's plan), or per owner for an account-level key.
  const groups = new Map<string, { projectId: string | null; userId: string | null; ids: string[] }>()
  for (const k of keys) {
    const group = k.projectId ? `project:${k.projectId}` : `user:${k.userId ?? ''}`
    const entry = groups.get(group) ?? { projectId: k.projectId, userId: k.userId, ids: [] }
    entry.ids.push(k.id)
    groups.set(group, entry)
  }

  const result: RaisedKeyRates = { found: keys.length, moved: 0, byRate: {} }
  for (const g of groups.values()) {
    const rate = await defaultServerKeyRate(g.projectId, g.userId)
    if (rate.rateLimit === DEFAULT_KEY_RATE.limit && rate.rateLimitWindow === DEFAULT_KEY_RATE.windowSeconds) continue
    const label = `${rate.rateLimit} per ${rate.rateLimitWindow} s`
    result.byRate[label] = (result.byRate[label] ?? 0) + g.ids.length
    if (!opts.apply) continue
    const title = `Raise ${g.ids.length === 1 ? 'a server key' : `${g.ids.length} server keys`} from 1,000 requests an hour to ${rate.rateLimit.toLocaleString('en-US')} a minute, the plan's rate`
    // Backenly's change, not a person's: the history says so.
    const moved = await withChangeAttribution({ source: 'system' }, () =>
      governedChange(g.projectId, title, () =>
        prisma.apiKey.updateMany({
          // Still on the old default when written: a rate changed meanwhile is left alone.
          where: { id: { in: g.ids }, rateLimit: DEFAULT_KEY_RATE.limit, rateLimitWindow: DEFAULT_KEY_RATE.windowSeconds },
          // A new window, as when an owner changes the window (app/api/api-keys/[id]).
          data: { ...rate, requestCount: 0, resetAt: new Date(now.getTime() + rate.rateLimitWindow * 1000) },
        }),
      ),
    )
    result.moved += moved.count
  }
  return result
}

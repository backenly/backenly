/**
 * LIMITS ONE ACCOUNT HAS IN PLACE OF ITS PLAN'S
 * =============================================
 * An agreement can grant one billing account a limit that differs from its
 * plan's published number: a larger database, for instance. Such a limit is a
 * row of account_limit_overrides (prisma/schema.prisma), set and removed in
 * Cloud's /admin with the reason, each change audited.
 *
 * This applies an account's rows to its entitlements where they are resolved
 * (Cloud's provider, @cloud/entitlements), once. Every reader of the limit then
 * uses the account's number without knowing an override exists: the quota
 * checks (lib/quota/kernel.ts), the 50/80/100% notices (lib/usage/alerts.ts),
 * what happens at the limit (lib/usage/restrictions.ts), overage
 * (lib/usage/overage.ts, includedQuantity), the usage page and month-end
 * billing, which charges only past the included quantity.
 *
 * A self-hosted install has no plan and no limits, so nothing here applies to
 * it (lib/entitlements/index.ts answers single-tenant before any provider).
 */

import { prisma } from '@/lib/db/prisma'
import type { UserEntitlements } from './types'

/** The limits an account can have in place of its plan's. More are added as agreements need them. */
export const LIMIT_OVERRIDE_NAMES = ['database_bytes'] as const
export type LimitOverrideName = (typeof LIMIT_OVERRIDE_NAMES)[number]

export function isLimitOverrideName(name: string): name is LimitOverrideName {
  return (LIMIT_OVERRIDE_NAMES as readonly string[]).includes(name)
}

/** One row, as far as applying it goes. `value` is in the limit's own unit (bytes for database_bytes). */
export interface LimitOverride {
  limit: string
  value: bigint | number
}

const MB = 1024 * 1024

/** A usable value: a whole, positive number of the limit's unit, or null. */
function usable(value: bigint | number): number | null {
  const n = typeof value === 'bigint' ? Number(value) : value
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/**
 * The entitlements with an account's overrides in place of the plan's numbers.
 * Pure: the entitlements given are not changed.
 *
 * An override only ever raises a limit. A plan without one (null, unlimited)
 * keeps none, and a number at or below the plan's changes nothing, so a typo
 * cannot hold an account to less than its plan, and an account that later moves
 * to a larger plan gets the larger number. A name this build does not know, or
 * a value that is not a positive whole number, is ignored rather than guessed
 * at, so a bad or newer row can never take a limit away or make one unlimited.
 *
 *   database_bytes   maxPostgresStorageMb, in whole MB, rounded up
 */
export function applyLimitOverrides(ent: UserEntitlements, overrides: readonly LimitOverride[]): UserEntitlements {
  let out = ent
  for (const o of overrides) {
    if (!isLimitOverrideName(o.limit)) continue
    const value = usable(o.value)
    if (value === null) continue
    switch (o.limit) {
      case 'database_bytes': {
        const plan = out.maxPostgresStorageMb
        const mb = Math.ceil(value / MB)
        if (plan !== null && mb > plan) out = { ...out, maxPostgresStorageMb: mb }
        break
      }
    }
  }
  return out
}

/** Prisma's code for a table the database does not have (P2021). */
function isMissingTable(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'P2021'
}

let missingTableSaid = false

/**
 * An account's overrides, read from the platform database. A database that
 * does not have the table yet (the release's migration not applied) has none,
 * said once per process, so the plan's numbers apply exactly as before rather
 * than every entitlement read failing. Any other failure is thrown: a limit
 * read wrongly as absent could hold an account to less than its agreement.
 */
export async function limitOverridesOf(billingAccountId: string): Promise<LimitOverride[]> {
  try {
    return await prisma.accountLimitOverride.findMany({
      where: { billingAccountId },
      select: { limit: true, value: true },
    })
  } catch (err) {
    if (!isMissingTable(err)) throw err
    if (!missingTableSaid) {
      missingTableSaid = true
      console.warn('[entitlements] account_limit_overrides is not in this database yet; every account has its plan’s limits')
    }
    return []
  }
}

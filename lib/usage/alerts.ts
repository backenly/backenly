/**
 * Usage alerts: each threshold an account crosses, recorded and sent once.
 *
 * Levels, per axis with an included quota: 50%, 80% and 100% of it. When the
 * spend limit allows overage, the same three levels of the spend limit (axis
 * "spend") and "cap" when an axis reaches the most the limit allows.
 *
 * Exactly once: a crossed level is inserted into usage_alerts with ON CONFLICT
 * DO NOTHING, and only a row this call inserted sends anything. Many processes
 * evaluating the same account, a restart, or a re-run of the sweep cannot send
 * a second copy. When several levels are crossed at once (a big upload goes
 * from 40% to 120%), they are all recorded and one message names the highest.
 *
 * The sweep also keeps usage_limit_states: since when an account has been at
 * or over its cap on the axes whose limit behaviour starts with a grace period.
 *
 * Alerts replace the in-process 80% warning the quota kernel used to send,
 * which was typed `credits_low`: its email said "AI credits running low" whatever
 * the limit was, showed the limit as "-", and one warning of any kind that
 * month suppressed the real AI-credit warning.
 */
import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createPlatformNotification } from '@/lib/notifications/platform'
import { accountOwner } from '@/lib/entitlements'
import { formatPeriod } from '@/lib/email/layout'
import { OVERAGE_AXES, formatUnitPrice, overagePrice, type OverageAxis } from '@/lib/pricing/catalog'
import { accountLimits, type AccountLimits } from './overage'
import { DB_WAY_BACK, GRACE_DAYS } from './restrictions'
import type { DbSizeBasis } from './db-storage'

export const INCLUDED_LEVELS = [50, 80, 100] as const
export const SPEND_LEVELS = [50, 80, 100] as const

/** Axes whose limit behaviour starts with a grace period rather than a refusal. */
export const GRACE_AXES: readonly OverageAxis[] = ['db_bytes', 'egress_bytes']

const RESOURCE: Record<OverageAxis | 'spend', string> = {
  mau: 'monthly active users',
  db_bytes: 'database storage',
  file_bytes: 'file storage',
  fn_runs: 'function runs',
  egress_bytes: 'egress',
  spend: 'spend limit',
}

function formatQuantity(axis: OverageAxis | 'spend', n: number): string {
  if (axis === 'spend') return `$${(n / 100).toFixed(2)}`
  if (axis === 'db_bytes' || axis === 'file_bytes' || axis === 'egress_bytes') {
    const gib = n / (1024 * 1024 * 1024)
    return gib >= 10 ? `${gib.toFixed(0)} GB` : `${gib.toFixed(2)} GB`
  }
  return Math.round(n).toLocaleString('en-US')
}

/** What happens at 100% of an axis when nothing past the quota is allowed. */
function atQuotaBehaviour(axis: OverageAxis, dbBasis: DbSizeBasis = 'on_disk'): string {
  switch (axis) {
    case 'mau':
      return 'New end users cannot sign up until the 1st; existing users keep working.'
    case 'db_bytes':
      return `Schema changes and bulk writes that grow the database are paused. If usage is still over in ${GRACE_DAYS} days, the data API becomes read-only. ${DB_WAY_BACK[dbBasis]}`
    case 'file_bytes':
      return 'New uploads are refused; existing files stay available.'
    case 'fn_runs':
      return 'Function invocations are refused until the 1st.'
    case 'egress_bytes':
      return `Nothing is cut off yet. If usage is still over in ${GRACE_DAYS} days, files stop being served to end users until the month resets or the limit is raised. API responses are never cut.`
  }
}

/** What reaching an axis's quota would do, as the next sentence of a warning. */
function atQuotaSentence(axis: OverageAxis, limits: AccountLimits, dbBasis: DbSizeBasis = 'on_disk'): string {
  if (limits.overageActive && limits.axes[axis].billable) {
    const price = formatUnitPrice(overagePrice(axis, limits.terms))
    return `Past what your plan includes, usage is billed at ${price}, within your $${(limits.spendLimitCents / 100).toFixed(0)} spend limit.`
  }
  if (axis === 'egress_bytes') {
    return `Reaching it cuts nothing off at first. If usage stays over for ${GRACE_DAYS} days, files stop being served to end users until the month resets or the limit is raised. API responses are never cut.`
  }
  const behaviour = atQuotaBehaviour(axis, dbBasis)
  return `When you reach it, ${behaviour.charAt(0).toLowerCase()}${behaviour.slice(1)}`
}

async function recordLevels(
  billingAccountId: string,
  period: string,
  axis: string,
  levels: string[],
  observed: number,
  limit: number,
): Promise<string[]> {
  const inserted: string[] = []
  for (const level of levels) {
    const rows = await prisma.$queryRaw<Array<{ level: string }>>`
      INSERT INTO "usage_alerts" ("id", "billingAccountId", "period", "axis", "level", "observed", "limit", "createdAt")
      VALUES (${randomUUID()}, ${billingAccountId}, ${period}, ${axis}, ${level},
              ${BigInt(Math.round(observed))}, ${BigInt(Math.round(limit))}, (now() AT TIME ZONE 'UTC'))
      ON CONFLICT ("billingAccountId", "period", "axis", "level") DO NOTHING
      RETURNING "level"`
    if (rows.length) inserted.push(rows[0].level)
  }
  return inserted
}

async function notify(
  billingAccountId: string,
  limits: AccountLimits,
  axis: OverageAxis | 'spend',
  level: string,
  used: number,
  limit: number,
): Promise<void> {
  const resource = RESOURCE[axis]
  const usedLabel = formatQuantity(axis, used)
  const limitLabel = formatQuantity(axis, limit)
  // Whether deleting rows can bring database storage back under.
  const dbBasis: DbSizeBasis =
    axis === 'db_bytes'
      ? await import('./storage-on-read').then((m) => m.accountDbSizeBasis(billingAccountId)).catch(() => 'on_disk' as const)
      : 'on_disk'
  let title: string
  let body: string

  if (axis === 'spend') {
    title = `You've reached ${level}% of your ${resource}`
    body =
      level === '100'
        ? `Estimated usage beyond your plan this month is ${usedLabel}, your full ${limitLabel} spend limit. Every quota is a hard cap again until the 1st, unless you raise the limit.`
        : `Estimated usage beyond your plan this month is ${usedLabel} of your ${limitLabel} spend limit.`
  } else if (level === 'cap') {
    title = `Your ${resource} reached what your spend limit allows`
    body = `You've used ${usedLabel} of ${resource} this month, the most your spend limit allows. ${atQuotaBehaviour(axis, dbBasis)} Raise the spend limit to continue.`
  } else if (level === '100') {
    const price = formatUnitPrice(overagePrice(axis, limits.terms))
    title = `You've used all of your included ${resource}`
    body = limits.overageActive && limits.axes[axis].billable
      ? `You've used ${usedLabel} of the ${limitLabel} included this month. Usage past it is billed at ${price}, within your $${(limits.spendLimitCents / 100).toFixed(0)} spend limit.`
      : `You've used ${usedLabel} of the ${limitLabel} included this month. ${atQuotaBehaviour(axis, dbBasis)}`
  } else {
    title = `You've used ${level}% of your included ${resource}`
    body = `You've used ${usedLabel} of the ${limitLabel} included in ${formatPeriod(limits.period)}.`
  }

  await notifyAccount(billingAccountId, {
    type: 'usage_limit',
    title,
    body,
    metadata: {
      axis,
      level,
      used,
      limit,
      usedLabel,
      limitLabel,
      period: limits.period,
      // A warning's email says what reaching the quota would do.
      ...(axis !== 'spend' && (level === '50' || level === '80') ? { next: atQuotaSentence(axis, limits, dbBasis) } : {}),
    },
  })

  const pct = level === 'cap' ? 100 : Number(level)
  if (Number.isFinite(pct) && pct >= 80) {
    void Promise.all([
      import('./account'),
      import('@/lib/approvals/channels/alerts'),
    ])
      .then(async ([{ accountProjectsWhere }, { notifyQuotaWarning }]) => {
        const projects = await prisma.project.findMany({
          where: accountProjectsWhere(billingAccountId),
          select: { id: true },
        })
        await Promise.all(
          projects.map((p) =>
            notifyQuotaWarning({
              projectId: p.id,
              resource,
              percentUsed: pct,
              currentValue: usedLabel,
              limitValue: limitLabel,
            }).catch(() => {}),
          ),
        )
      })
      .catch(() => {})
  }
}

/**
 * Send an account's alert to the person its notices go to: the account itself
 * for a personal one, an organization's owner for an organization's. Sent to
 * the account id, an organization's alert went to no one: notifications are
 * addressed to people. The organization is named, so its owner knows whose
 * usage it is.
 */
async function notifyAccount(
  billingAccountId: string,
  notice: { type: 'usage_limit'; title: string; body: string; metadata: Record<string, unknown> },
): Promise<void> {
  const owner = await accountOwner(billingAccountId).catch(() => null)
  if (!owner) return
  const organization =
    owner === billingAccountId
      ? null
      : await prisma.organization
          .findUnique({ where: { id: billingAccountId }, select: { name: true } })
          .then((o) => o?.name ?? null)
          .catch(() => null)
  await createPlatformNotification({
    userId: owner,
    ...notice,
    metadata: { ...notice.metadata, billingAccountId, ...(organization ? { organization } : {}) },
  })
}

function highest(levels: string[]): string {
  if (levels.includes('cap')) return 'cap'
  return levels.map(Number).sort((a, b) => b - a)[0].toString()
}

export interface AlertEvaluation {
  recorded: number
  sent: number
}

/** Evaluate one account now: record crossed levels, send new ones, keep grace state. */
export async function evaluateAccountAlerts(billingAccountId: string, now: Date = new Date()): Promise<AlertEvaluation> {
  await remeasureOverDatabaseLimit(billingAccountId).catch((err: any) =>
    console.warn(`[usage-alerts] ${billingAccountId}: database size not re-measured: ${err?.message}`),
  )
  const limits = await accountLimits(billingAccountId, { fresh: true })
  const result: AlertEvaluation = { recorded: 0, sent: 0 }
  if (!limits) return result

  for (const axis of OVERAGE_AXES) {
    const a = limits.axes[axis]
    // No quota on this axis (Enterprise, or a plan without that limit): there
    // is nothing to be over, so a stretch recorded under an earlier plan ends
    // here. Left in place, it restricted the account GRACE_DAYS after it began,
    // on a plan with no limit to be over.
    if (a.included === null) {
      if (GRACE_AXES.includes(axis)) await setOverState(billingAccountId, axis, false, now)
      continue
    }
    if (a.included <= 0) continue

    const pct = (a.used / a.included) * 100
    const levels: string[] = INCLUDED_LEVELS.filter((l) => pct >= l).map(String)
    // "The most your spend limit allows" only means something on an axis the
    // limit can buy: an axis that cannot be charged stops at its quota, which
    // the 100% level already reports.
    if (limits.overageActive && a.billable && a.cap !== null && a.cap > a.included && a.used >= a.cap) levels.push('cap')
    if (levels.length) {
      const inserted = await recordLevels(billingAccountId, limits.period, axis, levels, a.used, a.included)
      result.recorded += inserted.length
      if (inserted.length) {
        const top = highest(inserted)
        await notify(billingAccountId, limits, axis, top, a.used, top === 'cap' ? a.cap! : a.included)
        result.sent++
      }
    }

    if (GRACE_AXES.includes(axis) && a.cap !== null) {
      await setOverState(billingAccountId, axis, a.used >= a.cap, now)
    }
  }

  if (limits.overageActive && limits.spendLimitCents > 0) {
    const pct = (limits.estimatedCents / limits.spendLimitCents) * 100
    const levels = SPEND_LEVELS.filter((l) => pct >= l).map(String)
    if (levels.length) {
      const inserted = await recordLevels(
        billingAccountId,
        limits.period,
        'spend',
        levels,
        limits.estimatedCents,
        limits.spendLimitCents,
      )
      result.recorded += inserted.length
      if (inserted.length) {
        await notify(billingAccountId, limits, 'spend', highest(inserted), limits.estimatedCents, limits.spendLimitCents)
        result.sent++
      }
    }
  }

  return result
}

/**
 * For an account over its database limit, before it is judged: mark the space
 * of its projects' deleted rows free and measure them again
 * (lib/usage/db-storage.ts), so rows the owner deleted stop counting within
 * minutes and the restriction lifts on this pass rather than whenever a
 * measurement next happens to run.
 */
async function remeasureOverDatabaseLimit(billingAccountId: string): Promise<void> {
  const state = await prisma.usageLimitState.findUnique({
    where: { billingAccountId_axis: { billingAccountId, axis: 'db_bytes' } },
    select: { overSince: true },
  })
  if (!state?.overSince) return
  const [{ accountProjectsWhere }, { reclaimReusableSpace, snapshotProjectDbStorage }, { measureAccountDbStorage }] =
    await Promise.all([import('./account'), import('./db-storage'), import('./storage-on-read')])
  const projects = await prisma.project.findMany({ where: accountProjectsWhere(billingAccountId), select: { id: true } })
  for (const p of projects) {
    const vacuumed = await reclaimReusableSpace(p.id).catch(() => [])
    if (vacuumed.length > 0) await snapshotProjectDbStorage(p.id, billingAccountId)
  }
  // Any other reading older than five minutes is taken again too: autovacuum
  // marks a large delete free by itself, and the hourly sweep may not have
  // measured it since.
  await measureAccountDbStorage(billingAccountId)
}

async function setOverState(billingAccountId: string, axis: OverageAxis, over: boolean, now: Date): Promise<void> {
  if (over) {
    // Keep the earliest overSince of a continuous stretch. The columns are
    // timestamp without time zone holding UTC (Prisma's convention), so every
    // value is converted to UTC explicitly rather than by the session zone.
    await prisma.$executeRaw`
      INSERT INTO "usage_limit_states" ("billingAccountId", "axis", "overSince", "updatedAt")
      VALUES (${billingAccountId}, ${axis}, (${now}::timestamptz AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
      ON CONFLICT ("billingAccountId", "axis") DO UPDATE
        SET "overSince" = COALESCE("usage_limit_states"."overSince", EXCLUDED."overSince"),
            "updatedAt" = (now() AT TIME ZONE 'UTC')`
  } else {
    await prisma.$executeRaw`
      UPDATE "usage_limit_states" SET "overSince" = NULL, "updatedAt" = (now() AT TIME ZONE 'UTC')
      WHERE "billingAccountId" = ${billingAccountId} AND "axis" = ${axis} AND "overSince" IS NOT NULL`
  }
}

/**
 * The sweep: every billing account that has a project. Runs every few minutes from
 * instrumentation.ts; one account's failure never stops the rest.
 */
export async function evaluateUsageAlerts(now: Date = new Date()): Promise<AlertEvaluation & { accounts: number; failed: number }> {
  // A self-hosted install has no quotas, so there is nothing to alert on.
  const { currentEdition } = await import('@/lib/edition')
  if (currentEdition() === 'single-tenant') return { accounts: 0, recorded: 0, sent: 0, failed: 0 }
  const accounts = await prisma.$queryRaw<Array<{ account: string }>>`
    SELECT DISTINCT COALESCE("organizationId", "userId") AS "account" FROM "projects"
    WHERE COALESCE("organizationId", "userId") IS NOT NULL`
  const total = { accounts: accounts.length, recorded: 0, sent: 0, failed: 0 }
  for (const { account } of accounts) {
    try {
      const r = await evaluateAccountAlerts(account, now)
      total.recorded += r.recorded
      total.sent += r.sent
    } catch (err: any) {
      total.failed++
      console.warn(`[usage-alerts] ${account}: ${err?.message}`)
    }
  }
  return total
}

const WARNING_RESOURCE = {
  realtime_connections: 'concurrent realtime connections',
} as const

/**
 * The 80% warning for a quota that is never billed (realtime connections),
 * recorded once per account and period and sent once. `period` is YYYY-MM.
 */
export async function recordQuotaWarning(
  billingAccountId: string,
  axis: keyof typeof WARNING_RESOURCE,
  used: number,
  max: number,
  period: string,
): Promise<boolean> {
  if (max <= 0 || used / max < 0.8) return false
  const inserted = await recordLevels(billingAccountId, period, axis, ['80'], used, max)
  if (!inserted.length) return false
  const resource = WARNING_RESOURCE[axis]
  const pct = Math.min(100, Math.round((used / max) * 100))
  await notifyAccount(billingAccountId, {
    type: 'usage_limit',
    title: `You're at ${pct}% of your ${resource}`,
    body: `You've used ${Math.round(used).toLocaleString('en-US')} of the ${max.toLocaleString('en-US')} ${resource} in ${formatPeriod(period)}, across all of your projects.`,
    metadata: {
      axis,
      level: '80',
      used,
      limit: max,
      usedLabel: Math.round(used).toLocaleString('en-US'),
      limitLabel: max.toLocaleString('en-US'),
      period,
    },
  })
  return true
}

/**
 * A BILLING ACCOUNT'S OWN LIMIT IN PLACE OF ITS PLAN'S
 * ====================================================
 * An agreement can give one account a larger database than its plan's 8 GB
 * (account_limit_overrides, lib/entitlements/overrides.ts). The override is
 * applied where entitlements are resolved, so every reader of the limit uses
 * it. Pinned against a real platform database, with the real usage reading,
 * notices and over-limit state (lib/usage/pool.ts, overage.ts, alerts.ts,
 * restrictions.ts). Only the commercial plan lookup is a stand-in: public CI
 * has no Plan rows, so it answers Pro's published 8 GB database for every
 * account, as Cloud does for a Pro account.
 *
 *  1. An account with a 24 GB override has 24 GB as its database limit; one
 *     without keeps 8 GB, and one account's row never reaches another.
 *  2. The included quantity everything compares against is 24 GB.
 *  3. Its notices come at 50, 80 and 100% of 24 GB (12, 19.2 and 24 GB), and
 *     it is over its limit (the grace period that ends in a restriction) only
 *     at 24 GB. An account without the override is over at 12 GB.
 *  4. Removing the override gives the plan's number back.
 */

import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { getAccountEntitlements } from '@/lib/entitlements'
import { accountLimits, invalidateAccountLimits } from '@/lib/usage/overage'
import { evaluateAccountAlerts } from '@/lib/usage/alerts'
import { accountRestriction, invalidateRestrictions } from '@/lib/usage/restrictions'

jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  // Pro's published database, and nothing else metered.
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'BUILDER', maxPostgresStorageMb: 8 * 1024 }) }
})

const GIB = 1024 * 1024 * 1024
const MIB_PER_GIB = 1024
const ORIGINAL_EDITION = process.env.BACKENLY_EDITION
const period = new Date().toISOString().slice(0, 7)

let granted = ''
let standard = ''
const projectOf = new Map<string, string>()

async function newAccount(label: string): Promise<string> {
  const user = await prisma.user.create({
    data: { email: `limits-${label}-${randomUUID()}@example.test`, name: `limit overrides ${label}` },
    select: { id: true },
  })
  // A user with no organization is their own billing account.
  const project = await prisma.project.create({ data: { name: `limits-${label}-${randomUUID()}`, userId: user.id }, select: { id: true } })
  projectOf.set(user.id, project.id)
  return user.id
}

/** The account's database usage this month, as the hourly size snapshot records it. */
async function useDatabase(account: string, gib: number): Promise<void> {
  const projectId = projectOf.get(account)!
  await prisma.projectUsage.upsert({
    where: { projectId_month: { projectId, month: period } },
    create: { projectId, month: period, dbStorageUsedMb: gib * MIB_PER_GIB },
    update: { dbStorageUsedMb: gib * MIB_PER_GIB },
  })
  invalidateAccountLimits(account)
}

async function databaseLevels(account: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ level: string }>>`
    SELECT "level" FROM "usage_alerts" WHERE "billingAccountId" = ${account} AND "period" = ${period} AND "axis" = 'db_bytes' ORDER BY "level"::int`
  return rows.map((r) => r.level)
}

async function overSince(account: string): Promise<Date | null> {
  const row = await prisma.usageLimitState.findUnique({
    where: { billingAccountId_axis: { billingAccountId: account, axis: 'db_bytes' } },
    select: { overSince: true },
  })
  return row?.overSince ?? null
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  // Entitlements come from the plan only off a single-tenant deployment.
  process.env.BACKENLY_EDITION = 'cloud'
  granted = await newAccount('granted')
  standard = await newAccount('standard')
  await prisma.accountLimitOverride.create({
    data: {
      billingAccountId: granted,
      limit: 'database_bytes',
      value: BigInt(24) * BigInt(GIB),
      reason: 'Signed agreement, schedule 1: 24 GB database',
      setByUserId: granted,
    },
  })
}, 60_000)

afterAll(async () => {
  if (ORIGINAL_EDITION === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = ORIGINAL_EDITION
  const accounts = [granted, standard].filter(Boolean)
  await prisma.accountLimitOverride.deleteMany({ where: { billingAccountId: { in: accounts } } }).catch(() => {})
  await prisma.usageAlert.deleteMany({ where: { billingAccountId: { in: accounts } } }).catch(() => {})
  await prisma.usageLimitState.deleteMany({ where: { billingAccountId: { in: accounts } } }).catch(() => {})
  await prisma.platformNotification.deleteMany({ where: { userId: { in: accounts } } }).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: { in: accounts } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: { in: accounts } } }).catch(() => {})
}, 60_000)

describe('the database limit', () => {
  it('is 24 GB for the account the agreement covers and 8 GB for another', async () => {
    expect((await getAccountEntitlements(granted))?.maxPostgresStorageMb).toBe(24 * 1024)
    expect((await getAccountEntitlements(standard))?.maxPostgresStorageMb).toBe(8 * 1024)
  })

  it('is the included quantity usage is compared against', async () => {
    expect((await accountLimits(granted, { fresh: true }))?.axes.db_bytes.included).toBe(24 * GIB)
    expect((await accountLimits(standard, { fresh: true }))?.axes.db_bytes.included).toBe(8 * GIB)
  })
})

describe('notices and the over-limit state', () => {
  it('come at 50, 80 and 100% of 24 GB, and the account is over only at 24 GB', async () => {
    await useDatabase(granted, 12)
    await evaluateAccountAlerts(granted)
    expect(await databaseLevels(granted)).toEqual(['50'])
    expect(await overSince(granted)).toBeNull()

    await useDatabase(granted, 19.2)
    await evaluateAccountAlerts(granted)
    expect(await databaseLevels(granted)).toEqual(['50', '80'])
    expect(await overSince(granted)).toBeNull()

    await useDatabase(granted, 23.9)
    await evaluateAccountAlerts(granted)
    expect(await overSince(granted)).toBeNull()

    await useDatabase(granted, 24)
    const now = new Date()
    await evaluateAccountAlerts(granted, now)
    expect(await databaseLevels(granted)).toEqual(['50', '80', '100'])
    expect(await overSince(granted)).not.toBeNull()
    // Past the grace period the account is restricted, as any account at its limit is.
    invalidateRestrictions()
    expect((await accountRestriction(granted, 'db_bytes', new Date(now.getTime() + 8 * 86_400_000))).restricted).toBe(true)
  })

  it('stop an account without the override at its plan’s 8 GB', async () => {
    await useDatabase(standard, 12)
    await evaluateAccountAlerts(standard)
    expect(await databaseLevels(standard)).toEqual(['50', '80', '100'])
    expect(await overSince(standard)).not.toBeNull()
  })
})

describe('removing the override', () => {
  it('gives the plan’s number back', async () => {
    await prisma.accountLimitOverride.deleteMany({ where: { billingAccountId: granted } })
    expect((await getAccountEntitlements(granted))?.maxPostgresStorageMb).toBe(8 * 1024)
  })
})

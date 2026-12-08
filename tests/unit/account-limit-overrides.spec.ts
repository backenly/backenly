/**
 * Applying an account's limit overrides to its entitlements
 * (lib/entitlements/overrides.ts). Pure: the database half is
 * tests/integration/account-limit-overrides.spec.ts.
 */

import { selfHostedEntitlements } from '@/lib/entitlements/self-hosted'
import { applyLimitOverrides, isLimitOverrideName, LIMIT_OVERRIDE_NAMES } from '@/lib/entitlements/overrides'
import type { UserEntitlements } from '@/lib/entitlements/types'

const GIB = 1024 * 1024 * 1024
const pro: UserEntitlements = { ...selfHostedEntitlements(), planName: 'BUILDER', maxPostgresStorageMb: 8 * 1024, maxFileStorageMb: 100 * 1024 }

describe('applyLimitOverrides', () => {
  it('gives the account its database size in place of the plan’s, in whole MB', () => {
    const out = applyLimitOverrides(pro, [{ limit: 'database_bytes', value: BigInt(24) * BigInt(GIB) }])
    expect(out.maxPostgresStorageMb).toBe(24 * 1024)
    // Nothing else moves.
    expect({ ...out, maxPostgresStorageMb: pro.maxPostgresStorageMb }).toEqual(pro)
  })

  it('rounds a size that is not a whole MB up, never down', () => {
    expect(applyLimitOverrides(pro, [{ limit: 'database_bytes', value: 24 * GIB + 1 }]).maxPostgresStorageMb).toBe(24 * 1024 + 1)
  })

  it('only raises: a number at or below the plan’s keeps the plan’s, and an unlimited plan stays unlimited', () => {
    expect(applyLimitOverrides(pro, [{ limit: 'database_bytes', value: 4 * GIB }])).toBe(pro)
    expect(applyLimitOverrides(pro, [{ limit: 'database_bytes', value: 8 * GIB }])).toBe(pro)
    const unlimited = { ...pro, maxPostgresStorageMb: null }
    expect(applyLimitOverrides(unlimited, [{ limit: 'database_bytes', value: 24 * GIB }]).maxPostgresStorageMb).toBeNull()
  })

  it('ignores a name it does not know, and a value that is not a positive whole number', () => {
    for (const bad of [
      { limit: 'file_bytes', value: 500 * GIB },
      { limit: 'DATABASE_BYTES', value: 24 * GIB },
      { limit: 'database_bytes', value: 0 },
      { limit: 'database_bytes', value: -GIB },
      { limit: 'database_bytes', value: Number.NaN },
      { limit: 'database_bytes', value: 1.5 },
      { limit: 'database_bytes', value: BigInt(Number.MAX_SAFE_INTEGER) * BigInt(2) },
    ]) {
      expect(applyLimitOverrides(pro, [bad])).toEqual(pro)
    }
  })

  it('leaves the entitlements it was given as they were, and returns them as they are with no overrides', () => {
    const before = { ...pro }
    applyLimitOverrides(pro, [{ limit: 'database_bytes', value: 24 * GIB }])
    expect(pro).toEqual(before)
    expect(applyLimitOverrides(pro, [])).toBe(pro)
  })
})

describe('the limits an account can be given', () => {
  it('is the database size, for now', () => {
    expect(LIMIT_OVERRIDE_NAMES).toEqual(['database_bytes'])
    expect(isLimitOverrideName('database_bytes')).toBe(true)
    expect(isLimitOverrideName('maxPostgresStorageMb')).toBe(false)
  })
})

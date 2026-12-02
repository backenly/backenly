/**
 * The first-run introduction is for new accounts only (founder, 2026-12-02): an
 * account made before it shipped reads its first-run question (`start-choice`) as
 * answered, so the introduction never opens by itself for people who already used
 * Backenly. The rule is lib/tours/seen.ts predatesIntroduction; the read that applies
 * it against a real database is tests/integration/tours-seen.spec.ts.
 */

import { INTRODUCTION_SINCE, predatesIntroduction } from '@/lib/tours/seen'

describe('the introduction is for new accounts only', () => {
  it('treats an account made before the introduction shipped as one that already answered', () => {
    expect(predatesIntroduction(new Date('2026-11-20T09:00:00Z'))).toBe(true)
    expect(predatesIntroduction(new Date(INTRODUCTION_SINCE.getTime() - 1))).toBe(true)
  })

  it('shows it to an account made from the moment it shipped', () => {
    expect(predatesIntroduction(new Date(INTRODUCTION_SINCE.getTime()))).toBe(false)
    expect(predatesIntroduction(new Date('2027-01-05T12:00:00Z'))).toBe(false)
  })

  it('fails closed: an account whose age cannot be read never gets it by itself', () => {
    expect(predatesIntroduction(null)).toBe(true)
    expect(predatesIntroduction(undefined)).toBe(true)
    expect(predatesIntroduction(new Date('not a date'))).toBe(true)
  })

  it('takes the line it is given', () => {
    const since = new Date('2027-03-01T00:00:00Z')
    expect(predatesIntroduction(new Date('2027-02-28T23:59:59Z'), since)).toBe(true)
    expect(predatesIntroduction(new Date('2027-03-01T00:00:00Z'), since)).toBe(false)
  })
})

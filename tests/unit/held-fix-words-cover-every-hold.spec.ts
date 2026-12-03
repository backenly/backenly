/**
 * A HELD FIX SAYS WHAT HELD IT, FOR EVERY HOLD
 * ============================================
 * Production QA (2026-12-02): on a fresh project, Autopilot held an index for
 * a foreign key, and its card said "Backenly could not establish on its own
 * that this fix is safe to apply now, so it is yours to approve." The finding
 * kept the real reason: cart_items was changed by a merge a person approved
 * (change #4) a minute before, and for a day after a reviewed merge a change
 * Backenly would make to its tables waits for a person. The list of holds the
 * card shows as written did not have recently_merged, because it lived in
 * trust-report.ts, away from decision.ts where the hold was added.
 *
 * The lists now sit beside the decision (lib/authority/hold-words.ts), and
 * this reads decision.ts for every hold code it can record and fails on one
 * that neither list words.
 */

import fs from 'fs'
import path from 'path'
import { authorityHoldWords, OWNER_WORDED, PLAIN_WORDED } from '@/lib/authority/hold-words'
import { reviewedMergeNarrowing } from '@/lib/authority/decision'

const GENERAL = /could not establish on its own/

describe('a repair held after a reviewed merge', () => {
  it('shows the merge, who approved it and the wait, as the decision wrote it', () => {
    const held = reviewedMergeNarrowing('cart_items', [{ seq: 4, approvedBy: 'owner@shop.example', minutesBefore: 1 }])
    expect(held?.code).toBe('recently_merged')
    const words = authorityHoldWords([held!])
    expect(words).toBe(held!.reason)
    expect(words).toMatch(/^cart_items was changed by a merge owner@shop\.example approved \(change #4\) 1 minute ago\./)
    expect(words).toMatch(/For a day after a reviewed merge/)
    expect(words).not.toMatch(GENERAL)
  })

  it('says so when the record of merges could not be read', () => {
    const held = reviewedMergeNarrowing('cart_items', 'unknown')
    expect(held?.code).toBe('recent_merges_unknown')
    expect(authorityHoldWords([held!])).toBe(held!.reason)
  })

  it('is shown before a hold that names internals', () => {
    const merged = reviewedMergeNarrowing('cart_items', [{ seq: 4, approvedBy: null, minutesBefore: 1 }])!
    const words = authorityHoldWords([{ code: 'sensor_unverified', reason: 'Probe x ran quietly' }, merged])
    expect(words).toBe(merged.reason)
  })
})

/**
 * The hold codes decision.ts records, read from its source: literal codes,
 * and for a code built from a prefix (`sensor_${...}`) the prefix with a
 * stand-in, which is what the lists must answer for.
 */
function holdCodes(source: string): string[] {
  const flat = source.replace(/\s+/g, ' ')
  const codes = new Set<string>()
  for (const m of flat.matchAll(/narrow\( ?'[A-Z_]+', ?'([a-z_]+)'/g)) codes.add(m[1])
  for (const m of flat.matchAll(/narrow\( ?'[A-Z_]+', ?`([a-z_]+_)\$\{/g)) codes.add(`${m[1]}x`)
  for (const m of flat.matchAll(/frozen(?:Early)?\('([a-z_]+)'/g)) codes.add(m[1])
  for (const m of flat.matchAll(/code: '([a-z_]+)'/g)) codes.add(m[1])
  for (const m of flat.matchAll(/code: `([a-z_]+_)\$\{/g)) codes.add(`${m[1]}x`)
  return [...codes].sort()
}

describe('every hold decision.ts can record', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../lib/authority/decision.ts'), 'utf8')
  const codes = holdCodes(source)

  it('is found by the scan, so a pass below means something', () => {
    expect(codes).toEqual(
      expect.arrayContaining([
        'recently_merged',
        'recent_merges_unknown',
        'storage_headroom',
        'deployment_x',
        'sensor_x',
        'tier_above_ceiling_x',
        'intent_x',
        'recovery_not_implemented',
        'verification_unavailable',
      ]),
    )
  })

  it.each(holdCodes(fs.readFileSync(path.join(__dirname, '../../lib/authority/decision.ts'), 'utf8')))(
    '%s is shown as written or said plainly, and not both',
    (code) => {
      expect([OWNER_WORDED.test(code), PLAIN_WORDED.test(code)]).toContainEqual(true)
      expect(OWNER_WORDED.test(code) && PLAIN_WORDED.test(code)).toBe(false)
    },
  )
})

/**
 * A change that failed is summarised in History as what it tried, so a change
 * Backenly restored no longer reads as done ("Changed the access policies on
 * orders", production audit 2026-12-04).
 */

import { asAttempt } from '@/lib/changes/describe'

describe('asAttempt', () => {
  it.each([
    ['Changed the access policies on orders', 'Tried to change the access policies on orders'],
    ['Created table refunds', 'Tried to create table refunds'],
    ['Added column status to orders', 'Tried to add column status to orders'],
    ['Dropped table drafts', 'Tried to drop table drafts'],
    ['Created table a. Turned off function nightly', 'Tried to create table a, and turn off function nightly'],
  ])('%s', (summary, attempt) => {
    expect(asAttempt(summary)).toBe(attempt)
  })

  it('leaves "Changed nothing" as it is: nothing is what was kept', () => {
    expect(asAttempt('Changed nothing')).toBe('Changed nothing')
  })

  it('says Failed for a summary whose verb it does not know', () => {
    expect(asAttempt('Published version 3')).toBe('Failed: Published version 3')
  })
})

/**
 * WHAT A PARKED MIGRATION SAYS IS WAITING
 * =======================================
 * An agent's migration with a step a person reviews first (a retype, a dropped
 * column, constraint or unique index) waits whole, and runs exactly as sent
 * once a person approves it. In the Hack Hour rehearsal on production
 * (2026-12-10) four statements, two of them retypes, were answered:
 *
 *   "A person reviews "ALTER TABLE hh_orders ALTER COLUMN total TYPE …" and
 *    1 more statement before they run on production."
 *
 * as if two statements were waiting. Pinned here: the sentence counts every
 * statement and names the ones that need review.
 */

import { reviewSentence } from '@/lib/mcp/apply-migration'

const RETYPE_TOTAL = 'ALTER TABLE orders ALTER COLUMN total TYPE numeric(12,2) USING round(total::numeric, 2)'
const RETYPE_PRICE = 'ALTER TABLE order_items ALTER COLUMN unit_price TYPE numeric(12,2) USING round(unit_price::numeric, 2)'
const CHECK_STATUS = "ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('pending', 'paid'))"
const UNIQUE_EMAIL = 'CREATE UNIQUE INDEX customers_email_key ON customers (email)'

describe('reviewSentence', () => {
  it('counts all four statements of the rehearsal\'s migration and names both retypes', () => {
    expect(reviewSentence([RETYPE_TOTAL, RETYPE_PRICE, CHECK_STATUS, UNIQUE_EMAIL], [RETYPE_TOTAL, RETYPE_PRICE])).toBe(
      `A person reviews this migration before any of its 4 statements run on production, because 2 of them need review: "${RETYPE_TOTAL}" and "${RETYPE_PRICE}".`,
    )
  })

  it('says a migration of one statement as it always did', () => {
    expect(reviewSentence([RETYPE_TOTAL], [RETYPE_TOTAL])).toBe(`A person reviews "${RETYPE_TOTAL}" before it runs on production.`)
  })

  it('names the one statement that holds a longer migration', () => {
    expect(reviewSentence([RETYPE_TOTAL, CHECK_STATUS], [RETYPE_TOTAL])).toBe(
      `A person reviews this migration before any of its 2 statements run on production, because "${RETYPE_TOTAL}" needs review.`,
    )
  })

  it('says "both" and "all" when every statement needs review', () => {
    expect(reviewSentence([RETYPE_TOTAL, RETYPE_PRICE], [RETYPE_TOTAL, RETYPE_PRICE])).toBe(
      `A person reviews this migration before any of its 2 statements run on production, because both need review: "${RETYPE_TOTAL}" and "${RETYPE_PRICE}".`,
    )
    const drops = ['a', 'b', 'c'].map((c) => `ALTER TABLE t DROP COLUMN ${c}`)
    expect(reviewSentence(drops, drops)).toBe(
      `A person reviews this migration before any of its 3 statements run on production, because all 3 need review: "${drops[0]}", "${drops[1]}" and "${drops[2]}".`,
    )
  })

  it('names three statements at most and counts the rest', () => {
    const drops = ['a', 'b', 'c', 'd', 'e'].map((c) => `ALTER TABLE t DROP COLUMN ${c}`)
    expect(reviewSentence([...drops, UNIQUE_EMAIL], drops)).toBe(
      `A person reviews this migration before any of its 6 statements run on production, because 5 of them need review: "${drops[0]}", "${drops[1]}", "${drops[2]}" and 2 more.`,
    )
  })
})

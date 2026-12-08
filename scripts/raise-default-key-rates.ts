/**
 * raise-default-key-rates.ts — move server keys still on the old default rate
 * (1,000 requests an hour) to their plan's per-minute rate, once, at release.
 *
 * New server keys get their plan's rate (lib/quota/kernel.ts
 * defaultServerKeyRate). This brings the existing ones in line; which keys it
 * moves, and the one case it cannot tell apart, are in
 * lib/quota/raise-default-key-rates.ts. A rate anyone set to anything else is
 * left alone. Each project's keys change in one governed change attributed to
 * Backenly, so the project's history shows it and restoring it undoes it.
 *
 *   npx tsx scripts/raise-default-key-rates.ts            # report only
 *   npx tsx scripts/raise-default-key-rates.ts --apply    # move them
 */
import { prisma } from '@/lib/db'
import { raiseDefaultServerKeyRates } from '@/lib/quota/raise-default-key-rates'

const APPLY = process.argv.includes('--apply')

async function main(): Promise<void> {
  const r = await raiseDefaultServerKeyRates({ apply: APPLY })
  for (const [rate, count] of Object.entries(r.byRate)) console.log(`${count} key(s) → ${rate}`)
  console.log(
    `Found ${r.found} server key(s) on 1,000 requests per 3,600 s; ` +
      (APPLY ? `moved ${r.moved}.` : `${Object.values(r.byRate).reduce((a, b) => a + b, 0)} would move. Run with --apply to move them.`),
  )
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())

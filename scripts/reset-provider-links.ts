/**
 * reset-provider-links.ts — have the people who sign in to a project's app with
 * Google, GitHub or Discord prove their address once more. A link made before
 * the providers' verified flag was read (#1123) may belong to somebody who
 * never did (lib/services/end-user-provider-links.ts).
 *
 * A dry run unless --apply is given. The dry run changes nothing: it lists, per
 * project, how many accounts each provider is linked to. --apply ends those
 * links and signs out those accounts, and everybody a provider signed in. It
 * never merges or deletes an account, or changes a password.
 *
 *   npx tsx scripts/reset-provider-links.ts                     # dry run, every project
 *   npx tsx scripts/reset-provider-links.ts --project <uuid>    # dry run, one project
 *   npx tsx scripts/reset-provider-links.ts --apply             # end the links and sign out
 *
 * Run it once, after the version that reads the flag is live: the one before
 * would make such links again. And again after restoring a snapshot or a backup
 * from before it, which brings the old links back. Deleted projects that can
 * still be restored are included.
 *
 * Run it from a checkout of that version (the images carry no scripts/) with
 * the runtime's environment: every project's users table is in its own region.
 */
import { parseArgs } from 'node:util'
import { prisma } from '@/lib/db'
import { sanitizeDiagnostic } from '@/lib/errors/diagnostic-sanitize'
import { endProviderSessions, providerLinks, resetProviderLinks } from '@/lib/services/end-user-provider-links'

/** Longer than a sign-in under way takes to start its session. */
const SIGN_INS_UNDER_WAY_MS = 5_000

async function main(): Promise<void> {
  // Anything unknown, or --project without an id, stops here: read past, it
  // would leave --apply to reset every project.
  const { values } = parseArgs({ options: { project: { type: 'string' }, apply: { type: 'boolean', default: false } } })
  const { project: only, apply } = values
  const projects = await prisma.project.findMany({
    where: only === undefined ? {} : { id: only },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  })
  if (only !== undefined && projects.length === 0) throw new Error(`There is no project "${only}".`)

  const total = { linked: 0, signedOut: 0, unlinked: 0, sessions: 0, failed: 0 }
  const failed = (what: string, reason: string) => {
    total.failed++
    console.log(`${what}  FAILED: ${reason}`)
  }
  console.log(apply ? 'Ending provider links and signing out.' : 'Dry run: nothing is changed. Pass --apply to end the links and sign out.')
  for (const { id } of projects) {
    try {
      const links = Object.entries(await providerLinks(id))
      if (links.length === 0) continue
      total.linked++
      console.log(`${id}  linked accounts: ${links.map(([provider, accounts]) => `${provider || 'no provider named'} ${accounts}`).join(', ')}`)
      if (!apply) continue
      const done = await resetProviderLinks(id)
      total.signedOut += done.signedOut
      total.unlinked += done.unlinked
      console.log(`${id}  ${done.signedOut} signed out, ${done.unlinked} unlinked`)
      for (const account of done.failed) failed(`${id}  account ${account.id} is still linked`, account.reason)
    } catch (error) {
      failed(id, sanitizeDiagnostic(error))
    }
  }
  if (apply) {
    await new Promise((resolve) => setTimeout(resolve, SIGN_INS_UNDER_WAY_MS))
    for (const { id } of projects) {
      try {
        total.sessions += await endProviderSessions(id)
      } catch (error) {
        failed(id, sanitizeDiagnostic(error))
      }
    }
  }
  console.log(
    `\n${projects.length} project(s), ${total.linked} with linked accounts: ${total.signedOut} account(s) signed out, ` +
      `${total.unlinked} unlinked, ${total.sessions} other provider session(s) ended, ${total.failed} failure(s).`,
  )
  if (total.failed > 0) process.exitCode = 1
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
    // Region pools opened for the reads would otherwise keep the process up.
    process.exit()
  })

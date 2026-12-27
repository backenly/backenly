/**
 * reset-provider-links.ts — have the people who sign in to a project's app with
 * Google, GitHub or Discord prove their address once more. A link made before
 * the providers' verified flag was read (#1123) may belong to somebody who
 * never did (lib/services/end-user-provider-links.ts).
 *
 * A dry run unless --apply is given. The dry run changes nothing: it lists, per
 * project, how many accounts each provider is linked to. --apply signs those
 * accounts out and removes the links. It never changes, merges or deletes an
 * account or a password.
 *
 *   npx tsx scripts/reset-provider-links.ts                     # dry run, every project
 *   npx tsx scripts/reset-provider-links.ts --project <uuid>    # dry run, one project
 *   npx tsx scripts/reset-provider-links.ts --apply             # sign out and unlink
 *
 * Run it once, after the version that reads the flag is live: the one before
 * would make such links again. Run it where the deployment's runtime runs, with
 * its environment: every project's users table is in its own region.
 */
import { prisma } from '@/lib/db'
import { providerLinks, resetProviderLinks } from '@/lib/services/end-user-provider-links'

function arg(name: string): string | null {
  const at = process.argv.indexOf(name)
  return at > -1 ? process.argv[at + 1] ?? null : null
}

const APPLY = process.argv.includes('--apply')
const ONLY = arg('--project')

async function main(): Promise<void> {
  const projects = await prisma.project.findMany({
    where: { deletedAt: null, ...(ONLY ? { id: ONLY } : {}) },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  })
  if (ONLY && projects.length === 0) throw new Error(`No live project ${ONLY}.`)

  const total = { linked: 0, signedOut: 0, unlinked: 0, failed: 0 }
  console.log(APPLY ? 'Signing out linked accounts and removing the links.' : 'Dry run: nothing is changed. Pass --apply to sign out and unlink.')
  for (const { id } of projects) {
    try {
      const links = Object.entries(await providerLinks(id))
      if (links.length === 0) continue
      total.linked++
      console.log(`${id}  linked accounts: ${links.map(([provider, accounts]) => `${provider || 'no provider named'} ${accounts}`).join(', ')}`)
      if (!APPLY) continue
      const { signedOut, unlinked } = await resetProviderLinks(id)
      total.signedOut += signedOut
      total.unlinked += unlinked
      console.log(`${id}  ${signedOut} signed out, ${unlinked} unlinked`)
    } catch (error: any) {
      total.failed++
      console.log(`${id}  could not be read or changed: ${error?.message ?? error}`)
    }
  }
  console.log(
    `\n${projects.length} project(s), ${total.linked} with linked accounts: ` +
      `${total.signedOut} account(s) signed out, ${total.unlinked} unlinked, ${total.failed} project(s) failed.`,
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

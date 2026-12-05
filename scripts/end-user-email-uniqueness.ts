/**
 * end-user-email-uniqueness.ts — one end-user account per email address,
 * whatever its capitals, on users tables made before addresses were stored
 * lowercased (lib/services/end-user-email-uniqueness.ts).
 *
 * A dry run unless --apply is given. The dry run changes nothing: it lists, per
 * project, whether its users table already holds each address once, can be
 * made to, or has accounts whose addresses differ only in capitals, and lists
 * those accounts. --apply adds the unique index on lower(email), as one
 * governed change per project, only where no two addresses differ only in
 * capitals. It never merges, deletes or changes an account: for a project that
 * has such accounts, its owner decides which to keep; run this again after.
 *
 *   npx tsx scripts/end-user-email-uniqueness.ts                     # dry run, every project
 *   npx tsx scripts/end-user-email-uniqueness.ts --project <uuid>    # dry run, one project
 *   npx tsx scripts/end-user-email-uniqueness.ts --apply             # add the index where it can go
 *
 * Run where the deployment's runtime runs, with its environment: every
 * project's users table is read in its own region. The output lists end users'
 * email addresses: keep it out of tickets, chats and anything public.
 */
import { prisma } from '@/lib/db'
import { addEmailUniqueness, emailUniquenessReport, type EmailUniquenessReport } from '@/lib/services/end-user-email-uniqueness'

function arg(name: string): string | null {
  const at = process.argv.indexOf(name)
  return at > -1 ? process.argv[at + 1] ?? null : null
}

const APPLY = process.argv.includes('--apply')
const ONLY = arg('--project')

const SAYS: Record<EmailUniquenessReport['state'], string> = {
  no_users_table: 'no users table',
  unique: 'holds each address once already',
  can_add: 'can hold each address once (no two differ only in capitals)',
  duplicates: 'has accounts whose addresses differ only in capitals: nothing changed',
}

async function main(): Promise<void> {
  const projects = await prisma.project.findMany({
    where: { deletedAt: null, ...(ONLY ? { id: ONLY } : {}) },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  })
  if (ONLY && projects.length === 0) throw new Error(`No live project ${ONLY}.`)

  const counts: Record<string, number> = { added: 0, unique: 0, can_add: 0, duplicates: 0, no_users_table: 0, failed: 0 }
  console.log(APPLY ? 'Adding the index where it can go.' : 'Dry run: nothing is changed. Pass --apply to add the index where it can go.')
  for (const { id } of projects) {
    try {
      const result = APPLY ? await addEmailUniqueness(id) : { ...(await emailUniquenessReport(id)), added: false }
      if (result.added) {
        counts.added++
        console.log(`${id}  added: each address is now held once`)
        continue
      }
      counts[result.state]++
      if (result.state === 'no_users_table') continue
      console.log(`${id}  ${SAYS[result.state]}`)
      for (const pair of result.duplicates) {
        console.log(`    ${pair.address}: ${pair.accounts.map((a) => `${a.email} (${a.id})`).join(', ')}`)
      }
    } catch (error: any) {
      counts.failed++
      console.log(`${id}  could not be read or changed: ${error?.message ?? error}`)
    }
  }
  console.log(
    `\n${projects.length} project(s): ${counts.added} added, ${counts.unique} already unique, ${counts.can_add} can be, ` +
      `${counts.duplicates} with accounts to look at, ${counts.no_users_table} with no users table, ${counts.failed} failed.`,
  )
  if (counts.failed > 0) process.exitCode = 1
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

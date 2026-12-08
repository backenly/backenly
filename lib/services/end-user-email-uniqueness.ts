/**
 * ONE ACCOUNT PER ADDRESS ON USERS TABLES MADE BEFORE ADDRESSES WERE LOWERCASED
 * =============================================================================
 *
 * New accounts store their address lowercased, every sign-in and email flow
 * finds an account whatever the capitals typed, and a users table made from now
 * on has a unique index on lower(email) (lib/services/end-user-auth-table.ts).
 * A table made before holds addresses as they were typed, and may hold two
 * accounts that differ only in capitals (`Ana@…` and `ana@…`): the production
 * audit of 2026-12-05 made one that way.
 *
 * This reports, per project, whether its users table can take the same index,
 * and adds it, as one governed change, only where no two addresses differ only
 * in capitals. Where some do, it lists them and changes nothing: which account
 * a person keeps is the project owner's decision, never this code's. Until
 * then sign-in takes the account stored with exactly the spelling typed, and
 * refuses a spelling that matches two accounts and neither exactly.
 *
 * Run by an operator: scripts/end-user-email-uniqueness.ts.
 */

import { workspaceRawClient } from '@/lib/data-plane/regional'
import { sqlStateOf } from '@/lib/db/existing-rows'
import { EMAIL_LOWER_INDEX } from '@/lib/services/end-user-auth-table'

/** Accounts whose addresses differ only in capitals. */
export interface CaseDuplicate {
  /** The address, lowercased. */
  address: string
  accounts: Array<{ id: string; email: string }>
}

export type EmailUniquenessState =
  /** No users table: nothing to do. */
  | 'no_users_table'
  /** A unique index on lower(email) is there already. */
  | 'unique'
  /** No two addresses differ only in capitals: the index can be added. */
  | 'can_add'
  /** Some do: listed in `duplicates`, and nothing is added. */
  | 'duplicates'

export interface EmailUniquenessReport {
  projectId: string
  state: EmailUniquenessState
  duplicates: CaseDuplicate[]
}

/** At most this many pairs are listed per project. */
export const DUPLICATES_LISTED = 200

/** Whether a unique index on lower(email), over the whole table, is defined. */
function isLowerEmailUnique(definition: string): boolean {
  return /^CREATE UNIQUE INDEX/i.test(definition) && /\(lower\(\(?"?email"?\)?(::text)?\)\)/i.test(definition) && !/\sWHERE\s/i.test(definition)
}

/** What a project's users table holds, read-only. */
export async function emailUniquenessReport(projectId: string): Promise<EmailUniquenessReport> {
  const schemaName = `workspace_${projectId}`
  const db = await workspaceRawClient(projectId)
  const table = await db.$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'users' AND table_type = 'BASE TABLE'`,
    schemaName,
  )
  if (table.length === 0) return { projectId, state: 'no_users_table', duplicates: [] }

  const indexes = await db.$queryRawUnsafe<Array<{ indexdef: string }>>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'users'`,
    schemaName,
  )
  if (indexes.some((i) => isLowerEmailUnique(i.indexdef))) return { projectId, state: 'unique', duplicates: [] }

  const rows = await db.$queryRawUnsafe<Array<{ address: string; accounts: Array<{ id: string; email: string }> }>>(
    `SELECT lower("email") AS address,
            json_agg(json_build_object('id', "id"::text, 'email', "email") ORDER BY "email"::text COLLATE "C", "id"::text) AS accounts
       FROM "${schemaName}"."users"
      WHERE "email" IS NOT NULL
      GROUP BY lower("email")
     HAVING count(*) > 1
      ORDER BY 1
      LIMIT ${DUPLICATES_LISTED}`,
  )
  return { projectId, state: rows.length > 0 ? 'duplicates' : 'can_add', duplicates: rows }
}

/**
 * Add the index where the report says it can be, as one governed change
 * (lib/changes/ledger.ts), so it is in the project's history and restorable.
 * Anything else is left as it is and reported.
 */
export async function addEmailUniqueness(projectId: string): Promise<EmailUniquenessReport & { added: boolean }> {
  const before = await emailUniquenessReport(projectId)
  if (before.state !== 'can_add') return { ...before, added: false }

  const schemaName = `workspace_${projectId}`
  const { governedChange } = await import('@/lib/changes/ledger')
  try {
    await governedChange(projectId, 'Hold each email address once in users, whatever its capitals', async () => {
      const db = await workspaceRawClient(projectId)
      await db.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "${EMAIL_LOWER_INDEX}" ON "${schemaName}"."users" (lower("email"))`)
    })
  } catch (error) {
    // Two addresses that differ only in capitals arrived since the report:
    // nothing was added, and the report says which.
    if (sqlStateOf(error) === '23505') return { ...(await emailUniquenessReport(projectId)), added: false }
    throw error
  }
  return { ...(await emailUniquenessReport(projectId)), added: true }
}

/**
 * PROVIDER LINKS MADE BEFORE THE PROVIDERS' VERIFIED FLAG WAS READ
 * ================================================================
 *
 * A provider sign-in links the person's provider identity to an account, and
 * that identity signs in to it from then on. Links used to be made by whatever
 * address the provider returned, verified or not (#1123), so one made then may
 * belong to somebody who never proved the account's address.
 *
 * This removes those links, and signs out every account linked to a provider.
 * Accounts and passwords stay as they are: each person's next provider sign-in
 * finds their account by an address the provider verified, and links it again.
 * Somebody whose provider confirms another address by now gets the account of
 * that address, a new one if there is none.
 *
 * Only links of the providers whose flag went unread are removed. Facebook
 * returns no address it has not confirmed, and a link an import brought for any
 * other provider was never made by address here.
 *
 * Run once by an operator, after the version that reads the flag is live:
 * scripts/reset-provider-links.ts.
 */

import { revokeUserSessions } from '@/lib/auth/end-user-sessions'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { introspectAuthUsersTable, userIdCast, type AuthUsersSchema } from '@/lib/services/end-user-auth-table'
import { executeWithUserContext } from '@/lib/services/workspace-rls'

const FLAG_WENT_UNREAD = ['google', 'github', 'discord']

/** The project's accounts that are linked to a provider. None without a users table, or before the first provider sign-in. */
async function linkedAccounts(projectId: string, schema: AuthUsersSchema): Promise<Array<{ id: string; provider: string }>> {
  if (!schema.columns.has('oauth_id') || !schema.columns.has('oauth_provider')) return []
  return executeWithUserContext(
    projectId,
    '',
    true,
    `SELECT id::text AS id, COALESCE(oauth_provider, '') AS provider FROM "${schema.schemaName}"."users" WHERE oauth_id IS NOT NULL`,
    [],
  )
}

/** How many accounts each provider is linked to, read-only. */
export async function providerLinks(projectId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}
  for (const { provider } of await linkedAccounts(projectId, await introspectAuthUsersTable(projectId))) {
    counts[provider] = (counts[provider] ?? 0) + 1
  }
  return counts
}

/** Sign out every linked account and remove the links that may not be its owner's. */
export async function resetProviderLinks(projectId: string): Promise<{ signedOut: number; unlinked: number }> {
  const schema = await introspectAuthUsersTable(projectId)
  const accounts = await linkedAccounts(projectId, schema)
  const db = await workspaceRawClient(projectId)
  let unlinked = 0
  for (const { id, provider } of accounts) {
    // Signed out first: an account a failed run stopped at still has its link,
    // so the next run finds it again.
    await revokeUserSessions(db, schema.schemaName, id, { reason: 'provider_link_reset' })
    if (!FLAG_WENT_UNREAD.includes(provider)) continue
    await executeWithUserContext(
      projectId,
      '',
      true,
      `UPDATE "${schema.schemaName}"."users" SET oauth_provider = NULL, oauth_id = NULL WHERE id = $1${userIdCast(schema)}`,
      [id],
    )
    unlinked++
  }
  return { signedOut: accounts.length, unlinked }
}

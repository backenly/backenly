/**
 * PROVIDER LINKS MADE BEFORE THE PROVIDERS' VERIFIED FLAG WAS READ
 * ================================================================
 *
 * A provider sign-in links the person's provider identity to an account, and
 * that identity signs in to it from then on. Links used to be made by whatever
 * address the provider returned, verified or not (#1123), so one made then may
 * belong to somebody who never proved the account's address.
 *
 * This ends those links, and signs out every account linked to a provider. The
 * identity stays behind a mark no provider sends: nobody signs in by it, the
 * account still names its provider, and a rule of the app's own that every
 * account has a password or an identity still holds. Accounts and passwords
 * stay as they are: each person's next provider sign-in finds their account by
 * an address the provider verified, and links it again. Somebody whose provider
 * no longer verifies that address gets the account of one it does, a new one if
 * there is none.
 *
 * Only links of the providers whose flag went unread are ended. Facebook
 * returns no address it has not confirmed, and a link an import brought for any
 * other provider was never made by address here.
 *
 * Run once by an operator, after the version that reads the flag is live:
 * scripts/reset-provider-links.ts.
 */

import { revokeSessionsStartedBy, revokeUserSessions } from '@/lib/auth/end-user-sessions'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { sanitizeDiagnostic } from '@/lib/errors/diagnostic-sanitize'
import { introspectAuthUsersTable, userIdCast, type AuthUsersSchema } from '@/lib/services/end-user-auth-table'
import { executeWithUserContext } from '@/lib/services/workspace-rls'

const FLAG_WENT_UNREAD = ['google', 'github', 'discord']
/** Before the identity of a link that was ended. The providers' ids are numbers. */
const ENDED = 'reset:'
const REASON = 'provider_link_reset'

/** The project's accounts that are linked to a provider. None without a users table, or before the first provider sign-in. */
async function linkedAccounts(projectId: string, schema: AuthUsersSchema): Promise<Array<{ id: string; provider: string }>> {
  if (!schema.columns.has('oauth_id') || !schema.columns.has('oauth_provider')) return []
  return executeWithUserContext(
    projectId,
    '',
    true,
    `SELECT id::text AS id, COALESCE(oauth_provider, '') AS provider
       FROM "${schema.schemaName}"."users"
      WHERE oauth_id IS NOT NULL AND oauth_id::text NOT LIKE '${ENDED}%'`,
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

export interface ProviderLinksReset {
  signedOut: number
  unlinked: number
  /** Accounts the table's own rules would not let change, and why: these are still linked. */
  failed: Array<{ id: string; reason: string }>
}

/** Sign out every linked account and end the links that may not be its owner's. */
export async function resetProviderLinks(projectId: string): Promise<ProviderLinksReset> {
  const schema = await introspectAuthUsersTable(projectId)
  const accounts = await linkedAccounts(projectId, schema)
  const db = await workspaceRawClient(projectId)
  const done: ProviderLinksReset = { signedOut: 0, unlinked: 0, failed: [] }
  for (const { id, provider } of accounts) {
    try {
      // Signed out first: an account a stopped run left linked is found again
      // by the next one.
      await revokeUserSessions(db, schema.schemaName, id, { reason: REASON })
      done.signedOut++
      if (!FLAG_WENT_UNREAD.includes(provider)) continue
      await executeWithUserContext(
        projectId,
        '',
        true,
        `UPDATE "${schema.schemaName}"."users" SET oauth_id = '${ENDED}' || oauth_id WHERE id = $1${userIdCast(schema)}`,
        [id],
      )
      done.unlinked++
    } catch (error) {
      done.failed.push({ id, reason: sanitizeDiagnostic(error) })
    }
  }
  return done
}

/**
 * End every session a provider sign-in started, whatever its account is linked
 * to now. An owner may have removed a link by hand and left its session, and a
 * sign-in under way while its link was ended starts one just after.
 */
export async function endProviderSessions(projectId: string): Promise<number> {
  const { schemaName } = await introspectAuthUsersTable(projectId)
  return revokeSessionsStartedBy(await workspaceRawClient(projectId), schemaName, 'oauth', REASON)
}

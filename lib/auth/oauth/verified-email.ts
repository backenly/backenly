/**
 * THE ONLY ADDRESS AN OAUTH SIGN-IN MAY TREAT AS PROVEN
 * =====================================================
 * A platform account created or linked through OAuth is marked
 * `emailVerified: true`, and linking happens BY ADDRESS: an OAuth sign-in
 * whose address matches an existing email account takes over that account.
 *
 * So the address has to be one the provider itself says it verified. Both
 * callbacks used to take whatever the provider handed them:
 *
 *   GitHub  the public profile email, else simply `emails[0]`
 *   Google  `userinfo.email`, with `verified_email` never consulted
 *
 * Google lets an account hold an unverified address, and GitHub's list is
 * mostly unverified addresses. Either one let somebody claim an address they
 * do not control, be recorded as having proven it, and land on whichever
 * Backenly account already owned it. That is the same proof email signup now
 * demands a mailed code for, so it cannot be weaker here.
 *
 * Returns the normalised address, or null. Null means refuse the sign-in:
 * there is no safe fallback to "the address they told us".
 */

function normalize(raw: unknown): string | null {
  const email = String(raw ?? '').trim().toLowerCase()
  return email.includes('@') ? email : null
}

/** Providers send booleans, and sometimes the strings "true"/"false". */
function isTrue(flag: unknown): boolean {
  return flag === true || flag === 'true'
}

/**
 * Google, from either userinfo shape.
 *
 * `/oauth2/v2/userinfo` calls it `verified_email`; the OIDC userinfo and the
 * id_token call it `email_verified`. Neither is optional here: an absent flag
 * is not a verified address.
 */
export function googleVerifiedEmail(profile: unknown): string | null {
  const p = (profile ?? {}) as Record<string, unknown>
  if (!isTrue(p.verified_email) && !isTrue(p.email_verified)) return null
  return normalize(p.email)
}

/**
 * GitHub, from `GET /user/emails`.
 *
 * Prefers the primary address, and otherwise takes the first verified one, so
 * an account whose primary is unverified can still sign in with an address it
 * has proven. `user:email` is always in the requested scope, so this list is
 * always available.
 */
export function githubVerifiedEmail(emails: unknown): string | null {
  return githubVerifiedEmails(emails)[0] ?? null
}

/**
 * Every address in that list GitHub verified, the one to use first.
 *
 * `shown`, the address on the person's GitHub profile, comes before the primary
 * when the list says it is verified: it is the one end users' accounts were
 * matched by. The profile alone proves nothing.
 */
export function githubVerifiedEmails(emails: unknown, shown?: unknown): string[] {
  if (!Array.isArray(emails)) return []
  const verified = emails.filter(e => {
    const entry = (e ?? {}) as Record<string, unknown>
    return isTrue(entry.verified) && normalize(entry.email) !== null
  }) as Array<Record<string, unknown>>
  const rank = (e: Record<string, unknown>) => (normalize(e.email) === normalize(shown) ? 0 : isTrue(e.primary) ? 1 : 2)
  return verified.sort((a, b) => rank(a) - rank(b)).map(e => normalize(e.email) as string)
}

/**
 * Discord, from `GET /users/@me`. An account can hold an address nobody has
 * confirmed; `verified` is Discord's word that this one was.
 */
export function discordVerifiedEmail(profile: unknown): string | null {
  const p = (profile ?? {}) as Record<string, unknown>
  return isTrue(p.verified) ? normalize(p.email) : null
}

/**
 * Facebook, from `GET /me`. The Graph API has no verified flag: it leaves the
 * field out when the account has no valid address, so an absent one is refused.
 */
export function facebookEmail(profile: unknown): string | null {
  return normalize(((profile ?? {}) as Record<string, unknown>).email)
}

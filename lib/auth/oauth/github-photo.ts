/**
 * GITHUB PROFILE PHOTO
 * ====================
 * Extracts and validates the profile photo URL from GitHub's `/user` API
 * response (`avatar_url`), or resolves the public avatar URL from a stored
 * numeric GitHub `providerId` for existing accounts.
 */

/** Only an https address on GitHub's avatar host is ever handed to an <img>. */
function isGitHubAvatarUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 2048) return false
  try {
    const url = new URL(raw)
    return (
      url.protocol === 'https:' &&
      (url.hostname === 'avatars.githubusercontent.com' ||
        url.hostname.endsWith('.githubusercontent.com'))
    )
  } catch {
    return false
  }
}

/**
 * Extracts a validated GitHub avatar URL from a `/user` payload, or null.
 */
export function githubProfilePhoto(githubUser: unknown): string | null {
  const raw = (githubUser as { avatar_url?: unknown } | null)?.avatar_url
  return isGitHubAvatarUrl(raw) ? raw : null
}

/**
 * Resolves the public GitHub avatar URL from a stored numeric `providerId`
 * for existing GitHub-linked accounts without a `user_avatars` row yet.
 */
export function githubAvatarUrlById(providerId: string | null | undefined): string | null {
  if (!providerId || !/^\d+$/.test(providerId)) return null
  return `https://avatars.githubusercontent.com/u/${providerId}`
}

/**
 * The end user's token in `Authorization: Bearer`, read the same way by both
 * runtimes.
 *
 * The header can carry the project's API key or an end user's session, and only
 * the session is a JWT that names a project: a key is not a JWT, and a platform
 * session names no project. So a Bearer value whose unverified payload has a
 * string `projectId` is taken as the end user, and nothing else is. Nothing here
 * verifies it; the caller resolves it through its revocation and blocked checks.
 *
 * Framework-free, so the Express runtime (server/routes/dynamic.ts) and the Next
 * v1 routes (lib/api/v1/middleware.ts, lib/middleware/apiKeyAuth.ts) apply one
 * rule rather than two that drift.
 */
export function endUserBearerToken(authorization: string | null | undefined): string | undefined {
  if (!authorization || !authorization.startsWith('Bearer ')) return undefined
  const token = authorization.substring(7).trim()
  try {
    const claims: any = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString())
    return typeof claims?.projectId === 'string' ? token : undefined
  } catch {
    return undefined
  }
}

/**
 * The session token a request to an end-user auth route carries, wherever the
 * client put it: an end user's token in `Authorization: Bearer` (a project key
 * there is not one), then `{ token }` in the body, then `X-User-Token`, the
 * header the SDK sends on every request after sign-in and the docs teach for
 * data requests. Null when none came.
 */
export function sentEndUserToken(sent: {
  authorization?: string | null
  bodyToken?: unknown
  userTokenHeader?: string | null
}): string | null {
  const bearer = endUserBearerToken(sent.authorization)
  if (bearer) return bearer
  if (typeof sent.bodyToken === 'string' && sent.bodyToken.trim()) return sent.bodyToken.trim()
  const header = sent.userTokenHeader?.trim()
  return header ? header : null
}

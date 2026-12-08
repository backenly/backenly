/**
 * An end-user token that was sent but is not a session of this project is
 * refused with 401, never read as a signed-out visitor.
 *
 * Production audit 2026-12-05, D8: /db and /api/v2 answered a garbage or
 * expired `X-User-Token` with 200 and no rows, as if nobody were signed in,
 * while /auth/me answered 401 for the same token. Tokens last 7 days, so a week
 * after sign-in an app showed empty data and got no signal to refresh. PostgREST
 * answers 401 here: PGRST301 for a token it cannot decode or verify, PGRST303
 * "JWT expired", both with `WWW-Authenticate: Bearer error="invalid_token",
 * error_description="…"` (v14.15, src/PostgREST/Error.hs). A request with no
 * token at all is still a signed-out visitor.
 *
 * Framework-free, so the Express runtime (server/routes/dynamic.ts,
 * server/routes/v2.ts) and the Next v1 routes (lib/api/v1/middleware.ts) refuse
 * the same tokens with the same words.
 */

export const USER_TOKEN_EXPIRED = 'USER_TOKEN_EXPIRED'
export const INVALID_USER_TOKEN = 'INVALID_USER_TOKEN'

export interface UserTokenRejection {
  code: typeof USER_TOKEN_EXPIRED | typeof INVALID_USER_TOKEN
  error: string
  hint: string
}

/**
 * The refusal for a token that did not verify. `cause` is what verification
 * threw (jsonwebtoken's TokenExpiredError for an expired one), or null for a
 * token that verified but is not a session of this project: another project's,
 * or a typed token such as a realtime ticket.
 */
export function userTokenRejection(cause: unknown): UserTokenRejection {
  const expired = (cause as { name?: unknown } | null)?.name === 'TokenExpiredError'
  return expired
    ? {
        code: USER_TOKEN_EXPIRED,
        error: "The end user's session token has expired.",
        hint: 'Refresh it with POST /auth/refresh-token (auth.refreshToken() in the SDK), or sign the user in again.',
      }
    : {
        code: INVALID_USER_TOKEN,
        error: 'The end-user token is not a valid session token for this project.',
        hint: 'Sign the user in again. To read as a signed-out visitor, send no end-user token.',
      }
}

/**
 * The end-user token a header carries, or undefined for none. An empty value
 * and the strings "null" and "undefined", which an app sends when it puts a
 * missing token into a header, count as no token.
 */
export function presentedUserToken(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === 'null' || trimmed === 'undefined') return undefined
  return value
}

/** The refusals that are about the end user's token, which carry a WWW-Authenticate challenge. */
export function isUserTokenRefusal(code: string | null | undefined): boolean {
  return code === USER_TOKEN_EXPIRED || code === INVALID_USER_TOKEN || code === 'SESSION_NOT_VALID'
}

/** RFC 6750's challenge for an invalid token, worded as PostgREST words it. */
export function invalidTokenChallenge(description: string): string {
  return `Bearer error="invalid_token", error_description="${description.replace(/["\\]/g, "'")}"`
}

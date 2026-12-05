/**
 * One end user's live sessions, for the Auth page's user drawer
 * (GET /api/auth/users/{userId}/sessions), and how the drawer says them.
 * Read-only: nothing here signs anyone out.
 */

import { authHeaders, readJson } from './api'

export interface EndUserSession {
  id: string
  /** When the person signed in to start this session. */
  signedInAt: string
  /** How: password, otp (an emailed code or link), oauth, recovery or custom. */
  method: string | null
  /** When the app last refreshed the session's token; null until it has. */
  refreshedAt: string | null
  /** When the session ends however often it is refreshed; null when it has no end. */
  endsAt: string | null
  userAgent: string | null
}

export async function fetchUserSessions(projectId: string, userId: string): Promise<EndUserSession[]> {
  const res = await fetch(`/api/auth/users/${encodeURIComponent(userId)}/sessions`, {
    headers: authHeaders(projectId),
    credentials: 'include',
    cache: 'no-store',
  })
  const body = await readJson<{ sessions?: EndUserSession[] }>(res, 'Could not read this user’s sessions.')
  return body.sessions ?? []
}

/** "Chrome on macOS" from a browser's user agent; a client's own name for a script; "Unknown device" without one. */
export function deviceOf(userAgent: string | null): string {
  if (!userAgent) return 'Unknown device'
  const ua = userAgent
  const browser =
    /Edg\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome'
    : /Version\/[\d.]+.*Safari\//.test(ua) ? 'Safari'
    : null
  const os =
    /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Linux/.test(ua) ? 'Linux'
    : null
  if (browser && os) return `${browser} on ${os}`
  if (browser || os) return (browser ?? os) as string
  // A script or an app's own client (curl/8.4.0, okhttp/4.12): its name.
  const name = /^([A-Za-z][\w.-]*)\//.exec(ua)?.[1]
  return name ?? (ua.length > 40 ? `${ua.slice(0, 40)}…` : ua)
}

/** How the person signed in, in words, or null when the session does not say. */
export function methodWords(method: string | null): string | null {
  switch (method) {
    case 'password':
      return 'a password'
    case 'otp':
      return 'an emailed code or link'
    case 'oauth':
      return 'a sign-in provider'
    case 'recovery':
      return 'a password reset'
    case 'custom':
      return 'the app’s own sign-in'
    default:
      return null
  }
}

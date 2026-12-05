/**
 * Where an emailed sign-in link may send the person it signs in, with their
 * session in the address's fragment.
 *
 * The App URL, or an address the app asked for (`redirectTo` on a magic-link
 * request) whose origin is the App URL's or one of the project's connected
 * frontends, matched exactly (scheme, host and port), the rule the OAuth start
 * applies to `redirect_to` (server/routes/oauth.ts resolveRedirectTarget). A
 * session is never handed to an origin the project never claimed, and only
 * over https, or http on localhost, where a developer's first integration runs.
 */

import { prisma } from '@/lib/db/prisma'

export type SignInRedirect = { url: string } | { refused: string }

export async function allowedSignInRedirect(
  projectId: string,
  redirectTo: string,
  appUrl: string | null,
): Promise<SignInRedirect> {
  let url: URL
  try {
    url = new URL(redirectTo)
  } catch {
    return { refused: 'is not an absolute URL.' }
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return { refused: 'must be an https:// address (http:// on localhost): a session is not sent over plain http.' }
  }
  const origin = url.origin.toLowerCase()
  let appOrigin: string | null = null
  try {
    appOrigin = appUrl ? new URL(appUrl).origin.toLowerCase() : null
  } catch {
    appOrigin = null
  }
  if (origin === appOrigin) return { url: url.href }
  const connected = await prisma.connectedApp.findMany({ where: { projectId, isActive: true }, select: { origin: true } })
  if (connected.some((c) => c.origin.trim().toLowerCase().replace(/\/$/, '') === origin)) return { url: url.href }
  return {
    refused:
      `is on ${url.origin}, which is neither the App URL nor a connected frontend of this project. ` +
      `Connect it first: connect { "action": "connect_frontend", "url": "${url.origin}" }.`,
  }
}

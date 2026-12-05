/**
 * THE PAGE A MAGIC LINK OPENS
 * ===========================
 *
 * Opening a magic link used to be the sign-in: GET /auth/magic used the link
 * up and redirected with the session. Mail scanners (Outlook Safe Links among
 * them) open the links in an email before the person does, so the person then
 * found "This link has already been used". Now opening the link shows a page
 * with a Sign in button and changes nothing, as the sign-in code's link page
 * (end-user-code-link-page.ts) and the reset page already do; pressing the
 * button posts the token, which uses it.
 *
 *   GET  /auth/magic?token=…[&redirect_to=…]   the page; uses nothing up
 *   POST /auth/magic                           signs in: 303 to the app, the
 *                                              session in the fragment
 *
 * Where it sends the person: the link's `redirect_to` when the project still
 * allows it (allowedSignInRedirect), otherwise the App URL. With neither, the
 * page says so and the link stays unused.
 */

import { prisma } from '@/lib/db/prisma'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { linkableAppUrl } from '@/lib/services/end-user-auth-email'
import { verifyMagicLink } from '@/lib/services/end-user-auth-flows'
import { allowedSignInRedirect } from '@/lib/services/end-user-redirect'

export interface MagicLinkPage {
  status: number
  html: string
  headers: Record<string, string>
  /** Where a successful sign-in goes next (303), instead of a page. */
  redirect?: string
}

/** Never cached, never framed, no script, no referrer; the form may post here and continue to `target`. */
function headersFor(target: string | null): Record<string, string> {
  let targetOrigin = ''
  try {
    targetOrigin = target ? new URL(target).origin : ''
  } catch {
    targetOrigin = ''
  }
  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${targetOrigin ? ` ${targetOrigin}` : ''}; frame-ancestors 'none'; base-uri 'none'`,
    'X-Robots-Tag': 'noindex',
  }
}

const STYLE = [
  'body{margin:0;background:#0e0f13;color:#f0f0f5;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh}',
  'main{width:100%;max-width:400px;padding:40px 24px;box-sizing:border-box}',
  '.app{color:#8b5cf6;font-weight:700;font-size:13px;letter-spacing:.08em;text-transform:uppercase;margin:0 0 16px}',
  'h1{font-size:22px;font-weight:800;margin:0 0 8px}',
  'p{color:#9ca3af;font-size:15px;line-height:1.5;margin:0 0 20px}',
  'strong{color:#e5e7eb;font-weight:600}',
  'button{width:100%;margin-top:4px;padding:12px;border:0;border-radius:12px;background:#8b5cf6;color:#fff;font-weight:700;font-size:15px;cursor:pointer}',
  'button:focus-visible{outline:2px solid #f0f0f5;outline-offset:2px}',
].join('')

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function page(appName: string | null, title: string, body: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">' +
    `<title>${esc(title)}</title><style>${STYLE}</style></head>` +
    `<body><main>${appName ? `<p class="app">${esc(appName)}</p>` : ''}<h1>${esc(title)}</h1>${body}</main></body></html>`
  )
}

/** The project the link names, as stored: everything after this works from its id, never the URL's. */
async function storedProject(projectIdRaw: unknown): Promise<{ id: string; appName: string; appUrl: string | null } | null> {
  if (typeof projectIdRaw !== 'string' || !projectIdRaw) return null
  const row = await prisma.project
    .findUnique({
      where: { id: projectIdRaw },
      select: { id: true, name: true, authConfig: { select: { appName: true, appUrl: true } } },
    })
    .catch(() => null)
  return row ? { id: row.id, appName: row.authConfig?.appName || row.name, appUrl: linkableAppUrl(row.authConfig?.appUrl) } : null
}

/** Where a sign-in sends the person: the link's allowed `redirect_to`, else the App URL, else nowhere. */
async function targetOf(project: { id: string; appUrl: string | null }, redirectToRaw: unknown): Promise<string | null> {
  if (typeof redirectToRaw === 'string' && redirectToRaw) {
    const allowed = await allowedSignInRedirect(project.id, redirectToRaw, project.appUrl)
    if ('url' in allowed) return allowed.url
  }
  return project.appUrl
}

/** The link's state, read without using it. */
async function linkState(projectId: string, token: string): Promise<'usable' | 'used' | 'expired' | 'invalid'> {
  const db = await workspaceRawClient(projectId)
  const rows = await db
    .$queryRawUnsafe<Array<{ used_at: Date | null; expires_at: Date }>>(
      `SELECT used_at, expires_at FROM "workspace_${projectId}"."_magic_links" WHERE token = $1 LIMIT 1`,
      token,
    )
    .catch(() => [] as Array<{ used_at: Date | null; expires_at: Date }>)
  const row = rows[0]
  if (!row) return 'invalid'
  if (row.used_at) return 'used'
  return new Date(row.expires_at) < new Date() ? 'expired' : 'usable'
}

const unknownProject = (): MagicLinkPage => ({
  status: 404,
  html: page(null, 'Link not valid', '<p>This sign-in link does not belong to any app here.</p>'),
  headers: headersFor(null),
})

const notValid = (appName: string, message: string, target: string | null, status = 400): MagicLinkPage => ({
  status,
  html: page(appName, 'Link not valid', `<p>${esc(message)}</p>`),
  headers: headersFor(target),
})

const nowhereToGo = (appName: string, status: number): MagicLinkPage => ({
  status,
  html: page(
    appName,
    'This link cannot sign you in yet',
    '<p>This app has no App URL yet, so this page has nowhere to take you once you are signed in. ' +
      'The link has not been used: ask the app for a new one once it has an App URL.</p>',
  ),
  headers: headersFor(null),
})

/** GET: what the link does, and the button that does it. Uses nothing up. */
export async function magicLinkPage(projectIdRaw: string, tokenRaw: unknown, redirectToRaw: unknown): Promise<MagicLinkPage> {
  const project = await storedProject(projectIdRaw)
  if (!project) return unknownProject()
  const token = typeof tokenRaw === 'string' && /^[0-9a-f]{64}$/.test(tokenRaw) ? tokenRaw : null
  if (!token) return notValid(project.appName, 'This sign-in link is incomplete. Ask the app for a new one.', null)
  const target = await targetOf(project, redirectToRaw)
  if (!target) return nowhereToGo(project.appName, 200)
  const state = await linkState(project.id, token)
  if (state === 'used') return notValid(project.appName, 'This link has already been used. Ask the app for a new one.', target)
  if (state === 'expired') return notValid(project.appName, 'This link has expired. Ask the app for a new one.', target)
  if (state === 'invalid') return notValid(project.appName, 'This sign-in link is invalid. Ask the app for a new one.', target)

  const action = `/api/v1/${encodeURIComponent(project.id)}/auth/magic`
  const redirectField =
    typeof redirectToRaw === 'string' && redirectToRaw ? `<input type="hidden" name="redirect_to" value="${esc(redirectToRaw)}">` : ''
  return {
    status: 200,
    html: page(
      project.appName,
      `Sign in to ${project.appName}`,
      `<p>Press the button to sign in to <strong>${esc(project.appName)}</strong>. The link works once.</p>` +
        `<form method="post" action="${esc(action)}">` +
        `<input type="hidden" name="token" value="${esc(token)}">` +
        redirectField +
        `<button type="submit">Sign in to ${esc(project.appName)}</button>` +
        '</form>',
    ),
    headers: headersFor(target),
  }
}

/** POST: use the link, then back to the app with the session in the fragment. */
export async function submitMagicLink(projectIdRaw: string, fields: Record<string, unknown>): Promise<MagicLinkPage> {
  const project = await storedProject(projectIdRaw)
  if (!project) return unknownProject()
  const target = await targetOf(project, fields.redirect_to)
  // Refused before the link is touched: with nowhere to go, a session here
  // would be of no use, and the link stays usable for when there is.
  if (!target) return nowhereToGo(project.appName, 409)
  const result = await verifyMagicLink(project.id, fields.token)
  if (result.status !== 200) {
    return notValid(project.appName, result.body?.error?.message ?? 'This sign-in link cannot be used.', target, result.status === 403 ? 403 : 400)
  }
  const session: string = result.body.data.token
  // The fragment, never the query: it is not sent to the app's server or logged there.
  return { status: 303, html: '', headers: headersFor(target), redirect: `${target}#backenly_token=${encodeURIComponent(session)}` }
}

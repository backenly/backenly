/**
 * THE PAGE A SIGN-IN CODE EMAIL'S LINK OPENS
 * ==========================================
 *
 * The code email carries a link beside the code (lib/services/end-user-email-codes.ts).
 * On a phone it opens the browser, not the installed app, and using it there
 * would use up the code the person meant to type into the app. So the page
 * asks first: it says to go back to the app and type the code, and signs in
 * here only when the person chooses to. Opening it changes nothing, which is
 * also what keeps a mail scanner that opens every link from using it up.
 *
 *   GET  /auth/otp/link?token=…   the choice
 *   POST /auth/otp/link           sign in here: back to the app with the
 *                                 session ({appUrl}#backenly_token=…), or a
 *                                 confirmation when the app has no App URL
 */

import { prisma } from '@/lib/db/prisma'
import { linkableAppUrl } from '@/lib/services/end-user-auth-email'
import { consumeEmailCodeLink } from '@/lib/services/end-user-email-codes'

export interface CodeLinkPage {
  status: number
  html: string
  headers: Record<string, string>
  /** Where a successful sign-in goes next (303), instead of a page. */
  redirect?: string
}

/**
 * Never cached, never framed, no script, no referrer. The form may post here,
 * and the sign-in it starts may continue to the app's own address.
 */
function headersFor(appUrl: string | null): Record<string, string> {
  const appOrigin = appUrl ? new URL(appUrl).origin : ''
  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${appOrigin ? ` ${appOrigin}` : ''}; frame-ancestors 'none'; base-uri 'none'`,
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

const unknownProject = (): CodeLinkPage => ({
  status: 404,
  html: page(null, 'Link not valid', '<p>This sign-in link does not belong to any app here.</p>'),
  headers: headersFor(null),
})

/** The page for an app with no App URL: type the code in the app; nothing here signs in. */
function typeTheCode(appName: string): CodeLinkPage {
  return {
    status: 200,
    html: page(
      appName,
      'Type the code in the app',
      `<p>Go back to <strong>${esc(appName)}</strong> and type the six-digit code from the email. ` +
        'This app has no App URL yet, so this page cannot sign you in to it.</p>',
    ),
    headers: headersFor(null),
  }
}

/** GET: what to do with the link, and the choice to sign in here. Uses nothing up. */
export async function codeLinkPage(projectIdRaw: string, tokenRaw: unknown): Promise<CodeLinkPage> {
  const project = await storedProject(projectIdRaw)
  if (!project) return unknownProject()
  const token = typeof tokenRaw === 'string' && /^[0-9a-f]{64}$/.test(tokenRaw) ? tokenRaw : null
  if (!token) {
    return {
      status: 400,
      html: page(project.appName, 'Link not valid', '<p>This sign-in link is incomplete. Use the code in the email, or ask for a new one.</p>'),
      headers: headersFor(project.appUrl),
    }
  }
  // No App URL: signing in here would take nobody back to the app and would
  // use up the code the person can still type there. A link sent before the
  // App URL was taken away says so, with nothing to press.
  if (!project.appUrl) return typeTheCode(project.appName)
  const action = `/api/v1/${encodeURIComponent(project.id)}/auth/otp/link`
  return {
    status: 200,
    html: page(
      project.appName,
      `Sign in to ${project.appName}`,
      `<p>Using <strong>${esc(project.appName)}</strong> on this phone? Go back to the app and type the six-digit code from the email. Signing in here uses that code up.</p>` +
        `<form method="post" action="${esc(action)}">` +
        `<input type="hidden" name="token" value="${esc(token)}">` +
        '<button type="submit">Sign in in this browser</button>' +
        '</form>',
    ),
    headers: headersFor(project.appUrl),
  }
}

/** POST: sign in on this device, then back to the app with the session in the fragment. */
export async function submitCodeLink(
  projectIdRaw: string,
  fields: Record<string, unknown>,
  ctx: { ip: string; userAgent?: string | null },
): Promise<CodeLinkPage> {
  const project = await storedProject(projectIdRaw)
  if (!project) return unknownProject()
  // Refused before the code is touched, so it still works in the app.
  if (!project.appUrl) return { ...typeTheCode(project.appName), status: 409 }
  const result = await consumeEmailCodeLink(project.id, fields.token, ctx)
  if (result.status !== 200) {
    return {
      status: result.status === 403 && result.body?.error?.code === 'FORBIDDEN' ? 403 : 400,
      html: page(project.appName, 'Link not valid', `<p>${esc(result.body?.error?.message ?? 'This sign-in link cannot be used.')}</p>`),
      headers: headersFor(project.appUrl),
    }
  }
  const token: string = result.body.data.token
  if (project.appUrl) {
    // The fragment, never the query: it is not sent to the app's server or logged there.
    return { status: 303, html: '', headers: headersFor(project.appUrl), redirect: `${project.appUrl}#backenly_token=${encodeURIComponent(token)}` }
  }
  return {
    status: 200,
    html: page(
      project.appName,
      "You're signed in",
      '<p>Sign-in succeeded in this browser. This app has no App URL yet, so this page cannot take you back to it: its team sets one in Backenly, under Auth.</p>',
    ),
    headers: headersFor(null),
  }
}

/**
 * Branded auth emails for END USERS of apps built on Backenly.
 *
 * These are different from lib/auth/email.ts (platform emails): the recipient
 * is a user of the developer's app, so every email is branded with the app's
 * name and links back to the app's URL — never to backenly.com. Branding comes
 * from ProjectAuthConfig (appName/appUrl), falling back to the project name.
 *
 * Delivery resolves SMTP per project, falling back to the deployment
 * environment (lib/email/project-smtp.ts). Through the deployment, the From
 * names the app, not the deployment (endUserFrom). When neither is configured
 * the email is logged to console instead — tokens are NEVER returned to API
 * callers (see forgotEndUserPassword).
 *
 * The BUILT-IN subjects and bodies live in lib/email/auth-builtins.ts, the one
 * definition the Auth page's template editor also starts from. An operator
 * override replaces one per kind; absence means the built-in is used, so an
 * install that customises nothing behaves exactly as it did. A stored template
 * that cannot render falls back to the built-in and says so in the log,
 * because an auth flow must not be the thing that surfaces a template bug.
 */

import nodemailer from 'nodemailer'
import { prisma } from '@/lib/db'
import { buildProjectSmtpTransport, endUserFrom } from '@/lib/email/project-smtp'
import { resolveAuthEmail } from '@/lib/email/auth-template-resolver'
import { BUILT_IN_EXPIRY, builtInAuthEmail, type AuthEmailValues } from '@/lib/email/auth-builtins'
import type { TemplateKind, TemplateVariable } from '@/lib/email/template-kinds'
import { projectApiOrigin } from '@/lib/data-plane/regional'

export interface AuthEmailContext {
  appName: string
  /** Developer's app base URL (no trailing slash) — null when unconfigured. */
  appUrl: string | null
  requireEmailVerification: boolean
  magicLinksEnabled: boolean
  /** Whether six-digit email codes are offered (lib/services/end-user-email-codes.ts). */
  emailCodesEnabled: boolean
  /** Minutes an emailed code lasts. */
  emailCodeMinutes: number
}

export const DEFAULT_EMAIL_CODE_MINUTES = 10
export const MIN_EMAIL_CODE_MINUTES = 5
export const MAX_EMAIL_CODE_MINUTES = 15

/** The minutes a project chose for its codes, kept within 5 to 15; the default when it chose none. */
export function emailCodeMinutes(chosen: number | null | undefined): number {
  if (typeof chosen !== 'number' || !Number.isFinite(chosen)) return DEFAULT_EMAIL_CODE_MINUTES
  return Math.min(MAX_EMAIL_CODE_MINUTES, Math.max(MIN_EMAIL_CODE_MINUTES, Math.floor(chosen)))
}

export async function getAuthEmailContext(projectId: string): Promise<AuthEmailContext> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { name: true, authConfig: true },
  })
  const cfg = project?.authConfig
  // Only the App URL the developer set. project.publicUrl is the project's API
  // base (lib/deployment/go-live.ts), never a page a person can use: read as
  // the app's address, it sent every reset link of a published project to the
  // API's JSON descriptor.
  return {
    appName: cfg?.appName || project?.name || 'your app',
    appUrl: linkableAppUrl(cfg?.appUrl),
    requireEmailVerification: cfg?.requireEmailVerification ?? false,
    magicLinksEnabled: magicLinksOffered(cfg),
    emailCodesEnabled: cfg?.emailCodesEnabled === true,
    emailCodeMinutes: emailCodeMinutes(cfg?.emailCodeMinutes),
  }
}

/**
 * Whether a project offers magic links: switched on, and with an App URL.
 *
 * A magic link signs someone in by sending them to the app with their session
 * (server/routes/auth.ts, handleMagicPage). With no App URL it can only show a
 * page saying the app has none, and nobody is signed in to anything. The
 * setting used to read as on for every project from the moment sign-in was
 * enabled, App URL or not, so a project whose agent had only turned on email
 * sign-in showed "Needs an App URL" on Auth and a warning on Deploy for a
 * method nobody had asked for (production QA, 2026-11-27).
 *
 * So the stored switch alone is not the answer: it is on only together with an
 * App URL, a project with no settings row has it off, and saving it on without
 * an App URL is refused (lib/services/auth-email-policy.ts). Every reader asks
 * here: the runtime, the console and the agent's tool.
 */
export function magicLinksOffered(
  cfg: { magicLinksEnabled?: boolean | null; appUrl?: string | null } | null | undefined,
): boolean {
  return cfg?.magicLinksEnabled === true && linkableAppUrl(cfg.appUrl) !== null
}

/**
 * An App URL as something safe to link or redirect to: an http(s) address
 * whose host is a plain hostname or IP, in the form the URL parser writes it
 * (so a quote or an angle bracket in the path, query or fragment arrives
 * percent-encoded), without a trailing slash. Anything else is no App URL.
 *
 * The parser does not encode a quote in a host, and it accepts any scheme,
 * javascript: and data: included, so neither "it parsed" nor "it was saved"
 * is enough: a value stored before saving checked this is read through here.
 */
export function linkableAppUrl(raw: string | null | undefined): string | null {
  const value = raw?.trim()
  if (!value) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!/^[a-z0-9._\-[\]:]+$/i.test(url.hostname)) return null
  return url.href.replace(/\/+$/, '')
}

/**
 * Where auth links land. Verification and magic links go to Backenly-hosted
 * GET endpoints (they complete server-side, then redirect to the app), so
 * they work even when the developer has configured nothing. Password reset
 * needs a page with a form: the app's, when it has an App URL (the token in
 * the query, exchanged via auth.resetPassword()), otherwise the one Backenly
 * hosts (lib/services/end-user-hosted-pages.ts).
 *
 * The pages are part of the project's API, so a link is built on the address
 * that API is served at (projectApiOrigin): the deployment's own address for
 * a project in the home region, as always, and the region's address for a
 * project elsewhere, because each region's projects are served only in that
 * region (lib/data-plane/serving.ts). Built on the home address for every
 * project, a link for a project in another region answered 421 WRONG_REGION
 * (production, 2026-12-03).
 *
 * When this process has no address for the project's region, the link is
 * built on the home address and the home service sends the person on to the
 * region (EMAILED_LINK_PAGES there). Sending no email would be worse: the
 * flows that send these cannot report it to anyone.
 */
export async function hostedAuthUrl(projectId: string, path: string): Promise<string> {
  const home = (process.env.NEXT_PUBLIC_APP_URL || 'https://backenly.com').replace(/\/+$/, '')
  let origin = home
  try {
    origin = await projectApiOrigin(projectId, home)
  } catch (err) {
    console.warn(
      `[AuthEmail] no API address for project ${projectId}'s region ` +
        `(${err instanceof Error ? err.message : String(err)}); its emailed link goes through ${home}, which redirects it.`,
    )
  }
  return `${origin}/api/v1/${projectId}/auth/${path}`
}

/**
 * A link with one query parameter set, built with the URL parser: an App URL
 * that already has a query keeps it (`…/reset?lang=en&backenly_reset_token=…`),
 * and one with a fragment keeps that after the query (`…/?backenly_reset_token=…#/reset`).
 * Appending `?name=…` to the text made `…?lang=en?backenly_reset_token=…`,
 * where the app finds no token at all.
 */
export function withQueryParameter(link: string, name: string, value: string): string {
  const url = new URL(link)
  url.searchParams.set(name, value)
  return url.href
}

async function deliver(
  projectId: string,
  to: string,
  subject: string,
  html: string,
  label: string,
  appName: string | undefined,
): Promise<boolean> {
  const resolved = await buildProjectSmtpTransport(nodemailer, projectId)
  if (resolved) {
    // Through the deployment's SMTP the sender is the app, not the deployment.
    await resolved.transport.sendMail({ from: endUserFrom(resolved, appName), to, subject, html })
    return true
  }
  // Neither project settings nor deployment env. The email is logged WITHOUT
  // its body, because the body carries the reset link and console output ends
  // up in log aggregators.
  console.log(`\n========== ${label} (SMTP unconfigured) ==========`)
  console.log(`To: ${to}`)
  console.log(`Subject: ${subject}`)
  console.log('===================================================\n')
  return false
}

/**
 * Send one auth email, using the operator's template when there is a usable one.
 *
 * Every caller routes through here so the override, the fallback and the
 * logging cannot be applied to some of the emails and forgotten on another.
 */
async function sendAuthEmail(
  projectId: string,
  kind: TemplateKind,
  to: string,
  label: string,
  values: Partial<Record<TemplateVariable, string>>,
  builtIn: { subject: string; bodyHtml: string },
): Promise<boolean> {
  const email = await resolveAuthEmail(projectId, kind, values, builtIn)

  if (email.fallbackReason) {
    // Loud on purpose. A quiet fallback is how a project sends Backenly's
    // default wording for months while the dashboard shows a template nobody
    // is using.
    console.warn(
      `[AuthEmail] project ${projectId} has a ${kind} template that could not be ` +
        `used (${email.fallbackReason}); sent the built-in instead.`,
    )
  }

  return deliver(projectId, to, email.subject, email.bodyHtml, label, values.appName)
}

export async function sendEndUserVerificationEmail(
  projectId: string,
  email: string,
  token: string,
  ctx: AuthEmailContext,
): Promise<boolean> {
  const verifyUrl = await hostedAuthUrl(projectId, `verify-email?token=${encodeURIComponent(token)}`)
  const values: AuthEmailValues = { appName: ctx.appName, email, ctaUrl: verifyUrl, expiry: BUILT_IN_EXPIRY.verification }
  return sendAuthEmail(
    projectId,
    'verification',
    email,
    'END-USER VERIFICATION EMAIL',
    values,
    builtInAuthEmail('verification', values),
  )
}

export async function sendEndUserMagicLinkEmail(
  projectId: string,
  email: string,
  token: string,
  ctx: AuthEmailContext,
  /** Where the page sends the person once signed in, already allowed (allowedSignInRedirect); the App URL when null. */
  redirectTo: string | null = null,
): Promise<boolean> {
  const magicUrl = await hostedAuthUrl(
    projectId,
    `magic?token=${encodeURIComponent(token)}${redirectTo ? `&redirect_to=${encodeURIComponent(redirectTo)}` : ''}`,
  )
  const values: AuthEmailValues = { appName: ctx.appName, email, ctaUrl: magicUrl, expiry: BUILT_IN_EXPIRY.magic_link }
  return sendAuthEmail(
    projectId,
    'magic_link',
    email,
    'END-USER MAGIC LINK EMAIL',
    values,
    builtInAuthEmail('magic_link', values),
  )
}

export async function sendEndUserPasswordResetEmail(
  projectId: string,
  email: string,
  token: string,
  ctx: AuthEmailContext,
): Promise<boolean> {
  // Reset needs a form, so the link goes to the developer's app when
  // configured (?backenly_reset_token=…); the app calls auth.resetPassword().
  // Otherwise to the reset page Backenly hosts for the project.
  const resetUrl = ctx.appUrl
    ? withQueryParameter(ctx.appUrl, 'backenly_reset_token', token)
    : await hostedAuthUrl(projectId, `reset?token=${encodeURIComponent(token)}`)
  const values: AuthEmailValues = { appName: ctx.appName, email, ctaUrl: resetUrl, expiry: BUILT_IN_EXPIRY.password_reset }
  return sendAuthEmail(
    projectId,
    'password_reset',
    email,
    'END-USER PASSWORD RESET EMAIL',
    values,
    builtInAuthEmail('password_reset', values),
  )
}

/**
 * The sign-in code email: the code, and a link to the page that signs the
 * reader in on the device they read it on (server/routes/auth.ts,
 * /auth/otp/link). `linkToken` is null where no link can work (a preview
 * branch's code), and the email then carries the code alone.
 */
export async function sendEndUserEmailCode(
  projectId: string,
  email: string,
  code: string,
  linkToken: string | null,
  ctx: AuthEmailContext,
): Promise<boolean> {
  const linkUrl = linkToken ? await hostedAuthUrl(projectId, `otp/link?token=${encodeURIComponent(linkToken)}`) : ''
  const minutes = ctx.emailCodeMinutes
  const values: AuthEmailValues = {
    appName: ctx.appName,
    email,
    code,
    ctaUrl: linkUrl,
    expiry: `${minutes} minute${minutes === 1 ? '' : 's'}`,
  }
  return sendAuthEmail(
    projectId,
    'email_code',
    email,
    'END-USER SIGN-IN CODE EMAIL',
    values,
    builtInAuthEmail('email_code', values),
  )
}

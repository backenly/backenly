/**
 * The end-user sign-in settings a project owns: the app name and URL its auth
 * emails link back to, whether sign-in requires a verified address, whether
 * magic links are offered, whether six-digit email codes are offered and how
 * long one lasts (lib/services/end-user-email-codes.ts), whether strangers may
 * sign up (lib/services/end-user-signup-policy.ts), and how many days a session
 * lasts however often it is refreshed (lib/auth/end-user-sessions.ts; it
 * applies to sessions started from then on, each keeping the limit it started
 * with).
 *
 * The runtime reads them on every sign-up and sign-in (getAuthEmailContext),
 * and the Auth page and the agent's auth tool both write them through here,
 * so the two doors cannot drift on validation or on the guard below.
 *
 * Requiring verification is the one setting that can lock users out. Sign-in
 * refuses an unverified address while it is on, and a new sign-up starts
 * unverified, so with no sender configured every new user is stranded at a
 * verification email that is never sent. Turning it ON therefore needs an
 * active sender. Saving it while it is already on does not re-check, so a
 * project that predates this guard can still edit its app name.
 *
 * Magic links need the App URL the same way: the link signs someone in by
 * sending them to the app, so without one it signs nobody in
 * (magicLinksOffered, lib/services/end-user-auth-email.ts). They are off until
 * someone turns them on, turning them ON needs an App URL, and taking the App
 * URL away turns them off with it.
 */

import { z } from 'zod'
import { prisma } from '@/lib/db'
import { getSmtpConfigView } from '@/lib/email/project-smtp'
import { workspaceSchemaName } from '@/lib/security/workspace-schema'
import { verifyExistingUsers } from '@/lib/services/end-user-auth-flows'
import {
  MAX_EMAIL_CODE_MINUTES,
  MIN_EMAIL_CODE_MINUTES,
  emailCodeMinutes as effectiveEmailCodeMinutes,
  linkableAppUrl,
  magicLinksOffered,
} from '@/lib/services/end-user-auth-email'
import { MAX_SESSION_LIFETIME_DAYS, MIN_SESSION_LIFETIME_DAYS } from '@/lib/auth/end-user-sessions'

export interface AuthEmailPolicyView {
  appName: string | null
  appUrl: string | null
  requireEmailVerification: boolean
  /** Whether magic links are offered: switched on, and with an App URL to sign people in to. */
  magicLinksEnabled: boolean
  /**
   * Whether anyone may create an account (sign-up, and a first email-link or
   * OAuth sign-in). Off, only the project's server creates them, through the
   * admin users API.
   */
  allowSignUps: boolean
  /** Whether people may sign in with a six-digit code emailed to them. Off until turned on. */
  emailCodesEnabled: boolean
  /** Minutes an emailed code lasts. */
  emailCodeMinutes: number
  /** What emails actually show, after falling back to the project's own name. */
  effectiveAppName: string
  /**
   * Where reset and magic links send people: the App URL, or null. Never the
   * project's API base (project.publicUrl), which is no page a person can use;
   * with no App URL, reset links open the page Backenly hosts.
   */
  effectiveAppUrl: string | null
  /**
   * Days a session lasts however often it is refreshed, as the project set it;
   * null when it set none: then a session has no limit, or 30 days on a project
   * whose own migrations manage its security (projectSessionLifetimeDays).
   */
  sessionLifetimeDays: number | null
}

export const AUTH_EMAIL_POLICY_INPUT = z.object({
  appName: z.string().trim().max(80).nullable().optional(),
  // Links in auth emails and on the pages Backenly hosts for the app's users
  // point here, so only an http(s) address with a plain hostname is accepted.
  appUrl: z
    .string()
    .trim()
    .max(500)
    .refine((value) => linkableAppUrl(value) !== null, { message: 'must be an http:// or https:// address' })
    .nullable()
    .optional()
    .or(z.literal('').transform(() => null)),
  requireEmailVerification: z.boolean().optional(),
  magicLinksEnabled: z.boolean().optional(),
  allowSignUps: z.boolean().optional(),
  sessionLifetimeDays: z
    .number()
    .int('must be a whole number of days')
    .min(MIN_SESSION_LIFETIME_DAYS, `must be at least ${MIN_SESSION_LIFETIME_DAYS} day`)
    .max(MAX_SESSION_LIFETIME_DAYS, `must be at most ${MAX_SESSION_LIFETIME_DAYS} days`)
    .nullable()
    .optional(),
  emailCodesEnabled: z.boolean().optional(),
  emailCodeMinutes: z
    .number()
    .int('must be a whole number of minutes')
    .min(MIN_EMAIL_CODE_MINUTES, `must be at least ${MIN_EMAIL_CODE_MINUTES} minutes`)
    .max(MAX_EMAIL_CODE_MINUTES, `must be at most ${MAX_EMAIL_CODE_MINUTES} minutes`)
    .optional(),
})

export type SaveAuthEmailPolicyResult =
  /** `magicLinksWentOff`: this save took the App URL away, and magic links, which were on, went off with it. */
  | { ok: true; policy: AuthEmailPolicyView; magicLinksWentOff?: boolean }
  | { ok: false; code: 'INVALID_ARGUMENT'; message: string; problems: Record<string, string[] | undefined> }
  | { ok: false; code: 'NO_EMAIL_SENDER'; message: string }
  | { ok: false; code: 'NO_APP_URL'; message: string }
  | { ok: false; code: 'PROJECT_NOT_FOUND'; message: string }

export const NO_SENDER_MESSAGE =
  'Verification was not turned on: no email sender is configured, so a new user would be refused at sign-in ' +
  'waiting for a verification email that is never sent. Save outgoing mail settings and send a successful test first.'

export const NO_SENDER_FOR_CODES_MESSAGE =
  'Email codes were not turned on: no email sender is configured, so a code would never reach anyone. ' +
  'Save outgoing mail settings and send a successful test first.'

export const NO_APP_URL_MESSAGE =
  'Magic links were not turned on: no App URL is set, and a magic link signs someone in by sending them to the app at ' +
  'that address. Set the App URL first, or in the same change.'

export async function getAuthEmailPolicy(projectId: string): Promise<AuthEmailPolicyView | null> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { name: true, authConfig: true },
  })
  if (!project) return null
  const cfg = project.authConfig
  return {
    appName: cfg?.appName ?? null,
    appUrl: cfg?.appUrl ?? null,
    requireEmailVerification: cfg?.requireEmailVerification ?? false,
    magicLinksEnabled: magicLinksOffered(cfg),
    // Read as the runtime reads it (signUpMode): no value is open, anything
    // but 'open' is closed.
    allowSignUps: (cfg?.signUpMode ?? 'open') === 'open',
    emailCodesEnabled: cfg?.emailCodesEnabled === true,
    emailCodeMinutes: effectiveEmailCodeMinutes(cfg?.emailCodeMinutes),
    effectiveAppName: cfg?.appName || project.name,
    effectiveAppUrl: linkableAppUrl(cfg?.appUrl),
    sessionLifetimeDays: cfg?.sessionLifetimeDays ?? null,
  }
}

/** One governed change: the settings, and the column turning verification on adds (lib/changes/resources/auth.ts). */
const governed = async <T>(projectId: string, title: string, fn: () => Promise<T>) => (await import('@/lib/changes/ledger')).governedChange(projectId, title, fn)

export async function saveAuthEmailPolicy(projectId: string, raw: unknown): Promise<SaveAuthEmailPolicyResult> {
  const saved = await governed(projectId, 'Change sign-in settings', () => writeAuthEmailPolicy(projectId, raw))
  // A project that writes its own SQL names its people in it, so its users
  // table is made as soon as these settings say Backenly signs them in, not at
  // the first sign-up (lib/security/security-mode.ts). A change of its own, so
  // undoing the settings does not take the table with it.
  if (saved.ok) await (await import('@/lib/security/security-mode')).makeUsersTableForOwnSql(projectId)
  return saved
}

async function writeAuthEmailPolicy(projectId: string, raw: unknown): Promise<SaveAuthEmailPolicyResult> {
  const parsed = AUTH_EMAIL_POLICY_INPUT.safeParse(raw ?? {})
  if (!parsed.success) {
    const problems = parsed.error.flatten().fieldErrors
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: `Nothing was saved: ${Object.entries(problems).map(([f, m]) => `${f}: ${(m ?? []).join(' ')}`).join('; ')}`,
      problems,
    }
  }
  const { appName, appUrl, requireEmailVerification, magicLinksEnabled, allowSignUps, sessionLifetimeDays, emailCodesEnabled, emailCodeMinutes } =
    parsed.data

  const current = await getAuthEmailPolicy(projectId)
  if (!current) return { ok: false, code: 'PROJECT_NOT_FOUND', message: 'Project not found.' }

  // Codes need a sender the same way verification does: a code nobody
  // receives signs nobody in. Saving them while already on does not re-check.
  if (emailCodesEnabled === true && !current.emailCodesEnabled) {
    const smtp = await getSmtpConfigView(projectId)
    if (smtp.activeSource === 'none') return { ok: false, code: 'NO_EMAIL_SENDER', message: NO_SENDER_FOR_CODES_MESSAGE }
  }

  const turningVerificationOn = requireEmailVerification === true && !current.requireEmailVerification
  if (turningVerificationOn) {
    const smtp = await getSmtpConfigView(projectId)
    if (smtp.activeSource === 'none') return { ok: false, code: 'NO_EMAIL_SENDER', message: NO_SENDER_MESSAGE }
    // Accounts that exist now are recorded as verified, so the switch itself
    // cannot lock out the users the app already has, also where the column
    // was already there with some of them recorded unverified.
    await verifyExistingUsers(projectId, workspaceSchemaName(projectId))
  }

  // The App URL as this save leaves it, and with it whether magic links can
  // be on. Turned ON without one, nothing is saved. Already on while the App
  // URL is taken away (the console re-sends the switch with every save), they
  // go off with it. The switch is written on every save, so what is stored is
  // what is offered: a row from before this, on by the column's default with
  // no App URL, does not come on by itself the day an App URL is added.
  const nextAppUrl = appUrl !== undefined ? linkableAppUrl(appUrl) : current.effectiveAppUrl
  const turningMagicLinksOn = magicLinksEnabled === true && !current.magicLinksEnabled
  if (turningMagicLinksOn && nextAppUrl === null) {
    return { ok: false, code: 'NO_APP_URL', message: NO_APP_URL_MESSAGE }
  }
  const nextMagicLinks = (magicLinksEnabled ?? current.magicLinksEnabled) && nextAppUrl !== null
  const magicLinksWentOff = current.magicLinksEnabled && !nextMagicLinks && magicLinksEnabled !== false

  const data = {
    ...(appName !== undefined && { appName: appName || null }),
    ...(appUrl !== undefined && { appUrl: appUrl || null }),
    ...(requireEmailVerification !== undefined && { requireEmailVerification }),
    magicLinksEnabled: nextMagicLinks,
    ...(allowSignUps !== undefined && { signUpMode: allowSignUps ? 'open' : 'closed' }),
    ...(sessionLifetimeDays !== undefined && { sessionLifetimeDays }),
    ...(emailCodesEnabled !== undefined && { emailCodesEnabled }),
    ...(emailCodeMinutes !== undefined && { emailCodeMinutes }),
  }
  // history: governed by saveAuthEmailPolicy
  await prisma.projectAuthConfig.upsert({
    where: { projectId },
    create: { projectId, ...data },
    update: data,
  })
  return { ok: true, policy: (await getAuthEmailPolicy(projectId))!, ...(magicLinksWentOff ? { magicLinksWentOff: true } : {}) }
}

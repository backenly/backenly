/**
 * The account and sign-in mail Backenly sends: codes, the email check, an
 * invitation to an organization, and the security notices.
 *
 * Each is drawn in the platform frame (./layout.ts) and kept short: what
 * happened, the one thing to do, how long it lasts, and what to do if it was
 * not you. None of them is signed or links notification settings: they are
 * the mail an account cannot do without, so there is nothing to switch off.
 * lib/auth/email.ts sends them.
 *
 * Pure: the same input gives the same message, so each can be previewed and
 * tested without a database or a mail server.
 */
import {
  actionsPart,
  addressLink,
  article,
  codePart,
  emphasis,
  escapeHtml,
  factsPart,
  formatDateTime,
  formatLongDate,
  linkFallbackPart,
  oneLine,
  paragraphPart,
  renderPlatformMail,
  type PlatformMail,
} from './layout'

/** What every message here needs to know about where it is sent from. */
interface Origin {
  /** The origin every Backenly link points at. */
  appUrl: string
  /** True on Backenly Cloud: the footer then names the company. */
  cloud: boolean
}

const app = (o: Origin) => o.appUrl.replace(/\/+$/, '')

/** The note under a code: how long it lasts, then what to do if it was not you. */
function codeNote(text: string): ReturnType<typeof paragraphPart> {
  return paragraphPart(escapeHtml(text), text, { top: 20, size: 14 })
}

// ── Codes ────────────────────────────────────────────────────────────────────

export interface CodeEmailInput extends Origin {
  email: string
  code: string
  /** How many minutes the code lasts. */
  minutes: number
}

/** The code that must be entered before a new account is created. */
export function renderSignupCodeEmail(input: CodeEmailInput): PlatformMail {
  const lede = (address: string) => `Enter this code to finish creating your Backenly account for ${address}.`
  return renderPlatformMail({
    subject: `${input.code} is your Backenly verification code`,
    preheader: `Enter it to finish creating your account. It expires in ${input.minutes} minutes.`,
    headline: 'Confirm your email',
    lede: { html: lede(emphasis(escapeHtml(input.email))), text: lede(input.email) },
    parts: [
      codePart(input.code),
      codeNote(
        `It expires in ${input.minutes} minutes. If you didn’t try to create a Backenly account, you can ignore this email. No account is made without this code.`,
      ),
    ],
    reason: {
      html: `Sent to ${addressLink(input.email)} because someone started creating a Backenly account with it.`,
      text: `Sent to ${input.email} because someone started creating a Backenly account with it.`,
    },
    appUrl: input.appUrl,
    cloud: input.cloud,
  })
}

/** The code that must be entered before a password is replaced. */
export function renderPasswordResetCodeEmail(input: CodeEmailInput): PlatformMail {
  const lede = (address: string) => `Enter this code to choose a new password for ${address}.`
  return renderPlatformMail({
    subject: `${input.code} is your Backenly password reset code`,
    preheader: `Enter it to choose a new password. It expires in ${input.minutes} minutes.`,
    headline: 'Reset your password',
    lede: { html: lede(emphasis(escapeHtml(input.email))), text: lede(input.email) },
    parts: [
      codePart(input.code),
      codeNote(
        `It expires in ${input.minutes} minutes. If you didn’t ask to reset your password, you can ignore this email. Your password stays the same unless this code is entered.`,
      ),
    ],
    reason: {
      html: `Sent to ${addressLink(input.email)} because someone asked to reset the password of the Backenly account that uses it.`,
      text: `Sent to ${input.email} because someone asked to reset the password of the Backenly account that uses it.`,
    },
    appUrl: input.appUrl,
    cloud: input.cloud,
  })
}

export interface SpendLimitCodeEmailInput extends CodeEmailInput {
  /** The new monthly limit, written for a person: "$200". */
  newLimit: string
  /** What the owner pays next on Stripe's checkout page, when the prepaid balance does not cover the limit. */
  payment?: string | null
}

/**
 * The code that must be entered before a spend limit is raised, or before
 * paying to fund one. Raising it lets Backenly charge more, so it is confirmed
 * from the owner's mailbox.
 */
export function renderSpendLimitCodeEmail(input: SpendLimitCodeEmailInput): PlatformMail {
  const lede = (limit: string) => `Enter this code to set the monthly spend limit on your Backenly account to ${limit}.`
  const payment = input.payment?.trim() || null
  const parts = [codePart(input.code)]
  if (payment) {
    parts.push(
      factsPart(
        [
          { label: 'New limit', value: `${input.newLimit} a month` },
          { label: 'You pay next', value: `${payment} by card, on Stripe’s checkout page` },
          { label: 'It goes to', value: 'Your prepaid usage balance. The new limit applies once it’s paid.' },
        ],
        { top: 16 },
      ),
    )
  }
  parts.push(
    codeNote(
      `It expires in ${input.minutes} minutes. If you didn’t ask to change your spend limit, ignore this email and your limit stays as it is. If someone else started this, change your password.`,
    ),
  )
  return renderPlatformMail({
    subject: `${input.code} confirms your new Backenly spend limit`,
    preheader: `Enter it to set your monthly spend limit to ${input.newLimit}. It expires in ${input.minutes} minutes.`,
    headline: 'Confirm your new spend limit',
    lede: { html: lede(emphasis(escapeHtml(input.newLimit))), text: lede(input.newLimit) },
    parts,
    reason: {
      html: `Sent to ${addressLink(input.email)} because someone asked to change the spend limit of the Backenly account that uses it.`,
      text: `Sent to ${input.email} because someone asked to change the spend limit of the Backenly account that uses it.`,
    },
    appUrl: input.appUrl,
    cloud: input.cloud,
  })
}

export interface StartupApplicationCodeEmailInput extends CodeEmailInput {
  companyName: string
}

/**
 * The code that confirms an application to Backenly for Startups. It goes to
 * an address at the startup's own domain, so entering it shows the applicant
 * reads that company's mail.
 */
export function renderStartupApplicationCodeEmail(input: StartupApplicationCodeEmailInput): PlatformMail {
  const company = input.companyName.trim() || 'your startup'
  const lede = (name: string) => `Enter this code to confirm the Backenly for Startups application for ${name}.`
  return renderPlatformMail({
    subject: `${input.code} confirms your Backenly for Startups application`,
    preheader: `Enter it to confirm the application for ${company}. It expires in ${input.minutes} minutes.`,
    headline: 'Confirm your work email',
    lede: { html: lede(emphasis(escapeHtml(company))), text: lede(company) },
    parts: [
      codePart(input.code),
      codeNote(
        `It expires in ${input.minutes} minutes. If you didn’t apply, you can ignore this email. Nothing is submitted without this code.`,
      ),
    ],
    reason: {
      html: `Sent to ${addressLink(input.email)} because it was given as the work email on a Backenly for Startups application.`,
      text: `Sent to ${input.email} because it was given as the work email on a Backenly for Startups application.`,
    },
    program: 'for Startups',
    appUrl: input.appUrl,
    cloud: input.cloud,
  })
}

// ── Links and notices ────────────────────────────────────────────────────────

export interface VerificationEmailInput extends Origin {
  email: string
  verifyUrl: string
}

/** The link that verifies a new account's address, from the console's verification wall. */
export function renderVerificationEmail(input: VerificationEmailInput): PlatformMail {
  const lede = (address: string) => `Confirm ${address} to finish setting up your Backenly account.`
  const note = 'The link expires in 24 hours. If you didn’t create a Backenly account, you can ignore this email.'
  return renderPlatformMail({
    subject: 'Verify your email for Backenly',
    preheader: 'Confirm your address to finish setting up your account. The link expires in 24 hours.',
    headline: 'Verify your email',
    lede: { html: lede(emphasis(escapeHtml(input.email))), text: lede(input.email) },
    parts: [
      actionsPart({ label: 'Verify email', href: input.verifyUrl }),
      paragraphPart(escapeHtml(note), note, { top: 20, size: 14 }),
      linkFallbackPart(input.verifyUrl, { top: 12 }),
    ],
    reason: {
      html: `Sent to ${addressLink(input.email)} because it was used to create a Backenly account.`,
      text: `Sent to ${input.email} because it was used to create a Backenly account.`,
    },
    appUrl: input.appUrl,
    cloud: input.cloud,
  })
}

/** Sent instead of a signup code when the address already has an account. */
export function renderAccountExistsEmail(input: Origin & { email: string }): PlatformMail {
  const base = app(input)
  const signIn = `${base}/auth/login`
  const reset = `${base}/auth/forgot-password?email=${encodeURIComponent(input.email)}`
  const lede = (address: string) =>
    `Someone tried to sign up for Backenly with ${address}, which already has an account. If that was you, sign in instead.`
  const note = 'If it wasn’t you, you can ignore this email. Nothing about your account has changed.'
  return renderPlatformMail({
    subject: 'You already have a Backenly account',
    preheader: 'Sign in instead, or reset your password if you’ve forgotten it.',
    headline: 'You already have an account',
    lede: { html: lede(emphasis(escapeHtml(input.email))), text: lede(input.email) },
    parts: [
      actionsPart({ label: 'Sign in', href: signIn }, { label: 'Reset password', href: reset }),
      paragraphPart(escapeHtml(note), note, { top: 20, size: 14 }),
    ],
    reason: {
      html: `Sent to ${addressLink(input.email)} because someone tried to sign up for Backenly with it.`,
      text: `Sent to ${input.email} because someone tried to sign up for Backenly with it.`,
    },
    appUrl: input.appUrl,
    cloud: input.cloud,
  })
}

export interface AccountLockedEmailInput extends Origin {
  email: string
  lockedUntil: Date
}

/**
 * Too many failed sign-ins locked the account. It unlocks on its own at
 * `lockedUntil`; choosing a new password unlocks it at once
 * (app/api/auth/reset-password clears the lock), so that is the action.
 */
export function renderAccountLockedEmail(input: AccountLockedEmailInput): PlatformMail {
  const reset = `${app(input)}/auth/forgot-password?email=${encodeURIComponent(input.email)}`
  const until = formatDateTime(input.lockedUntil)
  const lede = (address: string, when: string) =>
    `There were too many failed attempts to sign in to ${address}, so we locked the account to protect it. It unlocks on its own on ${when}, or as soon as you reset your password.`
  const note = 'If these attempts weren’t yours, none of them got in. Choosing a new password keeps it that way.'
  return renderPlatformMail({
    subject: 'Your Backenly account is temporarily locked',
    preheader: `Too many failed sign-in attempts. It unlocks on ${until}, or when you reset your password.`,
    headline: 'Your account is temporarily locked.',
    lede: { html: lede(emphasis(escapeHtml(input.email)), emphasis(escapeHtml(until))), text: lede(input.email, until) },
    parts: [
      actionsPart({ label: 'Reset password', href: reset }),
      paragraphPart(escapeHtml(note), note, { top: 20, size: 14 }),
    ],
    reason: {
      html: `Sent to ${addressLink(input.email)} because of failed sign-in attempts on the Backenly account that uses it.`,
      text: `Sent to ${input.email} because of failed sign-in attempts on the Backenly account that uses it.`,
    },
    appUrl: input.appUrl,
    cloud: input.cloud,
  })
}

/** Organization roles as a sentence says them. */
const ROLE_WORDS: Record<string, string> = {
  OWNER: 'owner',
  ADMIN: 'admin',
  DEVELOPER: 'developer',
  MEMBER: 'member',
  VIEWER: 'viewer',
}

export function roleWord(role: string): string {
  return ROLE_WORDS[role.toUpperCase()] ?? role.toLowerCase().replace(/_/g, ' ')
}

export interface OrgInviteEmailInput extends Origin {
  email: string
  inviterName: string
  orgName: string
  role: string
  acceptUrl: string
  /** When the invitation stops working; without it the message says how long it lasts. */
  expiresAt?: Date | null
  /** How many days an invitation lasts, said when `expiresAt` is not known. */
  ttlDays?: number
}

/** An invitation to join an organization. The inviter and organization names are typed by people: escaped. */
export function renderOrgInviteEmail(input: OrgInviteEmailInput): PlatformMail {
  const inviter = oneLine(input.inviterName, 80) || 'A teammate'
  const org = oneLine(input.orgName, 80) || 'a team'
  const role = roleWord(input.role)
  const expires = input.expiresAt ? `on ${formatLongDate(input.expiresAt)}` : `in ${input.ttlDays ?? 14} days`
  const lede = (who: string, where: string) => `${who} invited you to join ${where} on Backenly as ${article(role)} ${role}.`
  const note = `Sign in or create an account with ${input.email} to accept. The invitation expires ${expires}.`
  return renderPlatformMail({
    subject: `${inviter} invited you to ${org} on Backenly`,
    preheader: `Join ${org} as ${article(role)} ${role}. The invitation expires ${expires}.`,
    headline: `Join ${org} on Backenly`,
    lede: {
      html: lede(emphasis(escapeHtml(inviter)), emphasis(escapeHtml(org))),
      text: lede(inviter, org),
    },
    parts: [
      actionsPart({ label: 'Accept invitation', href: input.acceptUrl }),
      paragraphPart(
        `Sign in or create an account with ${emphasis(escapeHtml(input.email))} to accept. The invitation expires ${escapeHtml(expires)}.`,
        note,
        { top: 20, size: 14 },
      ),
      linkFallbackPart(input.acceptUrl, { top: 12 }),
    ],
    reason: {
      html: `Sent to ${addressLink(input.email)} because ${escapeHtml(inviter)} invited this address to ${escapeHtml(org)}. If you weren’t expecting it, you can ignore this email.`,
      text: `Sent to ${input.email} because ${inviter} invited this address to ${org}. If you weren’t expecting it, you can ignore this email.`,
    },
    appUrl: input.appUrl,
    cloud: input.cloud,
  })
}

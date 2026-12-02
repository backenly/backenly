import nodemailer from 'nodemailer'
import { buildEnvSmtpTransport } from '@/lib/email/smtp-transport'
import { observeSend, reportUnconfigured } from '@/lib/email/send-outcome'
import { EmailNotConfiguredError } from '@/lib/email/platform-delivery'
import { EMAIL_CODE_TTL_MS } from '@/lib/auth/email-code'
import { backenlyMarkAttachment } from '@/lib/email/backenly-mark'
import { PLATFORM_REPLY_TO, type PlatformMail } from '@/lib/email/layout'
import {
  renderAccountExistsEmail,
  renderAccountLockedEmail,
  renderOrgInviteEmail,
  renderPasswordResetCodeEmail,
  renderSignupCodeEmail,
  renderSpendLimitCodeEmail,
  renderStartupApplicationCodeEmail,
  renderVerificationEmail,
} from '@/lib/email/account-mail'
import { isCloudEdition } from '@/lib/edition/cloud-only'

function getTransporter() {
  // Shared builder normalizes port 465 -> 587 (STARTTLS) so email works on
  // hosts that block implicit-TLS outbound (e.g. Hetzner). Returns null in dev
  // when SMTP is unconfigured, which callers fall back to console logging.
  return buildEnvSmtpTransport(nodemailer)
}

/** Where the mail's links point and whether it speaks for Backenly the company. */
function origin() {
  return { appUrl: process.env.NEXT_PUBLIC_APP_URL || 'https://backenly.com', cloud: isCloudEdition() }
}

/**
 * A message drawn in the platform frame (lib/email/layout.ts), as nodemailer
 * takes it: the mark travels inside it, and on Backenly Cloud a reply reaches
 * the team, since the From address may be a no-reply sender.
 */
function designed(to: string, mail: PlatformMail, cloud: boolean) {
  return {
    from: process.env.SMTP_FROM || 'Backenly <noreply@backenly.com>',
    to,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
    ...(cloud ? { replyTo: PLATFORM_REPLY_TO } : {}),
    attachments: [backenlyMarkAttachment()],
  }
}

export async function sendVerificationEmail(email: string, verifyUrl: string): Promise<void> {
  const o = origin()
  const mail = renderVerificationEmail({ email, verifyUrl, ...o })
  const transporter = getTransporter()

  if (transporter) {
    await observeSend('verification', email, () => transporter.sendMail(designed(email, mail, o.cloud)))
  } else {
    reportUnconfigured({ kind: 'verification', email, preview: { 'Verify URL': verifyUrl } })
  }
}

export async function sendOrgInviteEmail(
  email: string,
  opts: { inviterName: string; orgName: string; role: string; acceptUrl: string; expiresAt?: Date | null },
): Promise<void> {
  const o = origin()
  const mail = renderOrgInviteEmail({ email, ...opts, ...o })
  const transporter = getTransporter()
  if (transporter) {
    await observeSend('org_invite', email, () => transporter.sendMail(designed(email, mail, o.cloud)))
  } else {
    reportUnconfigured({ kind: 'org_invite', email, preview: { 'Accept URL': opts.acceptUrl } })
  }
}

/**
 * Too many failed sign-ins locked the account. The message's one action is a
 * password reset, which unlocks the account at once; there is no unlock page.
 */
export async function sendAccountLockedEmail(email: string, lockedUntil: Date): Promise<void> {
  const o = origin()
  const mail = renderAccountLockedEmail({ email, lockedUntil, ...o })
  const transporter = getTransporter()

  if (transporter) {
    await observeSend('account_locked', email, () => transporter.sendMail(designed(email, mail, o.cloud)))
  } else {
    reportUnconfigured({
      kind: 'account_locked',
      email,
      preview: { 'Locked until': lockedUntil.toISOString() },
    })
  }
}

/**
 * Mail a flow cannot continue without: a code the person has to type back.
 *
 * Unlike the notices above, this THROWS when there is no transport, rather
 * than resolving as though it sent. The caller awaits it through
 * `deliverPlatformEmail`, which turns that into an honest refusal instead of a
 * page telling someone to wait for an email that is never coming. The
 * development preview still prints first, so a local run stays debuggable.
 */
async function sendRequiredEmail(
  kind: string,
  email: string,
  mail: PlatformMail,
  preview: Record<string, string>,
): Promise<void> {
  const transporter = getTransporter()
  if (!transporter) {
    reportUnconfigured({ kind, email, preview })
    throw new EmailNotConfiguredError()
  }
  await observeSend(kind, email, () => transporter.sendMail(designed(email, mail, isCloudEdition())))
}

/**
 * A platform notice whose delivery the caller must KNOW about.
 *
 * The same transport and the same honesty as the code emails: it throws when
 * there is no transport and lets a provider error through, so a caller that
 * wraps it in `deliverPlatformEmail` learns whether the message was really
 * accepted. Exported for notices composed elsewhere, such as Backenly Cloud's
 * inactivity-pause warning, which must not record a warning as delivered when
 * it was not: the pause refuses to proceed without one.
 */
export async function sendPlatformNotice(input: {
  kind: string
  to: string
  subject: string
  html: string
  text: string
  /** Where a reply lands, when it should reach a person. */
  replyTo?: string
  /** Images the HTML names by Content-ID, such as the mark (lib/email/backenly-mark.ts). */
  attachments?: Array<ReturnType<typeof backenlyMarkAttachment>>
}): Promise<void> {
  const from = process.env.SMTP_FROM || 'Backenly <noreply@backenly.com>'
  const transporter = getTransporter()
  if (!transporter) {
    reportUnconfigured({ kind: input.kind, email: input.to, preview: { subject: input.subject } })
    throw new EmailNotConfiguredError()
  }
  await observeSend(input.kind, input.to, () =>
    transporter.sendMail({
      from,
      to: input.to,
      subject: input.subject,
      html: input.html,
      text: input.text,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    }),
  )
}

const CODE_MINUTES = Math.round(EMAIL_CODE_TTL_MS / 60_000)

/** The code that must be entered before a new Backenly account is created. */
export async function sendSignupCodeEmail(email: string, code: string): Promise<void> {
  const mail = renderSignupCodeEmail({ email, code, minutes: CODE_MINUTES, ...origin() })
  await sendRequiredEmail('signup_code', email, mail, { Code: code })
}

/** The code that must be entered before a password is replaced. */
export async function sendPasswordResetCodeEmail(email: string, code: string): Promise<void> {
  const mail = renderPasswordResetCodeEmail({ email, code, minutes: CODE_MINUTES, ...origin() })
  await sendRequiredEmail('password_reset_code', email, mail, { Code: code })
}

/**
 * The code that must be entered before a usage spend limit is raised, or
 * before paying to fund one.
 *
 * Raising the limit lets Backenly charge the account more, so it is confirmed
 * from the owner's mailbox rather than by any session or token alone: an agent
 * holding a platform token can read the meter, never raise the limit. When the
 * prepaid balance does not cover the new limit, `paymentLabel` is the amount the
 * owner pays next, on Stripe's checkout page.
 */
export async function sendSpendLimitCodeEmail(
  email: string,
  code: string,
  newLimitLabel: string,
  paymentLabel?: string,
): Promise<void> {
  const mail = renderSpendLimitCodeEmail({
    email,
    code,
    minutes: CODE_MINUTES,
    newLimit: newLimitLabel,
    payment: paymentLabel ?? null,
    ...origin(),
  })
  await sendRequiredEmail('spend_limit_code', email, mail, {
    Code: code,
    'New limit': newLimitLabel,
    ...(paymentLabel ? { Payment: paymentLabel } : {}),
  })
}

/** Text someone typed, made safe to place inside an email's HTML. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * The code that confirms an application to Backenly Cloud's startup program.
 *
 * It goes to an address at the startup's own domain, so entering it shows the
 * applicant reads that company's mail. That is the identity check the founding
 * team relies on when they review the application.
 */
export async function sendStartupApplicationCodeEmail(email: string, code: string, companyName: string): Promise<void> {
  const mail = renderStartupApplicationCodeEmail({ email, code, companyName, minutes: CODE_MINUTES, ...origin() })
  await sendRequiredEmail('startup_application_code', email, mail, { Code: code, Company: companyName })
}

/** A message sent from the contact page (app/api/contact), as the team receives it. */
export type ContactMessage = {
  name: string
  email: string
  company: string
  topic: string
  message: string
}

/**
 * The contact page's message, delivered to the team's inbox.
 *
 * It goes to one fixed address (CONTACT_INBOX, else support@backenly.com),
 * never to an address the sender typed, so the form cannot be used to send
 * mail to anyone else. The sender's address is the Reply-To, so the team
 * answers from their own mail client. Throws like the code emails when there
 * is no transport, so the route can say honestly that it was not sent.
 */
export async function sendContactMessageEmail(input: ContactMessage): Promise<void> {
  const from = process.env.SMTP_FROM || 'Backenly <noreply@backenly.com>'
  const to = process.env.CONTACT_INBOX || 'support@backenly.com'
  const who = input.name || input.email
  // One line, whatever was typed: no line breaks can reach a header.
  const subject = `Contact: ${input.topic} from ${who}`.replace(/[\r\n]+/g, ' ').slice(0, 160)
  const rows: Array<[string, string]> = [
    ['Name', input.name || 'Not given'],
    ['Email', input.email],
    ['Company', input.company || 'Not given'],
    ['Topic', input.topic],
  ]
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
      <h1 style="font-size: 18px; font-weight: 600; margin: 0 0 16px;">A message from the contact page</h1>
      <table style="border-collapse: collapse; margin: 0 0 20px; font-size: 14px;">
        ${rows
          .map(
            ([label, value]) =>
              `<tr><td style="padding: 4px 16px 4px 0; color: #6b7280;">${label}</td><td style="padding: 4px 0;">${escapeHtml(value)}</td></tr>`,
          )
          .join('')}
      </table>
      <div style="white-space: pre-wrap; font-size: 15px; line-height: 1.6; border-top: 1px solid #e5e7eb; padding-top: 16px;">${escapeHtml(input.message)}</div>
      <p style="color: #6b7280; font-size: 13px; margin: 20px 0 0;">Reply to this email to answer ${escapeHtml(input.email)} directly.</p>
    </div>
  `
  const text =
    rows.map(([label, value]) => `${label}: ${value}`).join('\n') +
    `\n\n${input.message}\n\nReply to this email to answer ${input.email} directly.`
  const transporter = getTransporter()
  if (!transporter) {
    reportUnconfigured({ kind: 'contact_message', email: to, preview: { From: input.email, Topic: input.topic } })
    throw new EmailNotConfiguredError()
  }
  await observeSend('contact_message', to, () => transporter.sendMail({ from, to, replyTo: input.email, subject, html, text }))
}

/**
 * Sent instead of a signup code when the address already has an account.
 *
 * The signup page answers identically either way, so it cannot be used to find
 * out who has an account. The owner of the address learns what happened, and
 * how to get back in, from their own inbox.
 */
export async function sendAccountExistsEmail(email: string): Promise<void> {
  // This notice has always fallen back to the local origin, not backenly.com.
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
  const mail = renderAccountExistsEmail({ email, appUrl, cloud: isCloudEdition() })
  await sendRequiredEmail('account_exists', email, mail, { 'Sign in': `${appUrl.replace(/\/+$/, '')}/auth/login` })
}

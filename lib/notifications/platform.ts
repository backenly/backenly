/**
 * Platform Notification Service
 * ==============================
 * Creates in-app notifications for developers using the Backenly platform.
 *
 * These are NOT end-user notifications (those live in workspace schemas).
 * These notify the developer about events on THEIR account:
 *   - payment_success / payment_failed
 *   - credits_low  (AI usage >= 80% of plan limit)
 *   - usage_limit  (a usage quota or the spend limit crossed a threshold; lib/usage/alerts.ts)
 *   - job_completed / job_failed  (workspace job table events)
 *   - deploy_complete
 *   - system  (maintenance, feature announcements, etc.)
 *   - health_alert  (a critical problem in one of their backends that needs them)
 *   - approval_requested  (their coding agent parked a call that waits for their approval)
 *
 * Every `createPlatformNotification` call:
 *   1. Checks NotificationPreference — if inAppEnabled=false, skips DB insert.
 *   2. Inserts DB record (if inAppEnabled).
 *   3. Checks NotificationPreference — if emailEnabled=false, skips email.
 *   4. Looks up user email and sends templated email (if emailEnabled).
 */

import { randomUUID } from 'crypto'
import nodemailer, { type Transporter } from 'nodemailer'
import { prisma } from '@/lib/db/prisma'
import { buildNotificationEmail } from './email-templates'
import { formatAmount, formatLongDate, type PaymentReceipt } from './payment-receipt-email'
import { buildEnvSmtpTransport } from '@/lib/email/smtp-transport'
import { planDisplayName } from '@/lib/entitlements/plan-names'

export type PlatformNotificationType =
  | 'payment_success'
  | 'payment_failed'
  | 'credits_low'
  | 'usage_limit'         // A usage quota or the spend limit crossed 50/80/100% (lib/usage/alerts.ts)
  | 'job_completed'
  | 'job_failed'
  | 'deploy_complete'
  | 'system'
  | 'autonomous_action'   // "While you were away" — autonomous background fixes and findings
  | 'health_alert'        // A confirmed critical in one of their backends, still unresolved
  | 'support_update'      // Backenly replied to or resolved one of their support cases
  | 'approval_requested'  // Their coding agent parked a call for approval; it expires unanswered

// All valid types — used for preference initialization
export const ALL_NOTIFICATION_TYPES: PlatformNotificationType[] = [
  'payment_success',
  'payment_failed',
  'credits_low',
  'usage_limit',
  'job_completed',
  'job_failed',
  'deploy_complete',
  'system',
  'autonomous_action',
  'health_alert',
  'support_update',
  'approval_requested',
]

export interface CreateNotificationInput {
  userId: string
  type: PlatformNotificationType
  title: string
  body: string
  metadata?: Record<string, any>
  /**
   * The channels this call may use; both by default. A channel left out is
   * skipped whatever the person's preference; one left in still follows it.
   */
  channels?: { inApp?: boolean; email?: boolean }
}

/**
 * What became of each channel. `off`: the person turned the channel off for
 * this type. `skipped`: the caller left the channel out. `no_address`: no email
 * address on file. `failed`: it was tried and did not go through.
 */
export interface NotificationOutcome {
  inApp: 'created' | 'off' | 'skipped' | 'failed'
  email: 'sent' | 'off' | 'skipped' | 'no_address' | 'failed'
}

// ─── Preference helpers ───────────────────────────────────────────────────────

interface NotificationChannelPrefs {
  inAppEnabled: boolean
  emailEnabled: boolean
}

/**
 * Fetch the effective preference for (userId, type).
 * If no row exists the defaults are both true (opt-in by default).
 */
async function getChannelPrefs(
  userId: string,
  type: PlatformNotificationType
): Promise<NotificationChannelPrefs> {
  try {
    const pref = await prisma.notificationPreference.findUnique({
      where: { userId_type: { userId, type } },
      select: { inAppEnabled: true, emailEnabled: true },
    })
    return pref ?? { inAppEnabled: true, emailEnabled: true }
  } catch {
    // Never let a preference failure block a notification
    return { inAppEnabled: true, emailEnabled: true }
  }
}

// ─── Email transport ──────────────────────────────────────────────────────────

function getMailTransporter(): Transporter | null {
  // Shared builder normalizes port 465 -> 587 (STARTTLS) so notifications send
  // on hosts that block implicit-TLS outbound (e.g. Hetzner).
  return buildEnvSmtpTransport(nodemailer)
}

async function getUserEmail(userId: string): Promise<string | null> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } })
    return user?.email ?? null
  } catch {
    return null
  }
}

/**
 * The metadata an email is built from, with the project named. Most project
 * notices store only its id, and an email that says "a job failed in your
 * project" leaves the owner of three projects guessing which.
 */
async function withProjectName(metadata: Record<string, any>): Promise<Record<string, any>> {
  if (typeof metadata.projectName === 'string' && metadata.projectName) return metadata
  if (typeof metadata.projectId !== 'string' || !metadata.projectId) return metadata
  try {
    const project = await prisma.project.findUnique({ where: { id: metadata.projectId }, select: { name: true } })
    return project?.name ? { ...metadata, projectName: project.name } : metadata
  } catch {
    return metadata
  }
}

/** Whether the email went out (or, with no mail server configured, was logged). Never throws. */
async function sendNotificationEmail(
  userEmail: string,
  type: PlatformNotificationType,
  title: string,
  body: string,
  metadata: Record<string, any>
): Promise<boolean> {
  try {
    const { subject, html, text, replyTo, attachments } = buildNotificationEmail(type, title, body, await withProjectName(metadata))
    const from = process.env.SMTP_FROM || 'Backenly <noreply@backenly.com>'
    const transporter = getMailTransporter()

    if (transporter) {
      await transporter.sendMail({ from, to: userEmail, subject, html, text, replyTo, attachments })
    } else {
      // Dev fallback: log instead of dropping
      console.log(`\n========== NOTIFICATION EMAIL ==========`)
      console.log(`To:      ${userEmail}`)
      console.log(`Subject: ${subject}`)
      console.log(`Type:    ${type}`)
      console.log(`Body:    ${body}`)
      console.log(`========================================\n`)
    }
    return true
  } catch (err: any) {
    console.warn('[PlatformNotification] Email send failed:', err?.message)
    return false
  }
}

// ─── Core: create notification ────────────────────────────────────────────────

/**
 * Create a single platform notification for a user.
 *
 * Flow:
 *  1. Load channel prefs (default: both enabled).
 *  2. If inAppEnabled (and the caller allows in-app) → insert DB record.
 *  3. If emailEnabled (and the caller allows email) → look up user email and
 *     send templated email.
 *
 * Non-throwing — logs and continues so callers never crash. Answers what
 * became of each channel, so a caller that sends something once can tell a
 * notice that went out from one that failed.
 */
export async function createPlatformNotification(input: CreateNotificationInput): Promise<NotificationOutcome> {
  const { userId, type, title, body, metadata = {}, channels = {} } = input
  const outcome: NotificationOutcome = { inApp: 'skipped', email: 'skipped' }

  try {
    const prefs = await getChannelPrefs(userId, type)

    // --- In-app notification ---
    if (channels.inApp !== false) {
      if (!prefs.inAppEnabled) {
        outcome.inApp = 'off'
      } else {
        try {
          await prisma.platformNotification.create({
            data: { userId, type, title, body, metadata },
          })
          outcome.inApp = 'created'
        } catch (err: any) {
          outcome.inApp = 'failed'
          console.warn('[PlatformNotification] DB insert failed:', err?.message)
        }
      }
    }

    // --- Email notification ---
    if (channels.email !== false) {
      if (!prefs.emailEnabled) {
        outcome.email = 'off'
      } else {
        const userEmail = await getUserEmail(userId)
        if (!userEmail) outcome.email = 'no_address'
        else outcome.email = (await sendNotificationEmail(userEmail, type, title, body, metadata)) ? 'sent' : 'failed'
      }
    }
  } catch (err: any) {
    console.warn('[PlatformNotification] createPlatformNotification error:', err?.message)
    if (outcome.inApp === 'skipped' && channels.inApp !== false) outcome.inApp = 'failed'
    if (outcome.email === 'skipped' && channels.email !== false) outcome.email = 'failed'
  }
  return outcome
}

// ─── Convenience helpers ──────────────────────────────────────────────────────

/**
 * Tell the payer their plan payment went through, with a receipt.
 *
 * `receipt` is what the payment provider's paid invoice states; Backenly Cloud
 * passes it from its billing webhook, and the email names only what it is
 * given (./payment-receipt-email). The plan is named as customers know it
 * (Pro, not BUILDER), and dates are written out in UTC rather than in the
 * server's locale, where November 25 came out as "11/25/2026".
 */
export async function notifyPaymentSuccess(
  userId: string,
  planName: string,
  periodEnd?: Date,
  receipt: PaymentReceipt = {},
): Promise<void> {
  const plan = planDisplayName(planName)
  const amount =
    typeof receipt.amountPaid === 'number' && receipt.currency ? formatAmount(receipt.amountPaid, receipt.currency) : null
  const next = periodEnd
    ? receipt.renews === false
      ? ` It stays active until ${formatLongDate(periodEnd)}.`
      : ` It renews on ${formatLongDate(periodEnd)}.`
    : ''
  await createPlatformNotification({
    userId,
    type: 'payment_success',
    title: 'Payment received',
    body: (amount ? `We received ${amount} for your ${plan} plan.` : `We received your payment for the ${plan} plan.`) + next,
    metadata: { ...receiptMetadata(receipt), planName, periodEnd: periodEnd?.toISOString() },
  })
}

/** A receipt as notification metadata: JSON, so dates as ISO strings, and only what is known. */
function receiptMetadata(receipt: PaymentReceipt): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(receipt)) {
    if (value === null || value === undefined) continue
    out[key] = value instanceof Date ? value.toISOString() : value
  }
  return out
}

/** What Backenly Cloud's billing knows about a payment, for the notices that name it. */
export interface BillingNoticeDetails {
  /** The plan's code or display name ("BUILDER", "Pro"). */
  planName?: string | null
  /** The organization the plan is for, when it is one. */
  organization?: string | null
  /** Where this plan's billing is managed. */
  billingUrl?: string | null
  /** In the currency's minor unit, as payment providers state amounts. */
  amount?: number | null
  currency?: string | null
  /** True when the failed payment was a usage charge, not the plan itself. */
  usage?: boolean
}

function billingMetadata(details: BillingNoticeDetails): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(details)) {
    if (value !== null && value !== undefined && value !== '') out[key] = value
  }
  return out
}

/**
 * Notify developer that their payment failed.
 *
 * `graceUntil` is when the plan stops if the payment still has not gone
 * through; Backenly Cloud passes what its billing knows about the payment in
 * `details`, and the email names only what it is given.
 */
export async function notifyPaymentFailed(
  userId: string,
  graceUntil?: Date,
  details: BillingNoticeDetails = {},
): Promise<void> {
  await createPlatformNotification({
    userId,
    type: 'payment_failed',
    title: 'Payment failed',
    body: graceUntil
      ? `We couldn't process your payment. Your plan stays active until ${formatLongDate(graceUntil)} while you update your billing details.`
      : `We couldn't process your payment. Please update your billing details to keep your subscription active.`,
    metadata: { ...billingMetadata(details), graceUntil: graceUntil?.toISOString() },
  })
}

/**
 * Notify developer that their subscription is scheduled to end.
 *
 * A voluntary cancellation used to send notifyPaymentFailed, telling customers
 * "We couldn't process your payment" about a payment that never failed and a
 * grace period that no longer exists. `endsAt` is the provider's date, so this
 * states when paid access actually stops.
 *
 * Deliberately typed `system` rather than adding a ninth notification type:
 * the type union drives preference initialisation and the email template switch,
 * and neither belongs in a billing-semantics change.
 */
export async function notifySubscriptionCanceled(
  userId: string,
  endsAt?: Date,
  details: BillingNoticeDetails & { ended?: boolean } = {},
): Promise<void> {
  const { ended, ...facts } = details
  await createPlatformNotification({
    userId,
    type: 'system',
    title: ended ? 'Subscription ended' : 'Subscription cancelled',
    body: ended
      ? 'Your subscription has ended and your account is on the free plan now. Your projects are all still there. You can subscribe again any time.'
      : endsAt
        ? `Your subscription is cancelled and stays active until ${formatLongDate(endsAt)}. After that your account moves to the free plan. You can resubscribe any time.`
        : `Your subscription is cancelled and stays active until the end of the period you have paid for. After that your account moves to the free plan.`,
    metadata: {
      ...billingMetadata(facts),
      notice: ended ? 'subscription_ended' : 'subscription_canceled',
      endsAt: endsAt?.toISOString(),
    },
  })
}

/**
 * Notify developer when their AI build action usage crosses 80% of plan limit.
 */
export async function notifyCreditsLow(
  userId: string,
  used: number,
  limit: number,
  month: string
): Promise<void> {
  const pct = Math.round((used / limit) * 100)
  await createPlatformNotification({
    userId,
    type: 'credits_low',
    title: 'AI credits running low',
    body: `You've used ${pct}% of your AI build actions for ${month} (${used}/${limit}). Upgrade your plan or wait until next month to get more.`,
    metadata: { used, limit, pct, month },
  })
}

/**
 * Notify developer that a generation/render job completed.
 */
export async function notifyJobCompleted(
  userId: string,
  projectId: string,
  table: string,
  jobId: string,
  outputUrl?: string
): Promise<void> {
  await createPlatformNotification({
    userId,
    type: 'job_completed',
    title: 'Generation job completed',
    body: outputUrl
      ? `Your job finished successfully. The output is ready.`
      : `Job ${jobId} in project ${projectId} completed.`,
    metadata: { projectId, table, jobId, outputUrl },
  })
}

/**
 * Notify developer that a generation/render job failed.
 */
export async function notifyJobFailed(
  userId: string,
  projectId: string,
  table: string,
  jobId: string,
  errorMessage?: string
): Promise<void> {
  await createPlatformNotification({
    userId,
    type: 'job_failed',
    title: 'Generation job failed',
    body: errorMessage
      ? `Job failed: ${errorMessage.slice(0, 200)}`
      : `Job ${jobId} in project ${projectId} failed. Check your logs for details.`,
    metadata: { projectId, table, jobId, errorMessage },
  })
}

/**
 * Notify developer that a deployment finished, or that their backend was
 * restored to a published version: lib/deployment/rollback.ts emits
 * `deploy.complete` for a rollback and for marking a version current, and the
 * notice then says which version the backend runs now.
 */
export async function notifyDeployComplete(
  userId: string,
  projectId: string,
  projectName: string,
  url?: string,
  restored?: { kind: 'rollback' | 'restore'; version: number } | null,
): Promise<void> {
  // The bus names a project by its id when the event carries no name.
  let name = projectName
  if (!name || name === projectId) {
    name = (await prisma.project.findUnique({ where: { id: projectId }, select: { name: true } }).catch(() => null))?.name ?? 'your project'
  }
  if (restored) {
    await createPlatformNotification({
      userId,
      type: 'deploy_complete',
      title: 'Backend restored',
      body: `"${name}" was restored to version ${restored.version}.`,
      metadata: { projectId, projectName: name, kind: restored.kind, version: restored.version, at: new Date().toISOString() },
    })
    return
  }
  await createPlatformNotification({
    userId,
    type: 'deploy_complete',
    title: 'Deployment complete',
    body: url
      ? `Project "${name}" deployed successfully. Your backend is live.`
      : `Project "${name}" deployed successfully.`,
    metadata: { projectId, projectName: name, url },
  })
}

/**
 * Tell a project's owner that their coding agent parked a call for approval.
 *
 * The request runs only once a human approves it and expires unanswered after
 * a day. Nothing else announced it: it appeared only in the Review Queue on the
 * Autonomy page, so a request nobody happened to look for simply ran out
 * (AUT-08).
 *
 * `target` is null for a project kept in another region: its notice names the
 * action only (lib/data-plane/residency.ts).
 */
/** What a restore request asks, when its target cannot be quoted. */
const RESTORE_ASKS: Record<string, string> = {
  rollback_deploy: 'restore the backend to a published version',
  revert_schema_change: 'restore the state before a change',
}

export async function notifyApprovalRequested(
  userId: string,
  request: { projectId: string; projectName: string; approvalId: string; tool: string; target: string | null; expiresAt: Date },
): Promise<void> {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://backenly.com'
  // A restore says what it restores; its target is already a sentence
  // ("Restore the backend to v3, …"), not a thing a tool runs on.
  const restore = RESTORE_ASKS[request.tool]
  const asked = restore
    ? request.target ? request.target.charAt(0).toLowerCase() + request.target.slice(1) : restore
    : `run ${request.tool}${request.target ? ` on ${request.target}` : ''}`
  await createPlatformNotification({
    userId,
    type: 'approval_requested',
    title: `Your agent is waiting for your approval in "${request.projectName}"`,
    body:
      `It asked to ${asked}. Approve or reject it in the ` +
      `Review Queue on the Autonomy page. Nothing runs until you do, and the request expires ${request.expiresAt.toUTCString()}.`,
    metadata: {
      projectId: request.projectId,
      projectName: request.projectName,
      asked,
      approvalId: request.approvalId,
      tool: request.tool,
      ...(request.target ? { target: request.target } : {}),
      expiresAt: request.expiresAt.toISOString(),
      actionUrl: `${appUrl}/app/projects/${request.projectId}/autonomy`,
    },
  })
}

/**
 * Send the credits_low notice once per person per month, when usage reaches
 * 80% of the limit.
 *
 * "Once" is recorded in usage_alerts, the ledger the other usage thresholds
 * use (lib/usage/alerts.ts): an INSERT that only one caller can win, whatever
 * the person's channels. It used to be "an in-app credits_low notice exists
 * this month", and with in-app notices turned off for this type there never
 * was one, so every AI turn past 80% sent another email; deleting the in-app
 * notice did the same. Keyed by the person it goes to, as before: one a month.
 */
export async function checkAndNotifyCreditsLow(
  userId: string,
  month: string,
  used: number,
  limit: number
): Promise<void> {
  if (!limit || used < limit * 0.8) return

  const first = await prisma.$queryRaw<Array<{ level: string }>>`
    INSERT INTO "usage_alerts" ("id", "billingAccountId", "period", "axis", "level", "observed", "limit", "createdAt")
    VALUES (${randomUUID()}, ${userId}, ${month}, ${CREDITS_LOW_AXIS}, '80',
            ${BigInt(Math.round(used))}, ${BigInt(Math.round(limit))}, (now() AT TIME ZONE 'UTC'))
    ON CONFLICT ("billingAccountId", "period", "axis", "level") DO NOTHING
    RETURNING "level"`
  if (first.length === 0) return

  // Sent before the ledger kept this: the in-app notice is the record of it.
  const sentEarlier = await prisma.platformNotification.findFirst({
    where: { userId, type: 'credits_low', metadata: { path: ['month'], equals: month } },
    select: { id: true },
  })
  if (sentEarlier) return

  await notifyCreditsLow(userId, used, limit, month)
}

/** The usage_alerts axis that records a month's credits_low notice. */
export const CREDITS_LOW_AXIS = 'ai_credits_low'

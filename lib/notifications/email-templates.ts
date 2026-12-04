/**
 * Notification Email Templates
 * =============================
 * The email of each PlatformNotificationType (./platform), drawn in the
 * platform frame (lib/email/layout.ts) that every Backenly email shares: the
 * mark, a headline that says what happened, one lede, the facts that matter,
 * one primary action, and a footer that says why it came and where to choose
 * which emails arrive. The payment receipt and the critical-issue alert were
 * built first, in the same design (./payment-receipt-email, ./health-alert-email).
 *
 * A template reads what the notifying code stored in `metadata`, and falls
 * back to the notification's own title and body for anything it was not
 * given, so a notification stored in an older shape still renders. Everything
 * a person or an agent wrote (project names, case subjects, replies, error
 * messages, request targets) is escaped; nothing here trusts it as markup.
 */

import { PlatformNotificationType } from './platform'
import { backenlyMarkAttachment } from '@/lib/email/backenly-mark'
import { isCloudEdition } from '@/lib/edition/cloud-only'
import { planDisplayName } from '@/lib/entitlements/plan-names'
import {
  PLATFORM_REPLY_TO,
  actionsPart,
  article,
  code,
  emphasis,
  escapeHtml as escapeMailHtml,
  factsPart,
  formatDateTime,
  formatLongDate,
  formatPeriod,
  listPart,
  MAIL,
  meterPart,
  paragraphPart,
  quotePart,
  renderPlatformMail,
  safeUrl,
  validDate,
  type MailFact,
  type MailPart,
  type PlatformMail,
} from '@/lib/email/layout'
import { formatAmount, RECEIPT_REPLY_TO, renderPaymentReceiptEmail } from './payment-receipt-email'
import { HEALTH_ALERT_REPLY_TO, renderHealthAlertEmail, type HealthAlertIssue } from './health-alert-email'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://backenly.com'

/**
 * Escape text for an HTML email body. Project names and finding summaries are
 * written by users and their agents; interpolated raw, a project named
 * `<img src=x onerror=...>` would be markup in its owner's inbox.
 */
export function escapeHtml(text: unknown): string {
  return escapeMailHtml(text)
}

export interface NotificationEmailContent {
  subject: string
  html: string
  /** A plain-text part saying what the HTML does. */
  text?: string
  /** Where a reply lands, when it should reach a person. */
  replyTo?: string
  /** Images the HTML names by Content-ID. */
  attachments?: Array<ReturnType<typeof backenlyMarkAttachment>>
}

export function buildNotificationEmail(
  type: PlatformNotificationType,
  title: string,
  body: string,
  metadata: Record<string, any>
): NotificationEmailContent {
  switch (type) {
    case 'payment_success':
      return buildPaymentSuccessEmail(metadata)
    case 'health_alert':
      return buildHealthAlertEmail(title, metadata)
  }
  const cloud = isCloudEdition()
  const mail = renderNotificationMail(type, title, body, metadata ?? {}, { appUrl: APP_URL, cloud })
  // On Backenly Cloud a reply reaches the team, since the From address may be
  // a no-reply sender; a self-hosted install's mail names no reply.
  return { ...mail, ...(cloud ? { replyTo: PLATFORM_REPLY_TO } : {}), attachments: [backenlyMarkAttachment()] }
}

/** Where a notification's links point, and whether it speaks for Backenly the company. */
export interface NotificationOrigin {
  appUrl: string
  cloud: boolean
}

/**
 * The email of one notification, rendered. Pure: the same notification gives
 * the same message, so each can be previewed and tested without a database.
 * The receipt and the critical-issue alert have their own renderers.
 */
export function renderNotificationMail(
  type: PlatformNotificationType,
  title: string,
  body: string,
  metadata: Record<string, any>,
  origin: NotificationOrigin,
): PlatformMail {
  const n: Note = { title: str(title) ?? '', body: str(body) ?? '', meta: metadata ?? {}, ...origin, app: origin.appUrl.replace(/\/+$/, '') }
  switch (type) {
    case 'payment_failed':
      return paymentFailed(n)
    case 'credits_low':
      return creditsLow(n)
    case 'usage_limit':
      return usageLimit(n)
    case 'job_completed':
      return jobCompleted(n)
    case 'job_failed':
      return jobFailed(n)
    case 'deploy_complete':
      return deployComplete(n)
    case 'autonomous_action':
      return autonomousAction(n)
    case 'approval_requested':
      return approvalRequested(n)
    case 'support_update':
      return supportUpdate(n)
    case 'system':
      return systemNotice(n)
    default:
      return generic(n)
  }
}

// ─── Shared ───────────────────────────────────────────────────────────────────

interface Note extends NotificationOrigin {
  title: string
  body: string
  meta: Record<string, any>
  /** The origin without a trailing slash. */
  app: string
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}

const e = escapeMailHtml

/** "1 fix", "2 fixes". */
function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
}

/** Prose written with straight apostrophes ("You've"), set as the rest of the mail sets them. */
function curly(text: string): string {
  return text.replace(/(\w)'(\w)/g, '$1’$2')
}

function cap(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}

/** Machine output cut to a readable length. */
function clip(text: string, max: number): string {
  const flat = text.trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** A project's console pages. */
function projectUrl(n: Note, page = ''): string {
  const id = str(n.meta.projectId)
  return id ? `${n.app}/app/projects/${encodeURIComponent(id)}${page ? `/${page}` : ''}` : `${n.app}/app`
}

/** The project's name as stored, or null. platform.ts adds it before sending when only the id was stored. */
function projectName(n: Note): string | null {
  return str(n.meta.projectName)
}

/** A message's footer line for mail about one of the reader's projects. */
function projectReason(n: Note): { html: string; text: string } {
  const name = projectName(n)
  return {
    html: `You’re receiving this because you own ${name ? e(name) : 'this project'} on Backenly.`,
    text: `You’re receiving this because you own ${name ?? 'this project'} on Backenly.`,
  }
}

function reason(text: string): { html: string; text: string } {
  return { html: e(text), text }
}

/** A paragraph of help after the parts, as HTML and as text. */
function help(html: string, text: string): { html: string[]; text: string[] } {
  return { html: [html], text: [text] }
}

const REPLY_LINE = 'If something here looks wrong, reply to this email. It reaches the team that builds Backenly.'

/** One email of the frame, with the parts every notification shares. */
function mail(
  n: Note,
  m: {
    subject: string
    preheader: string
    headline: string
    lede: { html: string; text: string }
    parts: MailPart[]
    closing?: { html: string[]; text: string[]; signed?: boolean } | null
    reason: { html: string; text: string }
  },
): PlatformMail {
  return renderPlatformMail({ ...m, settings: true, appUrl: n.appUrl, cloud: n.cloud })
}

// ─── Billing ──────────────────────────────────────────────────────────────────

/**
 * The receipt (./payment-receipt-email), from what notifyPaymentSuccess
 * stored: the plan by its code, dates as ISO strings, and whatever the paid
 * invoice stated. Replies reach support, and the mark travels with the message.
 */
function buildPaymentSuccessEmail(metadata: Record<string, any>): NotificationEmailContent {
  const date = (v: unknown) => (typeof v === 'string' && v ? new Date(v) : null)
  const s = (v: unknown) => (typeof v === 'string' && v ? v : null)
  const receipt = renderPaymentReceiptEmail({
    plan: planDisplayName(s(metadata.planName) ?? 'BUILDER'),
    periodEnd: date(metadata.periodEnd),
    periodStart: date(metadata.periodStart),
    paidAt: date(metadata.paidAt),
    renewal: metadata.renewal === true,
    renews: metadata.renews !== false,
    interval: metadata.interval === 'monthly' || metadata.interval === 'annual' ? metadata.interval : null,
    amountPaid: typeof metadata.amountPaid === 'number' ? metadata.amountPaid : null,
    currency: s(metadata.currency),
    paymentMethod: s(metadata.paymentMethod),
    invoiceNumber: s(metadata.invoiceNumber),
    invoiceUrl: s(metadata.invoiceUrl),
    invoicePdfUrl: s(metadata.invoicePdfUrl),
    organization: s(metadata.organization),
    billingUrl: s(metadata.billingUrl),
    appUrl: APP_URL,
  })
  return { ...receipt, replyTo: RECEIPT_REPLY_TO, attachments: [backenlyMarkAttachment()] }
}

/** The plan as customers know it ("Pro"), from a code or a display name; null when not stored. */
function planName(n: Note): string | null {
  const plan = str(n.meta.planName) ?? str(n.meta.plan)
  return plan ? planDisplayName(plan) : null
}

function billingUrl(n: Note): string {
  return safeUrl(n.meta.billingUrl) ?? `${n.app}/app/billing`
}

/**
 * A payment failed. Cloud's billing webhook stores what it knows: the plan,
 * the organization, the amount when the invoice says it, and the end of the
 * grace it opened (lib/billing/grace.ts there), after which the account moves
 * to Free.
 */
function paymentFailed(n: Note): PlatformMail {
  const plan = planName(n)
  const org = str(n.meta.organization)
  const until = validDate(n.meta.graceUntil)
  const minor = num(n.meta.amount)
  const currency = str(n.meta.currency)
  const amount = minor !== null && currency ? formatAmount(minor, currency) : null
  const usage = n.meta.usage === true

  const what = usage
    ? `${amount ? `the ${amount} ` : 'the '}charge for usage beyond your plan`
    : `your ${plan ?? 'Backenly'} plan`
  const lede = (whatHtml: string) =>
    `We couldn’t collect the payment for ${whatHtml}. ` +
    (until
      ? `Your plan stays active until ${formatLongDate(until)} while you update your payment method.`
      : 'Update your payment method to keep your plan active.')

  const facts: MailFact[] = [
    { label: 'Plan', value: plan ?? '' },
    { label: 'Organization', value: org ?? '' },
    { label: usage ? 'Usage charge' : 'Amount due', value: amount ?? '' },
    { label: 'Active until', value: until ? formatLongDate(until) : '' },
  ]

  const after = until
    ? `If the payment still hasn’t gone through by ${formatLongDate(until)}, your account moves to the Free plan. Your projects stay, with the Free plan’s limits.`
    : 'If the payment doesn’t go through, your account moves to the Free plan. Your projects stay, with the Free plan’s limits.'
  const closing = n.cloud
    ? { html: [e(after), e('Questions about this payment? Reply to this email. It reaches the team that builds Backenly.')], text: [after, 'Questions about this payment? Reply to this email. It reaches the team that builds Backenly.'], signed: true }
    : { html: [e(after)], text: [after] }

  return mail(n, {
    subject: plan && !usage ? `Your payment for Backenly ${plan} didn’t go through` : 'Your Backenly payment didn’t go through',
    preheader: until
      ? `Update your payment method by ${formatLongDate(until)} to keep your plan.`
      : 'Update your payment method to keep your plan.',
    headline: 'Your payment didn’t go through.',
    lede: { html: lede(emphasis(e(what))), text: lede(what) },
    parts: [factsPart(facts), actionsPart({ label: 'Update payment method', href: billingUrl(n) })],
    closing,
    reason: reason('You’re receiving this because you pay for a Backenly plan.'),
  })
}

/**
 * A subscription was cancelled and runs to the end of what was paid, or it
 * has ended and the account is on Free. platform.ts stores which
 * (`metadata.notice`); a notice stored before it did is told apart by its date.
 */
function subscriptionNotice(n: Note, ended: boolean): PlatformMail {
  const plan = planName(n) ?? 'paid'
  const planWord = plan === 'paid' ? 'paid plan' : `${plan} plan`
  const org = str(n.meta.organization)
  const endsAt = validDate(n.meta.endsAt)
  const billing = billingUrl(n)

  if (ended) {
    const lede = (who: string) => `${who} is on the Free plan now. Your projects are all still there, with the Free plan’s limits.`
    const again = `Whenever you need ${plan === 'paid' ? 'a paid plan' : plan} again, subscribe from Billing.`
    return mail(n, {
      subject: `Your Backenly ${planWord} has ended`,
      preheader: 'Your account is on the Free plan now, and your projects are all still there.',
      headline: `Your ${planWord} has ended.`,
      lede: { html: lede(org ? emphasis(e(org)) : 'Your account'), text: lede(org ?? 'Your account') },
      parts: [actionsPart({ label: 'Open billing', href: billing })],
      closing: n.cloud
        ? { html: [e(again), e('If something made you leave, reply and tell us. It reaches the team that builds Backenly.')], text: [again, 'If something made you leave, reply and tell us. It reaches the team that builds Backenly.'], signed: true }
        : { html: [e(again)], text: [again] },
      reason: reason('You’re receiving this because you paid for a Backenly plan.'),
    })
  }

  const until = endsAt ? formatLongDate(endsAt) : null
  const lede = until
    ? `You’ve cancelled your ${planWord}. It stays active until ${until}, and then your account moves to the Free plan.`
    : `You’ve cancelled your ${planWord}. It stays active until the end of the period you’ve paid for, and then your account moves to the Free plan.`
  const keep = `Changed your mind? You can keep ${plan === 'paid' ? 'your plan' : plan} from Billing any time before ${until ?? 'it ends'}. Your projects stay either way.`
  return mail(n, {
    subject: until ? `Your Backenly ${planWord} ends on ${until}` : `Your Backenly ${planWord} is cancelled`,
    preheader: until ? `It stays active until ${until}. Your projects stay either way.` : 'It stays active until the end of the period you’ve paid for.',
    headline: `Your ${planWord} is cancelled.`,
    lede: { html: e(lede), text: lede },
    parts: [
      factsPart([
        { label: 'Plan', value: plan === 'paid' ? '' : plan },
        { label: 'Organization', value: org ?? '' },
        { label: 'Active until', value: until ?? '' },
      ]),
      actionsPart({ label: 'Open billing', href: billing }),
    ],
    closing: n.cloud
      ? { html: [e(keep), e('If something made you leave, reply and tell us. It reaches the team that builds Backenly.')], text: [keep, 'If something made you leave, reply and tell us. It reaches the team that builds Backenly.'], signed: true }
      : { html: [e(keep)], text: [keep] },
    reason: reason('You’re receiving this because you pay for a Backenly plan.'),
  })
}

/** AI credits for the month crossed 80% (checkAndNotifyCreditsLow). */
function creditsLow(n: Note): PlatformMail {
  const used = num(n.meta.used) ?? 0
  const limit = num(n.meta.limit) ?? 0
  const pct = num(n.meta.pct) ?? (limit > 0 ? Math.round((used / limit) * 100) : 0)
  const month = str(n.meta.month) ? formatPeriod(n.meta.month) : null
  const lede = 'When they run out, AI requests from your coding agents are refused until next month. Upgrade your plan to get more now.'
  return mail(n, {
    subject: `You’ve used ${pct}% of your Backenly AI credits${month ? ` for ${month}` : ''}`,
    preheader: `${used.toLocaleString('en-US')} of ${limit.toLocaleString('en-US')} AI credits used. Upgrade your plan or wait until next month to get more.`,
    headline: `You’ve used ${pct}% of your AI credits.`,
    lede: { html: e(lede), text: lede },
    parts: [
      meterPart({ label: 'AI credits', used: used.toLocaleString('en-US'), limit: limit.toLocaleString('en-US'), pct, note: month }),
      actionsPart({ label: 'View usage', href: `${n.app}/app/usage` }),
    ],
    reason: reason('You’re receiving this because you own this Backenly account.'),
  })
}

/** What each usage axis is called, as the Usage page names it. */
const USAGE_LABELS: Record<string, string> = {
  mau: 'Monthly active users',
  db_bytes: 'Database storage',
  file_bytes: 'File storage',
  fn_runs: 'Function runs',
  egress_bytes: 'Egress',
  spend: 'Spend limit',
  realtime_connections: 'Realtime connections',
}

/**
 * A usage quota or the spend limit crossed a threshold (lib/usage/alerts.ts,
 * which writes the title and body: they already say what happens next).
 */
function usageLimit(n: Note): PlatformMail {
  const axis = str(n.meta.axis) ?? ''
  const level = str(n.meta.level) ?? ''
  const used = num(n.meta.used) ?? 0
  const limit = num(n.meta.limit) ?? 0
  const pct = limit > 0 ? Math.round((used / limit) * 100) : 100
  const usedLabel = str(n.meta.usedLabel) ?? used.toLocaleString('en-US')
  const limitLabel = str(n.meta.limitLabel) ?? limit.toLocaleString('en-US')
  const period = str(n.meta.period) ? formatPeriod(n.meta.period) : null
  const warning = level === '50' || level === '80'
  const label = USAGE_LABELS[axis] ?? 'Usage'
  const verb = /s$/.test(label) && axis !== 'egress_bytes' ? 'are' : 'is'
  const headline = warning && axis !== 'spend' ? `${label} ${verb} at ${level}% of your plan.` : curly(n.title || 'You’ve reached a usage limit')
  const next = str(n.meta.next)
  const ledeText = warning && next ? `Nothing has changed yet. ${next}` : curly(n.body)
  const atLimit = level === '100' || level === 'cap'
  const money = axis === 'spend' || level === 'cap'
  const parts: MailPart[] = [
    meterPart({ label, used: usedLabel, limit: limitLabel, pct, note: period }),
    actionsPart(
      { label: 'View usage', href: `${n.app}/app/usage` },
      money || atLimit ? { label: 'Open billing', href: `${n.app}/app/billing` } : null,
    ),
  ]
  return mail(n, {
    subject: curly(n.title || headline),
    preheader: `${usedLabel} of ${limitLabel} used${period ? ` in ${period}` : ''}.`,
    headline: /[.!?]$/.test(headline) ? headline : `${headline}.`,
    lede: { html: e(ledeText), text: ledeText },
    parts,
    reason: str(n.meta.organization)
      ? {
          html: `You’re receiving this because you own ${e(n.meta.organization)} on Backenly. Usage is counted across all of its projects.`,
          text: `You’re receiving this because you own ${n.meta.organization} on Backenly. Usage is counted across all of its projects.`,
        }
      : reason('You’re receiving this because you own this Backenly account. Usage is counted across all of its projects.'),
  })
}

// ─── Backend activity ─────────────────────────────────────────────────────────

/** How a coding agent's parked call reads in a sentence, when platform.ts did not store it. */
const RESTORE_ASKS: Record<string, string> = {
  rollback_deploy: 'restore the backend to a published version',
  revert_schema_change: 'restore the state before a change',
}

/**
 * A coding agent parked a call that waits for a person (lib/mcp/approvals.ts).
 * Says what it asked, on which project, when it expires, and links to the
 * Review Queue where it is decided.
 */
function approvalRequested(n: Note): PlatformMail {
  const project = projectName(n) ?? /in "(.+)"$/.exec(n.title)?.[1] ?? null
  const tool = str(n.meta.tool)
  const target = str(n.meta.target)
  const expires = validDate(n.meta.expiresAt)
  const restore = tool ? RESTORE_ASKS[tool] : undefined
  const asked =
    str(n.meta.asked) ??
    (restore
      ? target ? target.charAt(0).toLowerCase() + target.slice(1) : restore
      : tool ? `run ${tool}${target ? ` on ${target}` : ''}` : null)
  const action = safeUrl(n.meta.actionUrl) ?? projectUrl(n, 'autonomy')

  const lede = (name: string | null) =>
    `Your coding agent asked for a change${name ? ` in ${name}` : ''} that needs your approval. Nothing runs until you approve it.`
  const request: MailFact | null = restore
    ? { label: 'Request', value: asked ? asked.charAt(0).toUpperCase() + asked.slice(1) : '' }
    : tool
      ? {
          label: 'Request',
          value: `${tool}${target ? ` on ${target}` : ''}`,
          html: `${code(tool, 13)}${target ? ` <span style="color:${MAIL.faint};">on</span> ${code(target, 13)}` : ''}`,
        }
      : null
  const facts: MailFact[] = [...(request ? [request] : []), { label: 'Expires', value: expires ? formatDateTime(expires) : '' }]
  const after = 'If nobody answers before it expires, nothing runs. Reject anything you didn’t expect.'

  return mail(n, {
    subject: project ? `Your agent needs your approval in ${project}` : 'Your agent needs your approval',
    preheader: asked ? `It asked to ${asked}. Nothing runs until you approve it.` : 'Nothing runs until you approve it.',
    headline: 'Your agent is waiting for your approval.',
    lede: { html: lede(project ? emphasis(e(project)) : null), text: lede(project) },
    parts: [factsPart(facts), actionsPart({ label: 'Review the request', href: action })],
    closing: help(e(after), after),
    reason: projectReason({ ...n, meta: { ...n.meta, projectName: project } }),
  })
}

/**
 * "While you were away": what Backenly applied on its own in a project, and
 * what it held for a person (lib/ai/background-agent.ts).
 */
function autonomousAction(n: Note): PlatformMail {
  const project = projectName(n) ?? /in "(.+)"$/.exec(n.title)?.[1] ?? null
  const applied: string[] = Array.isArray(n.meta.applied) ? n.meta.applied.filter((s: unknown) => typeof s === 'string' && s) : []
  const pending: string[] = Array.isArray(n.meta.pending) ? n.meta.pending.filter((s: unknown) => typeof s === 'string' && s) : []
  const appliedCount = num(n.meta.appliedCount) ?? applied.length
  const pendingCount = num(n.meta.pendingCount) ?? pending.length
  const action = projectUrl(n, 'autonomy')

  const headline =
    appliedCount && pendingCount
      ? `Backenly applied ${count(appliedCount, 'fix', 'fixes')}. ${count(pendingCount, 'change is', 'changes are')} waiting for you.`
      : appliedCount
        ? `Backenly applied ${count(appliedCount, 'fix', 'fixes')}.`
        : `${count(pendingCount, 'change is', 'changes are')} waiting for your review.`
  const lede = (name: string) =>
    `While you were away, Backenly checked ${name} and fixed what it could verify and undo.` +
    (pendingCount ? ` It held ${count(pendingCount, 'change', 'changes')} for you to review.` : '')

  const moreOf = (shown: number, total: number) => (total > shown ? `And ${total - shown} more on the Autonomy page.` : null)
  const parts: MailPart[] = []
  if (applied.length) parts.push(listPart(applied.slice(0, 5).map((t) => ({ title: t })), { title: 'Applied', more: moreOf(Math.min(5, applied.length), appliedCount) }))
  if (pending.length) parts.push(listPart(pending.slice(0, 5).map((t) => ({ title: t })), { title: 'Waiting for your review', top: applied.length ? 16 : 28, more: moreOf(Math.min(5, pending.length), pendingCount) }))
  if (!parts.length && n.body) parts.push(paragraphPart(e(n.body), n.body, { top: 20 }))
  parts.push(actionsPart({ label: pendingCount ? 'Review in Autonomy' : 'Open Autonomy', href: action }))

  const after = 'Every change Backenly makes is on the project’s history, and each one can be undone from there.'
  return mail(n, {
    subject: project
      ? pendingCount && appliedCount
        ? `${count(appliedCount, 'fix', 'fixes')} applied in ${project}, ${pendingCount} waiting for you`
        : appliedCount
          ? `Backenly applied ${count(appliedCount, 'fix', 'fixes')} in ${project}`
          : `${count(pendingCount, 'change', 'changes')} waiting for your review in ${project}`
      : headline,
    preheader: lede(project ?? 'your project'),
    headline,
    lede: { html: lede(project ? emphasis(e(project)) : 'your project'), text: lede(project ?? 'your project') },
    parts,
    closing: help(e(after), after),
    reason: projectReason({ ...n, meta: { ...n.meta, projectName: project } }),
  })
}

/**
 * A backend was restored to a published version (lib/deployment/rollback.ts
 * emits `deploy.complete` for a rollback and for marking a version current),
 * or, for a notification stored without a version, a deployment finished.
 */
function deployComplete(n: Note): PlatformMail {
  const project = projectName(n)
  const version = num(n.meta.version)
  const kind = str(n.meta.kind)
  const name = project ?? 'Your backend'
  if (version !== null && (kind === 'rollback' || kind === 'restore' || !kind)) {
    const lede = (p: string) =>
      `${p} now runs version ${version}. The restore is on the project’s history with everything it changed.`
    return mail(n, {
      subject: project ? `${project} was restored to version ${version}` : `Your backend was restored to version ${version}`,
      preheader: `It now runs version ${version}.`,
      headline: `Restored to version ${version}.`,
      lede: { html: lede(project ? emphasis(e(project)) : 'Your backend'), text: lede(name) },
      parts: [actionsPart({ label: 'View history', href: projectUrl(n, 'changes') })],
      closing: n.cloud ? help(e(REPLY_LINE), REPLY_LINE) : null,
      reason: projectReason(n),
    })
  }
  const url = safeUrl(n.meta.url)
  const lede = (p: string) => `${p} deployed successfully.${url ? ' Its API answers at the address below.' : ''}`
  return mail(n, {
    subject: project ? `${project} is deployed` : 'Your deployment finished',
    preheader: url ? `Its API answers at ${url}.` : 'The deployment finished.',
    headline: 'Your deployment finished.',
    lede: { html: lede(project ? emphasis(e(project)) : 'Your backend'), text: lede(name) },
    parts: [
      factsPart([{ label: 'API', value: url ?? '', mono: true }]),
      actionsPart({ label: 'Open project', href: projectUrl(n) }),
    ],
    reason: projectReason(n),
  })
}

/** A job's kind as a sentence says it: "generation", "export". */
function jobKind(n: Note): string {
  const type = str(n.meta.type)
  if (type) return type.replace(/[_-]+/g, ' ')
  return str(n.meta.table) ? 'generation' : 'background'
}

function jobFacts(n: Note, extra: MailFact[] = []): MailFact[] {
  return [
    { label: 'Table', value: str(n.meta.table) ?? '', mono: true },
    { label: 'Job', value: str(n.meta.jobId) ?? '', mono: true },
    ...extra,
  ]
}

/** A job finished: a generation row's status turned done, or a background job completed (lib/events/bus.ts). */
function jobCompleted(n: Note): PlatformMail {
  const project = projectName(n)
  const kind = jobKind(n)
  const output = safeUrl(n.meta.outputUrl)
  const lede = (p: string | null) =>
    `${p ? `${cap(article(kind))} ${kind} job in ${p}` : `${cap(article(kind))} ${kind} job in your project`} finished successfully.${output ? ' Its output is ready.' : ''}`
  return mail(n, {
    subject: project ? `${cap(article(kind))} ${kind} job finished in ${project}` : `Your ${kind} job finished`,
    preheader: output ? 'The output is ready.' : 'It finished successfully.',
    headline: 'Your job finished.',
    lede: { html: lede(project ? emphasis(e(project)) : null), text: lede(project) },
    parts: [
      factsPart(jobFacts(n)),
      actionsPart(output ? { label: 'View output', href: output } : { label: 'Open project', href: projectUrl(n) }, output ? { label: 'Open project', href: projectUrl(n) } : null),
    ],
    reason: projectReason(n),
  })
}

/**
 * A job failed: a generation row's status turned failed, a background job ran
 * out of retries, or one ran past its time limit (lib/events/bus.ts stores
 * which as `reason`; an older notification is told apart by its title).
 */
function jobFailed(n: Note): PlatformMail {
  const project = projectName(n)
  const kind = jobKind(n)
  const why = str(n.meta.reason) ?? (/timed out/i.test(n.title) ? 'timeout' : /permanently/i.test(n.title) ? 'dead_letter' : 'failed')
  const attempts = num(n.meta.attempts)
  const error = str(n.meta.errorMessage) ?? str(n.meta.error)
  const where = (p: string | null) => `${cap(article(kind))} ${kind} job in ${p ?? 'your project'}`
  const lede = (p: string | null) =>
    why === 'timeout'
      ? `${where(p)} ran past its time limit and was stopped.`
      : why === 'dead_letter'
        ? `${where(p)} failed${attempts ? ` ${count(attempts, 'time', 'times')}` : ''} and won’t be retried.`
        : `${where(p)} failed.`
  const parts: MailPart[] = [
    factsPart(jobFacts(n, [{ label: 'Last error', value: error ? clip(error, 300) : '', mono: true }])),
    actionsPart({ label: 'Open project', href: projectUrl(n) }),
  ]
  const after = 'The project’s logs show what led up to it.'
  return mail(n, {
    subject: project
      ? `${cap(article(kind))} ${kind} job ${why === 'timeout' ? 'timed out' : 'failed'} in ${project}`
      : `Your ${kind} job ${why === 'timeout' ? 'timed out' : 'failed'}`,
    preheader: lede(project),
    headline: why === 'timeout' ? 'A job timed out.' : 'A job failed.',
    lede: { html: lede(project ? emphasis(e(project)) : null), text: lede(project) },
    parts,
    closing: help(e(after), after),
    reason: projectReason(n),
  })
}

/** A webhook endpoint failed every retry and its event was moved to dead-letter (lib/events/bus.ts). */
function webhookFailing(n: Note): PlatformMail {
  const project = projectName(n)
  const target = str(n.meta.targetUrl)
  const attempts = num(n.meta.attempts)
  const error = str(n.meta.error) ?? str(n.meta.errorMessage) ?? /Last error: (.+?)\. Check/.exec(n.body)?.[1] ?? null
  const lede = (p: string | null, endpoint: string) =>
    `Backenly couldn’t deliver an event${p ? ` from ${p}` : ''} to ${endpoint}${attempts ? ` after ${count(attempts, 'attempt', 'attempts')}` : ''}, so it stopped retrying it.`
  const parts: MailPart[] = [
    factsPart([
      { label: 'Endpoint', value: target ?? '', mono: true },
      { label: 'Attempts', value: attempts ? String(attempts) : '' },
      { label: 'Last error', value: error ? clip(error, 300) : '', mono: true },
    ]),
    actionsPart({ label: 'Open webhooks', href: projectUrl(n, 'webhooks') }),
  ]
  const after =
    'Check that the endpoint is reachable and answers with a 2xx status. New events are still sent to it. ' +
    'You won’t get another email about this endpoint until a delivery to it succeeds.'
  return mail(n, {
    subject: project ? `Webhook deliveries are failing in ${project}` : 'Webhook deliveries are failing',
    preheader: lede(project, target ?? 'its endpoint'),
    headline: 'A webhook endpoint keeps failing.',
    lede: { html: lede(project ? emphasis(e(project)) : null, 'its endpoint'), text: lede(project, 'its endpoint') },
    parts,
    closing: help(e(after), after),
    reason: projectReason(n),
  })
}

// ─── Support ──────────────────────────────────────────────────────────────────

/** The team replied to a case or resolved it (lib/support/notify.ts). */
function supportUpdate(n: Note): PlatformMail {
  const caseNumber = num(n.meta.caseNumber)
  const caseRef = caseNumber ? `case #${caseNumber}` : 'your case'
  const subjectLine = str(n.meta.subject)
  const event = str(n.meta.event) ?? (/resolved/i.test(n.title) ? 'resolved' : 'replied')
  const ticketId = str(n.meta.ticketId)
  const caseUrl = ticketId ? `${n.app}/app/support/${encodeURIComponent(ticketId)}` : `${n.app}/app/support`
  const named = (ref: string, s: string | null) => (s ? `${ref}, “${s}”` : ref)
  const reasonLine = caseNumber
    ? `You’re receiving this because you opened case #${caseNumber} with Backenly Support.`
    : 'You’re receiving this because you opened a case with Backenly Support.'

  if (event === 'resolved') {
    const lede = (s: string) => `The team marked ${s} resolved.`
    const after = 'If the problem isn’t gone, reply on the case and it opens again.'
    return mail(n, {
      subject: caseNumber ? `Case #${caseNumber} is resolved${subjectLine ? `: ${subjectLine}` : ''}` : 'Your support case is resolved',
      preheader: 'If the problem isn’t gone, reply on the case and it opens again.',
      headline: 'Your support case is resolved.',
      lede: { html: lede(named(caseRef, subjectLine ? e(subjectLine) : null)), text: lede(named(caseRef, subjectLine)) },
      parts: [actionsPart({ label: 'View the case', href: caseUrl })],
      closing: { ...help(e(after), after), signed: true },
      reason: reason(reasonLine),
    })
  }

  const lede = (s: string) => `There’s a new reply on ${s}.`
  const after = 'Answer on the case page, so the whole conversation stays in one place.'
  return mail(n, {
    subject: caseNumber ? `New reply on case #${caseNumber}${subjectLine ? `: ${subjectLine}` : ''}` : 'New reply on your support case',
    preheader: n.body.slice(0, 140),
    headline: 'Backenly Support replied.',
    lede: { html: lede(named(caseRef, subjectLine ? e(subjectLine) : null)), text: lede(named(caseRef, subjectLine)) },
    parts: [
      ...(n.body ? [quotePart(n.body, { label: 'Backenly Support' })] : []),
      actionsPart({ label: 'View the case', href: caseUrl }),
    ],
    closing: help(e(after), after),
    reason: reason(reasonLine),
  })
}

// ─── Account notices ──────────────────────────────────────────────────────────

/**
 * `system` notifications: a subscription cancelled or ended, a webhook that
 * keeps failing, or an announcement. The notifying code stores which as
 * `metadata.notice`; older notifications are told apart by what they carry.
 */
function systemNotice(n: Note): PlatformMail {
  const notice = str(n.meta.notice)
  if (notice === 'webhook_failing' || (!notice && str(n.meta.webhookId))) return webhookFailing(n)
  if (notice === 'subscription_ended') return subscriptionNotice(n, true)
  if (notice === 'subscription_canceled' || (!notice && /^subscription cancel/i.test(n.title))) {
    return subscriptionNotice(n, false)
  }
  return generic(n)
}

/** Anything without a template of its own: the notification's words, and the console. */
function generic(n: Note): PlatformMail {
  const action = safeUrl(n.meta.actionUrl)
  const headline = n.title || 'An update from Backenly'
  return mail(n, {
    subject: headline,
    preheader: n.body.slice(0, 140),
    headline,
    lede: { html: e(n.body), text: n.body },
    parts: [actionsPart(action ? { label: 'Open in Backenly', href: action } : { label: 'Go to console', href: `${n.app}/app` })],
    closing: n.cloud ? help(`If you have a question about this, reply to this email. It reaches the team that builds Backenly.`, 'If you have a question about this, reply to this email. It reaches the team that builds Backenly.') : null,
    reason: reason('You’re receiving this because you have a Backenly account.'),
  })
}

// ─── Critical issues ──────────────────────────────────────────────────────────

/**
 * A confirmed critical in one of the recipient's backends
 * (./health-alert-email), from what notifyCritical stored: the issues as the
 * review queue folds them, each with why it waits for a person. Metadata
 * stored before it carried them still renders, from the summaries and the
 * project the title names. On Backenly Cloud replies reach support; a
 * self-hosted install's alert names no reply. The mark travels with the
 * message either way.
 */
function buildHealthAlertEmail(title: string, metadata: Record<string, any> = {}): NotificationEmailContent {
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null)
  const issues: HealthAlertIssue[] = Array.isArray(metadata.issues)
    ? metadata.issues
        .filter((i: any) => i && s(i.title))
        .map((i: any) => ({
          title: i.title,
          subjects: Array.isArray(i.subjects) ? i.subjects.filter((x: unknown) => typeof x === 'string') : [],
          findings: typeof i.findings === 'number' ? i.findings : 1,
          explanation: s(i.explanation),
        }))
    : (Array.isArray(metadata.summaries) ? metadata.summaries : []).filter(s).map((t: string) => ({ title: t }))
  const firstSeen = s(metadata.firstDetectedAt) ? new Date(metadata.firstDetectedAt) : null
  const cloud = isCloudEdition()
  const email = renderHealthAlertEmail({
    project: s(metadata.projectName) ?? /\bin "(.+)"$/.exec(title)?.[1] ?? null,
    issues,
    count: typeof metadata.count === 'number' ? metadata.count : issues.reduce((n, i) => n + (i.findings ?? 1), 0),
    firstSeen,
    actionUrl: s(metadata.actionUrl) ?? `${APP_URL}/app`,
    appUrl: APP_URL,
    cloud,
  })
  return { ...email, ...(cloud ? { replyTo: HEALTH_ALERT_REPLY_TO } : {}), attachments: [backenlyMarkAttachment()] }
}

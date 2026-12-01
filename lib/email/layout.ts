/**
 * The frame Backenly's platform email is drawn in, and the parts that go inside it.
 *
 * Every message Backenly sends to the people who use it (codes, invitations,
 * billing, usage, approvals, support, backend activity) is one of these: the
 * mark and the name, a headline and one lede, the message's own parts, a
 * closing where one helps, and a footer that says why it came. The receipt
 * (lib/notifications/payment-receipt-email.ts) and the critical-issue alert
 * (lib/notifications/health-alert-email.ts) were drawn first and this frame is
 * theirs, so a person reading any of Backenly's mail sees one product.
 *
 * ── How it is built ──────────────────────────────────────────────────────────
 *
 * The site's own design carried into a mail client: the landing page's
 * near-black ground, a white primary action, violet only for links in prose,
 * sentence case, no emoji, and severity said in words rather than in red or
 * amber. Built the way mail clients need it:
 *
 *   - tables and inline styles, because some clients drop a <style> block and
 *     Outlook for Windows lays mail out with Word;
 *   - one column, 600px at most, with padding that tightens on a phone;
 *   - buttons made of padded links, so they still work with images off;
 *   - the mark carried inside the message (./backenly-mark.ts), since
 *     backenly.com does not serve images to other origins;
 *   - colors declared dark (`color-scheme`), so Apple Mail shows them as
 *     designed instead of inverting them, and every word at 4.5:1 or better
 *     against its background;
 *   - a plain-text part that says everything the HTML does.
 *
 * A part is its HTML rows and its plain-text lines together, so the two
 * versions of a message are written once and cannot say different things.
 * Strings a part is given as `html` are trusted: the caller has escaped what
 * came from a person or an agent. Strings it is given as text it escapes.
 *
 * Pure: the same input gives the same message, so every email can be
 * previewed and tested without a database or a mail server.
 */
import { BACKENLY_MARK_CID } from './backenly-mark'

/** Where a reply lands on Backenly Cloud. The From address may be a no-reply sender. */
export const PLATFORM_REPLY_TO = 'Backenly <support@backenly.com>'

/**
 * The palette, from components/console/tokens.ts and the landing page, as the
 * receipt uses it. Solid hex throughout, because Outlook for Windows draws no
 * rgba().
 */
export const MAIL = {
  ground: '#08090a', // the landing page ground, the console's chrome
  panel: '#0e0f11', // a raised panel, like the landing's BentoCell
  edge: '#1c1d20', // a panel's outline and the section rules
  control: '#27272a', // a secondary button's outline, a meter's track (zinc-800)
  heading: '#fafafa', // zinc-50
  strong: '#e4e4e7', // zinc-200
  item: '#d4d4d8', // zinc-300, a meter's fill
  body: '#a1a1aa', // zinc-400, supporting copy
  faint: '#8b8b94', // text-faint, labels and meta
  link: '#a78bfa', // violet-400, links in prose
  action: '#fafafa', // the white primary action
  onAction: '#09090b',
} as const

/**
 * Geist where it is installed, the platform's own face everywhere else. Mail
 * clients do not load the site's web font, and loading one would hand the
 * reader's address and IP to a font host when they open the message.
 */
export const MAIL_SANS = "Geist,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"
/** Codes, table names and other identifiers are machine text, set in mono. */
export const MAIL_MONO = "'Geist Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace"

const C = MAIL
const SANS = MAIL_SANS
const MONO = MAIL_MONO

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * A link a message may print: http(s) only, with nothing in it that could
 * leave an attribute. Anything else is null, and the caller links elsewhere.
 */
export function safeUrl(url: unknown, opts: { httpsOnly?: boolean } = {}): string | null {
  if (typeof url !== 'string') return null
  const pattern = opts.httpsOnly ? /^https:\/\/[^\s"'<>]+$/ : /^https?:\/\/[^\s"'<>]+$/
  return pattern.test(url) ? url : null
}

/** One line of a subject: nothing typed can add a header line, and it stays short. */
export function oneLine(text: string, max = 140): string {
  const flat = String(text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

const LONG: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }

/** "December 2, 2026", in UTC: "12/2/2026" reads as a different day in most of the world. */
export function formatLongDate(date: Date): string {
  return date.toLocaleDateString('en-US', LONG)
}

/** "December 2, 2026 at 2:30 PM UTC". */
export function formatDateTime(date: Date): string {
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
  return `${formatLongDate(date)} at ${time} UTC`
}

/** "December 2026", from a usage period such as "2026-12". Anything else is returned as given. */
export function formatPeriod(period: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(period)
  if (!m) return period
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1))
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', timeZone: 'UTC' })
}

export function validDate(value: unknown): Date | null {
  const date = value instanceof Date ? value : typeof value === 'string' && value ? new Date(value) : null
  return date && !Number.isNaN(date.getTime()) ? date : null
}

/** A headline's last two words kept together, so a phone does not leave one alone on a line. */
export function noWidow(html: string): string {
  const at = html.lastIndexOf(' ')
  return at > 0 ? `${html.slice(0, at)}&nbsp;${html.slice(at + 1)}` : html
}

/** "a", "an": the article for a word, by its first letter. */
export function article(word: string): string {
  return /^[aeiou]/i.test(word) ? 'an' : 'a'
}

// ── Inline pieces ────────────────────────────────────────────────────────────

/** A run of text with its own font, as every run in mail has to carry. */
export function span(style: string, content: string): string {
  return `<span style="font-family:${SANS};${style}">${content}</span>`
}

/** Words in prose that carry the message, such as a project's name: brighter, not bolder. */
export function emphasis(html: string): string {
  return `<span style="color:${C.strong};">${html}</span>`
}

/** A link in prose. The label is trusted HTML. */
export function link(url: string, label: string): string {
  return `<a href="${escapeHtml(url)}" target="_blank" style="color:${C.link};text-decoration:none;font-weight:500;">${label}</a>`
}

/** An address named in prose, which stays plain rather than reading as a link. */
export function addressLink(email: string): string {
  return `<a href="mailto:${escapeHtml(email)}" style="color:inherit;text-decoration:none;">${escapeHtml(email)}</a>`
}

/** An identifier in a run of text, set as the console sets it. */
export function code(name: string, size = 14): string {
  return `<span style="font-family:${MONO};font-size:${size}px;color:${C.strong};">${escapeHtml(name)}</span>`
}

/**
 * Prose, escaped, with a short hyphenated word kept on one line: a phone
 * column broke "row-level" into "row-" and "level".
 */
function prose(text: string): string {
  return escapeHtml(text).replace(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+/g, (word) =>
    word.length <= 20 ? `<span style="white-space:nowrap;">${word}</span>` : word,
  )
}

/**
 * Text with its backtick spans set in mono, everything escaped. An unmatched
 * backtick is printed as written, as the console's TextWithCode does.
 */
export function withCode(text: string, codeSize = 14): string {
  const parts = text.split('`')
  if (parts.length % 2 === 0) return prose(text)
  return parts.map((part, i) => (i % 2 === 1 ? code(part, codeSize) : prose(part))).join('')
}

/** The same text for the plain-text part. */
export function plainCode(text: string): string {
  const parts = text.split('`')
  return parts.length % 2 === 0 ? text : parts.join('')
}

export function paragraph(content: string, opts: { size?: number; color?: string; top?: number } = {}): string {
  const size = opts.size ?? 15
  return `<p style="margin:${opts.top ?? 0}px 0 0;font-family:${SANS};font-size:${size}px;line-height:${size === 15 ? 24 : 21}px;letter-spacing:-0.006em;color:${opts.color ?? C.body};word-break:break-word;">${content}</p>`
}

// ── Parts ────────────────────────────────────────────────────────────────────

/** One section of a message: its HTML rows (`<tr>`) and its plain-text lines. */
export interface MailPart {
  html: string
  text: string[]
}

export interface MailAction {
  label: string
  href: string
}

function row(top: number, content: string): string {
  return `<tr><td class="px" style="padding:${top}px 40px 0;">${content}</td></tr>`
}

/** A raised panel holding rows of cells. */
function panel(top: number, rows: string): string {
  return row(
    top,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.panel}" style="background-color:${C.panel};border:1px solid ${C.edge};border-radius:12px;border-collapse:separate;">${rows}</table>`,
  )
}

/** A paragraph of its own. `html` is trusted; `text` is what the plain-text part says. */
export function paragraphPart(
  html: string,
  text: string,
  opts: { top?: number; size?: number; color?: string } = {},
): MailPart {
  return { html: row(opts.top ?? 24, paragraph(html, { size: opts.size, color: opts.color })), text: [text] }
}

/**
 * A button made of a padded link. Outlook for Windows ignores padding on a
 * link, so there its width and height come from the spacers instead.
 */
function button(action: MailAction, kind: 'primary' | 'secondary'): string {
  const primary = kind === 'primary'
  const fill = primary ? C.action : C.panel
  const ink = primary ? C.onAction : C.heading
  const outline = primary ? '' : `border:1px solid ${C.control};`
  const pad = primary ? '12px 22px' : '11px 18px'
  // Separate borders: a collapsed table draws a cell's outline square.
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;"><tr>` +
    `<td align="center" bgcolor="${fill}" style="border-radius:8px;background-color:${fill};${outline}">` +
    `<a href="${escapeHtml(action.href)}" target="_blank" style="display:inline-block;padding:${pad};font-family:${SANS};font-size:15px;line-height:20px;font-weight:600;letter-spacing:-0.01em;color:${ink};text-decoration:none;border-radius:8px;mso-padding-alt:0;white-space:nowrap;">` +
    `<!--[if mso]><i style="mso-font-width:150%;mso-text-raise:24pt" hidden>&emsp;</i><span style="mso-text-raise:12pt;"><![endif]-->` +
    escapeHtml(action.label) +
    `<!--[if mso]></span><i style="mso-font-width:150%;" hidden>&emsp;&#8203;</i><![endif]-->` +
    `</a></td></tr></table>`
  )
}

/**
 * The message's actions: a primary button and, optionally, a secondary one
 * beside it, which moves under it on the narrowest phones.
 */
export function actionsPart(primary: MailAction, secondary: MailAction | null = null, opts: { top?: number } = {}): MailPart {
  const second = secondary
    ? `<td class="act2" valign="top" style="padding:0 0 0 12px;">${button(secondary, 'secondary')}</td>`
    : ''
  return {
    html: row(
      opts.top ?? 28,
      `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>` +
        `<td class="act1" valign="top" style="padding:0;">${button(primary, 'primary')}</td>` +
        second +
        `</tr></table>`,
    ),
    text: [`${primary.label}: ${primary.href}`, ...(secondary ? [`${secondary.label}: ${secondary.href}`] : [])],
  }
}

/** One fact of a panel. `html`, when given, is the value already escaped; `mono` sets the value as an identifier. */
export interface MailFact {
  label: string
  value: string
  html?: string
  mono?: boolean
}

/**
 * A raised panel of facts, label beside value: what the message is about.
 * The label column narrows on a phone (`klabel`). An optional title names the
 * panel above its first fact.
 */
export function factsPart(facts: MailFact[], opts: { top?: number; title?: string } = {}): MailPart {
  const shown = facts.filter((f) => f.value || f.html)
  if (!shown.length) return { html: '', text: [] }
  const title = opts.title
    ? `<tr><td class="cell" colspan="2" style="padding:16px 20px 4px;"><p style="margin:0;font-family:${SANS};font-size:13px;line-height:20px;font-weight:500;color:${C.faint};">${escapeHtml(opts.title)}</p></td></tr>`
    : ''
  const cells = shown
    .map((fact, i) => {
      const first = i === 0
      const last = i === shown.length - 1
      const edge = first ? '' : `border-top:1px solid ${C.edge};`
      const vTop = first && !opts.title ? 16 : 10
      const vBottom = last ? 16 : 10
      const value =
        fact.html ??
        (fact.mono
          ? `<span style="font-family:${MONO};font-size:13px;line-height:21px;color:${C.strong};">${escapeHtml(fact.value)}</span>`
          : escapeHtml(fact.value))
      return (
        `<tr>` +
        `<td class="cell klabel" width="136" valign="top" style="width:136px;padding:${vTop}px 0 ${vBottom}px 20px;${edge}font-family:${SANS};font-size:14px;line-height:21px;color:${C.faint};">${escapeHtml(fact.label)}</td>` +
        `<td valign="top" style="padding:${vTop}px 20px ${vBottom}px 0;${edge}font-family:${SANS};font-size:14px;line-height:21px;color:${C.strong};word-break:break-word;font-variant-numeric:tabular-nums;">${value}</td>` +
        `</tr>`
      )
    })
    .join('')
  const width = Math.max(...shown.map((f) => f.label.length)) + 2
  return {
    html: panel(opts.top ?? 28, title + cells),
    text: [...(opts.title ? [opts.title] : []), ...shown.map((f) => `${(f.label + ':').padEnd(width)}${f.value}`)],
  }
}

/** A code the reader types back, alone in its panel and set in mono. */
export function codePart(value: string, opts: { top?: number } = {}): MailPart {
  return {
    html: panel(
      opts.top ?? 28,
      `<tr><td align="center" class="cell" style="padding:22px 20px;font-family:${MONO};font-size:32px;line-height:40px;font-weight:500;letter-spacing:0.28em;color:${C.heading};">${escapeHtml(value)}</td></tr>`,
    ),
    text: [`Your code: ${value}`],
  }
}

/**
 * How much of something is used: a label, "used of limit", and a bar. The
 * bar is one zinc whatever the level; the headline says how serious it is.
 */
export function meterPart(
  meter: { label: string; used: string; limit: string; pct: number; note?: string | null },
  opts: { top?: number } = {},
): MailPart {
  const pct = Math.max(0, Math.min(100, Math.round(meter.pct)))
  const figure = `${meter.used} of ${meter.limit}`
  // A cell at 0% or 100% width is drawn by no client the same way, so the bar
  // is one cell at either end.
  const bar =
    pct <= 0
      ? `<td height="6" bgcolor="${C.control}" style="height:6px;background-color:${C.control};border-radius:3px;font-size:0;line-height:0;">&nbsp;</td>`
      : pct >= 100
        ? `<td height="6" bgcolor="${C.item}" style="height:6px;background-color:${C.item};border-radius:3px;font-size:0;line-height:0;">&nbsp;</td>`
        : `<td width="${pct}%" height="6" bgcolor="${C.item}" style="width:${pct}%;height:6px;background-color:${C.item};border-radius:3px 0 0 3px;font-size:0;line-height:0;">&nbsp;</td>` +
          `<td height="6" bgcolor="${C.control}" style="height:6px;background-color:${C.control};border-radius:0 3px 3px 0;font-size:0;line-height:0;">&nbsp;</td>`
  const rows =
    `<tr><td class="cell" style="padding:16px 20px 0;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>` +
    `<td valign="bottom" style="padding:0;">${span(`font-size:14px;line-height:21px;color:${C.faint};`, escapeHtml(meter.label))}</td>` +
    `<td align="right" valign="bottom" style="padding:0 0 0 12px;">${span(`font-size:17px;line-height:24px;font-weight:600;letter-spacing:-0.01em;color:${C.heading};font-variant-numeric:tabular-nums;`, `${pct}%`)}</td>` +
    `</tr></table></td></tr>` +
    `<tr><td class="cell" style="padding:10px 20px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;"><tr>${bar}</tr></table></td></tr>` +
    `<tr><td class="cell" style="padding:10px 20px 16px;">${span(`font-size:14px;line-height:21px;color:${C.strong};font-variant-numeric:tabular-nums;`, escapeHtml(figure))}${meter.note ? span(`font-size:14px;line-height:21px;color:${C.faint};`, ` &middot; ${escapeHtml(meter.note)}`) : ''}</td></tr>`
  return {
    html: panel(opts.top ?? 28, rows),
    text: [`${meter.label}: ${figure} (${pct}%)${meter.note ? `, ${meter.note}` : ''}`],
  }
}

/** One row of a list panel. Backticks in the title and body mark identifiers. */
export interface MailItem {
  title: string
  body?: string | null
}

/**
 * A raised panel of rows, each a title over what it means, with a hairline
 * between them. An optional heading names the panel; `more` is a last, quieter
 * row for what the panel leaves out.
 */
export function listPart(items: MailItem[], opts: { top?: number; title?: string; more?: string | null } = {}): MailPart {
  const shown = items.filter((i) => i.title && i.title.trim())
  if (!shown.length && !opts.more) return { html: '', text: [] }
  const heading = opts.title
    ? `<tr><td class="cell" style="padding:16px 20px 0;"><p style="margin:0;font-family:${SANS};font-size:13px;line-height:20px;font-weight:500;color:${C.faint};">${escapeHtml(opts.title)}</p></td></tr>`
    : ''
  const rows = shown.map((item, i) => {
    // Under a heading the first row sits closer; every later row has a hairline above it.
    const pad = opts.title && i === 0 ? '10px 20px 16px' : '16px 20px 16px'
    return (
      `<tr><td class="cell" style="${i > 0 ? `border-top:1px solid ${C.edge};` : ''}padding:${pad};">` +
      `<p style="margin:0;font-family:${SANS};font-size:15px;line-height:22px;font-weight:500;letter-spacing:-0.01em;color:${C.heading};word-break:break-word;">${withCode(item.title, 14)}</p>` +
      (item.body ? paragraph(withCode(item.body, 13), { size: 14, top: 4 }) : '') +
      `</td></tr>`
    )
  })
  if (opts.more) {
    rows.push(
      `<tr><td class="cell" style="border-top:1px solid ${C.edge};padding:14px 20px 16px;">${paragraph(escapeHtml(opts.more), { size: 14, color: C.faint })}</td></tr>`,
    )
  }
  return {
    html: panel(opts.top ?? 28, heading + rows.join('')),
    text: [
      ...(opts.title ? [opts.title] : []),
      ...shown.flatMap((item) => [`- ${plainCode(item.title)}`, ...(item.body ? [`  ${plainCode(item.body)}`] : [])]),
      ...(opts.more ? [opts.more] : []),
    ],
  }
}

/**
 * Words someone else wrote, such as a reply from the team, in their own panel
 * with their line breaks kept. Escaped here.
 */
export function quotePart(text: string, opts: { top?: number; label?: string } = {}): MailPart {
  const label = opts.label
    ? `<p style="margin:0 0 8px;font-family:${SANS};font-size:13px;line-height:20px;font-weight:500;color:${C.faint};">${escapeHtml(opts.label)}</p>`
    : ''
  return {
    html: panel(
      opts.top ?? 28,
      `<tr><td class="cell" style="padding:16px 20px 18px;">${label}<p style="margin:0;font-family:${SANS};font-size:15px;line-height:24px;letter-spacing:-0.006em;color:${C.strong};white-space:pre-line;word-break:break-word;">${escapeHtml(text.trim())}</p></td></tr>`,
    ),
    text: [...(opts.label ? [opts.label] : []), ...text.trim().split(/\r?\n/).map((l) => `> ${l}`)],
  }
}

/** For a message whose action is a link: the link written out, for a client that will not follow the button. */
export function linkFallbackPart(url: string, opts: { top?: number } = {}): MailPart {
  return {
    html: row(
      opts.top ?? 20,
      paragraph(
        `If the button doesn’t work, paste this link into your browser:<br><a href="${escapeHtml(url)}" target="_blank" style="color:${C.body};text-decoration:underline;word-break:break-all;">${escapeHtml(url)}</a>`,
        { size: 13, color: C.faint },
      ),
    ),
    // The plain-text part already carries the link beside its action.
    text: [],
  }
}

// ── The frame ────────────────────────────────────────────────────────────────

/** A full-width hairline between sections. */
function rule(top: number): string {
  return `<tr><td class="px" style="padding:${top}px 40px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-top:1px solid ${C.edge};font-size:0;line-height:0;mso-line-height-rule:exactly;">&nbsp;</td></tr></table></td></tr>`
}

export interface PlatformMailInput {
  subject: string
  /** The line an inbox shows beside the subject. Plain text. */
  preheader: string
  /** Plain text: the frame escapes it. */
  headline: string
  lede: { html: string; text: string }
  parts: MailPart[]
  /**
   * Paragraphs after a rule, for help and what happens next, and whether the
   * team signs them. Left out, the message ends at its parts: a code is not a
   * letter.
   */
  closing?: { html: string[]; text: string[]; signed?: boolean } | null
  /** The footer's first line: why this message came. */
  reason: { html: string; text: string }
  /** Whether the footer links the notification settings, for mail a person can switch off there. */
  settings?: boolean
  /** Words after "Backenly" in the lockup, such as "for Startups". */
  program?: string | null
  /** The origin every Backenly link points at. */
  appUrl: string
  /**
   * True on Backenly Cloud, where the footer names the company and links its
   * policies. A self-hosted install sends this mail too, and its operator is
   * not Backenly.
   */
  cloud: boolean
}

export interface PlatformMail {
  subject: string
  html: string
  text: string
}

export function renderPlatformMail(input: PlatformMailInput): PlatformMail {
  const e = escapeHtml
  const app = input.appUrl.replace(/\/+$/, '')
  const href = {
    home: app,
    settings: `${app}/app/settings?tab=notifications`,
    privacy: `${app}/privacy`,
    terms: `${app}/terms`,
  }
  const subject = oneLine(input.subject, 160)
  const parts = input.parts.filter((p) => p.html || p.text.length)

  const footerLink = (url: string, label: string) =>
    `<a href="${e(url)}" target="_blank" style="color:${C.faint};text-decoration:underline;">${label}</a>`
  const settingsHtml = input.settings ? ` Choose which emails you get in ${footerLink(href.settings, 'notification settings')}.` : ''
  const settingsText = input.settings ? ` Choose which emails you get in notification settings: ${href.settings}` : ''

  const lockup =
    span(`font-size:17px;line-height:28px;font-weight:600;letter-spacing:-0.012em;color:${C.heading};`, 'Backenly') +
    (input.program
      ? span(`font-size:17px;line-height:28px;font-weight:400;letter-spacing:-0.012em;color:${C.body};`, `&nbsp;${e(input.program)}`)
      : '')

  const closing = input.closing
    ? `${rule(40)}
<tr><td class="px" style="padding:28px 40px 0;">
${input.closing.html.map((p, i) => paragraph(p, { top: i === 0 ? 0 : 12 })).join('\n')}
${input.closing.signed ? paragraph('The Backenly team', { top: 16, color: C.heading }) : ''}
</td></tr>
`
    : ''

  const html = `<!DOCTYPE html>
<html lang="en" dir="ltr" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<title>${e(subject)}</title>
<!--[if mso]>
<noscript><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
<style>td, th, p, a, span, h1, h2 { font-family: 'Segoe UI', Arial, sans-serif !important; }</style>
<![endif]-->
<style>
:root { color-scheme: dark; supported-color-schemes: dark; }
body { margin: 0; padding: 0; width: 100% !important; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
table { border-collapse: collapse; mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
img { border: 0; outline: none; text-decoration: none; -ms-interpolation-mode: bicubic; }
a[x-apple-data-detectors] { color: inherit !important; text-decoration: none !important; font-size: inherit !important; font-family: inherit !important; font-weight: inherit !important; line-height: inherit !important; }
@media only screen and (max-width: 620px) {
  .px { padding-left: 24px !important; padding-right: 24px !important; }
  .frame { padding-top: 32px !important; padding-bottom: 40px !important; }
  .h1 { font-size: 26px !important; line-height: 32px !important; }
  .cell { padding-left: 16px !important; padding-right: 16px !important; }
  .klabel { width: 112px !important; }
}
@media only screen and (max-width: 360px) {
  .act1, .act2 { display: block !important; }
  .act2 { padding: 12px 0 0 !important; }
}
</style>
</head>
<body style="margin:0;padding:0;width:100%;background-color:${C.ground};">
<div role="article" aria-roledescription="email" aria-label="${e(subject)}" lang="en" dir="ltr" style="background-color:${C.ground};">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${C.ground};opacity:0;">${e(input.preheader)}${'&#847;&zwnj;&nbsp;'.repeat(80)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.ground}" style="background-color:${C.ground};">
<tr><td align="center" class="frame" style="padding:48px 0 56px;">
<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;margin:0 auto;">

<tr><td class="px" style="padding:0 40px;">
<a href="${e(href.home)}" target="_blank" style="text-decoration:none;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td valign="middle" style="padding:0 10px 0 0;"><img src="cid:${BACKENLY_MARK_CID}" width="28" height="28" alt="" style="display:block;width:28px;height:28px;border:0;border-radius:7px;"></td>
<td valign="middle" style="padding:0;">${lockup}</td>
</tr></table>
</a>
</td></tr>

<tr><td class="px" style="padding:40px 40px 0;">
<h1 class="h1" style="margin:0;font-family:${SANS};font-size:30px;line-height:36px;font-weight:600;letter-spacing:-0.03em;color:${C.heading};">${noWidow(e(input.headline))}</h1>
${paragraph(input.lede.html, { top: 14 })}
</td></tr>

${parts.map((p) => p.html).join('\n')}

${closing}${rule(40)}
<tr><td class="px" style="padding:24px 40px 0;">
${paragraph(`${input.reason.html}${settingsHtml}`, { size: 13, color: C.faint })}
${input.cloud ? paragraph(`Backenly, Inc. &middot; ${footerLink(href.privacy, 'Privacy')} &middot; ${footerLink(href.terms, 'Terms')}`, { size: 13, color: C.faint, top: 8 }) : ''}
</td></tr>

</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</div>
</body>
</html>
`

  const blocks: string[][] = [[input.headline], [input.lede.text], ...parts.map((p) => p.text).filter((t) => t.length)]
  if (input.closing) {
    blocks.push(input.closing.text)
    if (input.closing.signed) blocks.push(['The Backenly team'])
  }
  const text = [
    blocks.map((b) => b.join('\n')).join('\n\n'),
    '',
    '--',
    `${input.reason.text}${settingsText}`,
    ...(input.cloud ? [`Backenly, Inc. · Privacy: ${href.privacy} · Terms: ${href.terms}`] : []),
    '',
  ].join('\n')

  return { subject, html, text }
}

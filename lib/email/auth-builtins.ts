/**
 * THE BUILT-IN AUTH EMAILS, WRITTEN ONCE
 * ======================================
 *
 * What a project's end users receive when nobody has written their own
 * verification, password reset or magic-link email. Two readers need the same
 * words:
 *
 *   - the send path (lib/services/end-user-auth-email.ts) builds each email
 *     with the real values for one send: the app's name, the address, the
 *     link and how long it lasts;
 *   - the Auth page's template editor starts from the built-in text, so a
 *     person changing one sentence edits Backenly's wording instead of facing
 *     an empty box (lib/email/project-templates.ts returns it as `builtIn`).
 *
 * Both call `builtInAuthEmail`. The editor's version is the same function given
 * the placeholders themselves (`{{appName}}` and the rest), so the two can
 * never say different things: rendering the template form with a send's values
 * gives that send's email (tests/unit/auth-email-builtins.spec.ts).
 *
 * Pure on purpose (no database, no mail transport), so the dashboard's read and
 * a unit test can import it without either.
 */

import type { TemplateKind, TemplateVariable } from './template-kinds'

export interface BuiltInAuthEmail {
  subject: string
  bodyHtml: string
}

/**
 * The values one send fills in. `expiry` is prose ("24 hours"), written by the
 * code that knows the lifetime. `code` is the sign-in code's own, and only its
 * email has one.
 */
export type AuthEmailValues = Record<Exclude<TemplateVariable, 'code'>, string> & { code?: string }

/** How long each kind's link lasts, as its email says it. A code's is the project's own, filled in per send. */
export const BUILT_IN_EXPIRY: Record<TemplateKind, string> = {
  verification: '24 hours',
  password_reset: '1 hour',
  magic_link: '15 minutes',
  email_code: '10 minutes',
}

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * The frame of every built-in: the app's own name over a white card, in the
 * neutral, light style most apps' mail has, since the reader is the app's user
 * and the app, not Backenly, is who they know. Tables and inline styles, so it
 * survives the mail clients that drop a <style> block, and a button made of a
 * padded link, so it still works with images off. Values are only ever placed
 * through `esc`, which is what makes rendering the editor's template with a
 * send's values give that send's email.
 */
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"

function shell(appName: string, heading: string, body: string, ctaText: string, ctaUrl: string, footer: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f4f5" style="background-color:#f4f4f5;">
<tr><td align="center" style="padding:40px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="max-width:520px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:12px;border-collapse:separate;">
<tr><td style="padding:36px 36px 32px;font-family:${FONT};">
<p style="margin:0;font-family:${FONT};font-size:15px;line-height:22px;font-weight:600;color:#09090b;">${esc(appName)}</p>
<h1 style="margin:28px 0 0;font-family:${FONT};font-size:22px;line-height:30px;font-weight:600;letter-spacing:-0.01em;color:#09090b;">${heading}</h1>
<p style="margin:12px 0 0;font-family:${FONT};font-size:15px;line-height:24px;color:#52525b;">${body}</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 0;border-collapse:separate;"><tr>
<td align="center" bgcolor="#18181b" style="border-radius:8px;background-color:#18181b;"><a href="${esc(ctaUrl)}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">${ctaText}</a></td>
</tr></table>
<p style="margin:28px 0 0;padding:20px 0 0;border-top:1px solid #e4e4e7;font-family:${FONT};font-size:13px;line-height:20px;color:#71717a;">${footer}</p>
<p style="margin:12px 0 0;font-family:${FONT};font-size:13px;line-height:20px;color:#71717a;">If the button doesn’t work, paste this link into your browser:<br><a href="${esc(ctaUrl)}" target="_blank" style="color:#52525b;text-decoration:underline;word-break:break-all;">${esc(ctaUrl)}</a></p>
</td></tr>
</table>
</td></tr>
</table>`
}

/**
 * The frame of the code email: the code first, large, where a person reading
 * on their phone sees it at once, and the link after it, for whoever reads on
 * the device they sign in on. With no link to give (a preview branch's code),
 * the button and its fallback line are left out.
 */
function codeShell(appName: string, code: string, body: string, phoneNote: string, ctaUrl: string, footer: string): string {
  const link = ctaUrl
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 0;border-collapse:separate;"><tr>
<td align="center" bgcolor="#18181b" style="border-radius:8px;background-color:#18181b;"><a href="${esc(ctaUrl)}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">Sign in in this browser</a></td>
</tr></table>`
    : ''
  const fallback = ctaUrl
    ? `<p style="margin:12px 0 0;font-family:${FONT};font-size:13px;line-height:20px;color:#71717a;">If the button doesn’t work, paste this link into your browser:<br><a href="${esc(ctaUrl)}" target="_blank" style="color:#52525b;text-decoration:underline;word-break:break-all;">${esc(ctaUrl)}</a></p>`
    : ''
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f4f5" style="background-color:#f4f4f5;">
<tr><td align="center" style="padding:40px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="max-width:520px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:12px;border-collapse:separate;">
<tr><td style="padding:36px 36px 32px;font-family:${FONT};">
<p style="margin:0;font-family:${FONT};font-size:15px;line-height:22px;font-weight:600;color:#09090b;">${esc(appName)}</p>
<h1 style="margin:28px 0 0;font-family:${FONT};font-size:22px;line-height:30px;font-weight:600;letter-spacing:-0.01em;color:#09090b;">Your sign-in code</h1>
<p style="margin:16px 0 0;font-family:'SFMono-Regular',Menlo,Consolas,monospace;font-size:34px;line-height:42px;font-weight:700;letter-spacing:0.18em;color:#09090b;">${esc(code)}</p>
<p style="margin:16px 0 0;font-family:${FONT};font-size:15px;line-height:24px;color:#52525b;">${body}</p>
<p style="margin:12px 0 0;font-family:${FONT};font-size:15px;line-height:24px;color:#52525b;">${phoneNote}</p>
${link}
<p style="margin:28px 0 0;padding:20px 0 0;border-top:1px solid #e4e4e7;font-family:${FONT};font-size:13px;line-height:20px;color:#71717a;">${footer}</p>
${fallback}
</td></tr>
</table>
</td></tr>
</table>`
}

/** One kind's built-in subject and body, for these values. */
export function builtInAuthEmail(kind: TemplateKind, v: AuthEmailValues): BuiltInAuthEmail {
  const strong = (text: string) => `<strong style="font-weight:600;color:#18181b;">${esc(text)}</strong>`
  switch (kind) {
    case 'verification':
      return {
        subject: `Verify your ${v.appName} email`,
        bodyHtml: shell(
          v.appName,
          'Verify your email',
          `Confirm ${strong(v.email)} to finish setting up your ${esc(v.appName)} account. The link expires in ${strong(v.expiry)}.`,
          'Verify email',
          v.ctaUrl,
          `If you didn’t create a ${esc(v.appName)} account, you can ignore this email.`,
        ),
      }
    case 'magic_link':
      return {
        subject: `Sign in to ${v.appName}`,
        bodyHtml: shell(
          v.appName,
          `Sign in to ${esc(v.appName)}`,
          `Use the button below to sign in as ${strong(v.email)}. The link works once and expires in ${strong(v.expiry)}.`,
          'Sign in',
          v.ctaUrl,
          `If you didn’t ask for this link, you can ignore this email. Nobody can sign in without it.`,
        ),
      }
    case 'password_reset':
      return {
        subject: `Reset your ${v.appName} password`,
        bodyHtml: shell(
          v.appName,
          'Reset your password',
          `Someone asked to reset the password for your ${esc(v.appName)} account, ${strong(v.email)}. Use the button below to choose a new one. The link expires in ${strong(v.expiry)}.`,
          'Reset password',
          v.ctaUrl,
          `If you didn’t ask to reset your password, you can ignore this email. Your password won’t change.`,
        ),
      }
    case 'email_code': {
      const code = v.code ?? ''
      return {
        subject: `${code} is your ${v.appName} sign-in code`,
        bodyHtml: codeShell(
          v.appName,
          code,
          `Type this code in ${esc(v.appName)} to sign in as ${strong(v.email)}. It works once and expires in ${strong(v.expiry)}.`,
          v.ctaUrl
            ? `On your phone? Go back to the ${esc(v.appName)} app and type the code there. The button below signs you in in this browser instead.`
            : `On your phone? Go back to the ${esc(v.appName)} app and type the code there.`,
          v.ctaUrl,
          `If you didn’t ask for this code, you can ignore this email. Nobody can sign in without it.`,
        ),
      }
    }
  }
}

/**
 * The built-in as a template: the same words with the placeholders in place of
 * the values, which is what the Auth page's editor starts from. It passes
 * `validateTemplate`, so saving it unchanged is always accepted.
 */
export function builtInAuthTemplate(kind: TemplateKind): BuiltInAuthEmail {
  return builtInAuthEmail(kind, {
    appName: '{{appName}}',
    email: '{{email}}',
    ctaUrl: '{{ctaUrl}}',
    expiry: '{{expiry}}',
    ...(kind === 'email_code' ? { code: '{{code}}' } : {}),
  })
}

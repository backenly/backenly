/**
 * Backenly's platform email, drawn in one frame (lib/email/layout.ts).
 *
 * Every account email and every notification email used to have its own
 * dark rounded box, gradient buttons and emoji. They now share the frame the
 * receipt and the critical-issue alert were built in. These tests hold what a
 * reader relies on: the code or the action is there in both parts, what a
 * person or an agent wrote is escaped, the mark travels with the message, the
 * footer names the company only on Backenly Cloud, and the emails that said
 * the wrong thing say the right one:
 *
 *   - the account-locked button opened /auth/unlock-account, which does not
 *     exist; it is now a password reset, which unlocks the account at once;
 *   - a restore was announced as "Deployment complete";
 *   - a plan that had ended was said to stay active;
 *   - an invitation said "as a admin".
 */
import { BACKENLY_MARK_CID } from '@/lib/email/backenly-mark'
import { oneLine, renderPlatformMail, safeUrl, paragraphPart } from '@/lib/email/layout'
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
import { buildNotificationEmail, renderNotificationMail } from '@/lib/notifications/email-templates'
import type { PlatformNotificationType } from '@/lib/notifications/platform'

const EMOJI = new RegExp('\\p{Extended_Pictographic}', 'u')
const APP = 'https://backenly.com'
const CLOUD = { appUrl: APP, cloud: true }
const SELF = { appUrl: 'https://backend.example.org', cloud: false }
const PROJECT_ID = 'p1'

/** What a reader sees: the text between tags. */
function visible(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
}

/** Every href in the HTML, as written. */
function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'))
}

function expectFrame(mail: { subject: string; html: string; text: string }) {
  expect(mail.subject).not.toMatch(/[\r\n]/)
  expect(mail.subject).not.toMatch(EMOJI)
  expect(visible(mail.html)).not.toMatch(EMOJI)
  expect(mail.html).toContain(`cid:${BACKENLY_MARK_CID}`)
  expect(mail.html).not.toContain('linear-gradient')
  expect(mail.html).not.toContain('#0A0E1A')
  expect(mail.text.length).toBeGreaterThan(40)
}

describe('the frame', () => {
  it('keeps a subject on one line and short', () => {
    expect(oneLine('Acme\r\nBcc: x@example.com')).toBe('Acme Bcc: x@example.com')
    expect(oneLine('x'.repeat(300), 20)).toHaveLength(20)
  })

  it('prints only http(s) links', () => {
    expect(safeUrl('https://backenly.com/app')).toBe('https://backenly.com/app')
    expect(safeUrl('javascript:alert(1)')).toBeNull()
    expect(safeUrl('https://x.test/"onmouseover="a')).toBeNull()
    expect(safeUrl('http://x.test', { httpsOnly: true })).toBeNull()
  })

  it('names the company and its policies only on Backenly Cloud, and links settings only when asked', () => {
    const input = {
      subject: 'S',
      preheader: 'P',
      headline: 'H',
      lede: { html: 'L', text: 'L' },
      parts: [paragraphPart('Body', 'Body')],
      reason: { html: 'Because.', text: 'Because.' },
    }
    const cloud = renderPlatformMail({ ...input, settings: true, appUrl: APP, cloud: true })
    const self = renderPlatformMail({ ...input, appUrl: SELF.appUrl, cloud: false })
    expect(visible(cloud.html)).toContain('Backenly, Inc.')
    expect(cloud.text).toContain('Backenly, Inc.')
    expect(cloud.html).toContain(`${APP}/app/settings?tab=notifications`)
    expect(visible(self.html)).not.toContain('Backenly, Inc.')
    expect(self.text).not.toContain('Backenly, Inc.')
    expect(self.html).not.toContain('tab=notifications')
    expect(self.html).toContain(`href="${SELF.appUrl}"`)
  })
})

describe('account and sign-in mail', () => {
  const code = { email: 'maya@orbitlabs.dev', code: '482913', minutes: 10, ...CLOUD }

  it.each([
    ['signup', renderSignupCodeEmail(code), 'is your Backenly verification code'],
    ['password reset', renderPasswordResetCodeEmail(code), 'is your Backenly password reset code'],
    ['spend limit', renderSpendLimitCodeEmail({ ...code, newLimit: '$200', payment: '$150.00' }), 'confirms your new Backenly spend limit'],
    ['startup application', renderStartupApplicationCodeEmail({ ...code, companyName: 'Orbit Labs' }), 'confirms your Backenly for Startups application'],
  ])('puts the %s code in the subject, the panel and the text', (_name, mail, subject) => {
    expectFrame(mail)
    expect(mail.subject).toBe(`482913 ${subject}`)
    expect(visible(mail.html)).toContain('482913')
    expect(mail.text).toContain('Your code: 482913')
    expect(mail.text).toContain('10 minutes')
  })

  it('states the spend limit payment and where it goes', () => {
    const mail = renderSpendLimitCodeEmail({ ...code, newLimit: '$200', payment: '$150.00' })
    expect(visible(mail.html)).toContain('$200 a month')
    expect(visible(mail.html)).toContain('$150.00 by card')
    expect(visible(mail.html)).toContain('prepaid usage balance')
    expect(visible(renderSpendLimitCodeEmail({ ...code, newLimit: '$200' }).html)).not.toContain('You pay next')
  })

  it('escapes the startup name and speaks for Backenly for Startups', () => {
    const mail = renderStartupApplicationCodeEmail({ ...code, companyName: '<img src=x onerror=alert(1)>' })
    expect(mail.html).not.toContain('<img src=x')
    expect(mail.html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(visible(mail.html)).toContain('Backenly for Startups')
  })

  it('locks with a password reset, never the unlock page that does not exist', () => {
    const mail = renderAccountLockedEmail({ email: 'a+b@orbitlabs.dev', lockedUntil: new Date('2026-12-02T10:00:00Z'), ...CLOUD })
    expectFrame(mail)
    expect(mail.html).not.toContain('unlock-account')
    expect(hrefs(mail.html)).toContain(`${APP}/auth/forgot-password?email=a%2Bb%40orbitlabs.dev`)
    expect(visible(mail.html)).toContain('December 2, 2026 at 10:00 AM UTC')
    expect(mail.text).toContain('Reset password: ')
  })

  it('offers sign-in and a reset when the address already has an account', () => {
    const mail = renderAccountExistsEmail({ email: 'maya@orbitlabs.dev', ...CLOUD })
    expectFrame(mail)
    expect(hrefs(mail.html)).toEqual(expect.arrayContaining([`${APP}/auth/login`, `${APP}/auth/forgot-password?email=maya%40orbitlabs.dev`]))
  })

  it('writes the verification link out beside its button', () => {
    const url = `${APP}/auth/verify-email?token=abc&x=1`
    const mail = renderVerificationEmail({ email: 'maya@orbitlabs.dev', verifyUrl: url, ...CLOUD })
    expectFrame(mail)
    expect(hrefs(mail.html).filter((h) => h === url)).toHaveLength(2)
    expect(mail.text).toContain(`Verify email: ${url}`)
    expect(visible(mail.html)).toContain('24 hours')
  })

  describe('an invitation', () => {
    const base = { email: 'priya@orbitlabs.dev', inviterName: 'Maya Chen', orgName: 'Orbit Labs', acceptUrl: `${APP}/app/invite?token=t`, ...CLOUD }

    it('says the role with its article', () => {
      expect(visible(renderOrgInviteEmail({ ...base, role: 'ADMIN' }).html)).toContain('as an admin')
      expect(visible(renderOrgInviteEmail({ ...base, role: 'DEVELOPER' }).html)).toContain('as a developer')
      expect(visible(renderOrgInviteEmail({ ...base, role: 'VIEWER' }).html)).toContain('as a viewer')
    })

    it('says when it expires, by date when known', () => {
      const dated = renderOrgInviteEmail({ ...base, role: 'DEVELOPER', expiresAt: new Date('2026-12-16T09:30:00Z') })
      expect(dated.text).toContain('expires on December 16, 2026')
      expect(renderOrgInviteEmail({ ...base, role: 'DEVELOPER' }).text).toContain('expires in 14 days')
    })

    it('escapes names people typed, and keeps them out of the headers', () => {
      const mail = renderOrgInviteEmail({ ...base, role: 'ADMIN', inviterName: '<b>Eve</b>', orgName: 'Acme\r\nBcc: x@example.com' })
      expectFrame(mail)
      expect(mail.html).not.toContain('<b>Eve</b>')
      expect(mail.html).toContain('&lt;b&gt;Eve&lt;/b&gt;')
      expect(mail.subject).toBe('<b>Eve</b> invited you to Acme Bcc: x@example.com on Backenly')
    })
  })
})

describe('notification mail', () => {
  const render = (type: PlatformNotificationType, title: string, body: string, meta: Record<string, any>, origin = CLOUD) =>
    renderNotificationMail(type, title, body, meta, origin)

  const all: Array<[PlatformNotificationType, string, string, Record<string, any>]> = [
    ['payment_failed', 'Payment failed', 'x', { graceUntil: '2026-12-09T09:30:00.000Z', planName: 'BUILDER' }],
    ['credits_low', 'AI credits running low', 'x', { used: 82, limit: 100, pct: 82, month: '2026-12' }],
    ['usage_limit', "You've used 80% of your included database storage", 'x', { axis: 'db_bytes', level: '80', used: 4, limit: 5, period: '2026-12' }],
    ['job_completed', 'Generation job completed', 'x', { projectId: PROJECT_ID, projectName: 'shop', table: 'renders', jobId: '1' }],
    ['job_failed', 'Background job timed out', 'x', { projectId: PROJECT_ID, projectName: 'shop', jobId: 'j', type: 'export' }],
    ['deploy_complete', 'Backend restored', 'x', { projectId: PROJECT_ID, projectName: 'shop', kind: 'rollback', version: 3 }],
    ['autonomous_action', 'While you were away', 'x', { projectId: PROJECT_ID, projectName: 'shop', appliedCount: 1, pendingCount: 0, applied: ['Added an index'] }],
    ['approval_requested', 'Waiting', 'x', { projectId: PROJECT_ID, projectName: 'shop', tool: 'drop_column', target: 'orders.sku', expiresAt: '2026-12-03T09:30:00.000Z' }],
    ['support_update', 'Backenly Support replied to your case', 'Thanks.', { ticketId: 't1', caseNumber: 1042, subject: 'Help' }],
    ['system', 'Scheduled maintenance', 'On Sunday.', {}],
  ]

  it.each(all)('draws %s in the frame, with no emoji and a plain-text part', (type, title, body, meta) => {
    expectFrame(render(type, title, body, meta))
  })

  it('names the plan, the organization and the end of the grace when a payment fails', () => {
    const mail = render('payment_failed', 'Payment failed', 'x', {
      graceUntil: '2026-12-09T09:30:00.000Z',
      planName: 'BUILDER',
      organization: 'Orbit Labs',
      billingUrl: `${APP}/app/org/o1/billing`,
    })
    expect(mail.subject).toBe('Your payment for Backenly Pro didn’t go through')
    expect(visible(mail.html)).toContain('Orbit Labs')
    expect(visible(mail.html)).toContain('December 9, 2026')
    expect(mail.text).toContain(`Update payment method: ${APP}/app/org/o1/billing`)
    const usage = render('payment_failed', 'Payment failed', 'x', { usage: true, amount: 1240, currency: 'usd' })
    expect(visible(usage.html)).toContain('$12.40')
    expect(visible(usage.html)).toContain('usage beyond your plan')
  })

  it('tells a cancelled plan from an ended one', () => {
    const cancelled = render('system', 'Subscription cancelled', 'x', { notice: 'subscription_canceled', endsAt: '2026-12-28T00:00:00.000Z', planName: 'BUILDER' })
    expect(cancelled.subject).toBe('Your Backenly Pro plan ends on December 28, 2026')
    const ended = render('system', 'Subscription ended', 'x', { notice: 'subscription_ended', planName: 'BUILDER', organization: 'Orbit Labs' })
    expect(ended.subject).toBe('Your Backenly Pro plan has ended')
    expect(visible(ended.html)).toContain('Orbit Labs is on the Free plan now')
    expect(visible(ended.html)).not.toMatch(/stays active/)
    // Stored before the notice said which: told apart by the title.
    expect(render('system', 'Subscription cancelled', 'x', {}).subject).toBe('Your Backenly paid plan is cancelled')
  })

  it('announces a restore as a restore, by the project’s name', () => {
    const mail = render('deploy_complete', 'Backend restored', 'x', { projectId: PROJECT_ID, projectName: 'storefront-api', kind: 'rollback', version: 3 })
    expect(mail.subject).toBe('storefront-api was restored to version 3')
    expect(visible(mail.html)).not.toMatch(/Deployment complete/)
    expect(mail.text).toContain(`View history: ${APP}/app/projects/${PROJECT_ID}/changes`)
  })

  it('heads a usage warning with the level and says what the limit does', () => {
    const mail = render('usage_limit', "You've used 80% of your included database storage", "You've used 4.02 GB of the 5.00 GB included in December 2026.", {
      axis: 'db_bytes', level: '80', used: 4, limit: 5, usedLabel: '4.02 GB', limitLabel: '5.00 GB', period: '2026-12',
      next: 'When you reach it, schema changes are paused.', organization: 'Orbit Labs',
    })
    expect(visible(mail.html)).toContain('Database storage is at 80% of your plan.')
    expect(visible(mail.html)).toContain('Nothing has changed yet. When you reach it, schema changes are paused.')
    expect(visible(mail.html)).toContain('4.02 GB of 5.00 GB')
    expect(visible(mail.html)).toContain('you own Orbit Labs on Backenly')
    expect(mail.subject).toBe('You’ve used 80% of your included database storage')
  })

  it('sets the agent’s request as identifiers and escapes what the agent named', () => {
    const mail = render('approval_requested', 'x', 'x', {
      projectId: PROJECT_ID, projectName: 'shop', tool: 'drop_column', target: '<script>orders</script>',
      expiresAt: '2026-12-03T09:30:00.000Z', actionUrl: `${APP}/app/projects/${PROJECT_ID}/autonomy`,
    })
    expect(mail.html).not.toContain('<script>')
    expect(mail.html).toContain('&lt;script&gt;orders&lt;/script&gt;')
    expect(visible(mail.html)).toContain('December 3, 2026 at 9:30 AM UTC')
    expect(mail.text).toContain(`Review the request: ${APP}/app/projects/${PROJECT_ID}/autonomy`)
  })

  it('quotes a support reply whole and tells a reply from a resolution', () => {
    const reply = render('support_update', 'Backenly Support replied to your case', 'Line one.\n\nLine <two>.', { ticketId: 't1', caseNumber: 1042, subject: 'Webhooks', event: 'replied' })
    expect(reply.subject).toBe('New reply on case #1042: Webhooks')
    expect(reply.html).toContain('Line &lt;two&gt;.')
    expect(reply.text).toContain('> Line one.')
    const resolved = render('support_update', 'Your support case was resolved', 'x', { ticketId: 't1', caseNumber: 1042, subject: 'Webhooks', event: 'resolved' })
    expect(resolved.subject).toBe('Case #1042 is resolved: Webhooks')
    expect(visible(resolved.html)).toContain('it opens again')
  })

  it('says which job failed and how', () => {
    const mail = render('job_failed', 'Background job permanently failed', 'x', {
      projectId: PROJECT_ID, projectName: 'shop', jobId: 'job_1', type: 'export', attempts: 5, reason: 'dead_letter', errorMessage: 'connect ETIMEDOUT',
    })
    expect(mail.subject).toBe('An export job failed in shop')
    expect(visible(mail.html)).toContain('failed 5 times and won’t be retried')
    expect(visible(mail.html)).toContain('connect ETIMEDOUT')
  })

  it('tells webhook failures apart from other notices, old and new', () => {
    const meta = { webhookId: 'w1', targetUrl: 'https://hooks.example.com/x', attempts: 8, projectId: PROJECT_ID, projectName: 'shop' }
    expect(render('system', 'Webhook endpoint persistently failing', 'x', meta).subject).toBe('Webhook deliveries are failing in shop')
    expect(render('system', 'x', 'x', { ...meta, notice: 'webhook_failing', error: 'HTTP 502' }).text).toContain('HTTP 502')
  })

  it('leaves the company out of a self-hosted install’s mail', () => {
    const mail = render('job_completed', 'Generation job completed', 'x', { projectId: PROJECT_ID, table: 'renders', jobId: '1' }, SELF)
    expect(visible(mail.html)).not.toContain('Backenly, Inc.')
    expect(visible(mail.html)).not.toMatch(/reply to this email/i)
    expect(mail.text).toContain(`${SELF.appUrl}/app/projects/${PROJECT_ID}`)
  })
})

describe('buildNotificationEmail', () => {
  const edition = process.env.BACKENLY_EDITION
  afterEach(() => {
    if (edition === undefined) delete process.env.BACKENLY_EDITION
    else process.env.BACKENLY_EDITION = edition
  })

  it('carries the mark, and a reply-to only on Backenly Cloud', () => {
    delete process.env.BACKENLY_EDITION
    const self = buildNotificationEmail('credits_low', 'AI credits running low', 'x', { used: 82, limit: 100, pct: 82 })
    expect(self.attachments?.map((a) => a.cid)).toEqual([BACKENLY_MARK_CID])
    expect(self.replyTo).toBeUndefined()
    process.env.BACKENLY_EDITION = 'cloud'
    const cloud = buildNotificationEmail('credits_low', 'AI credits running low', 'x', { used: 82, limit: 100, pct: 82 })
    expect(cloud.replyTo).toBe('Backenly <support@backenly.com>')
  })
})

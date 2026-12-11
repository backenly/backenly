/**
 * WITHOUT AN APP URL, THE SIGN-IN CODE EMAIL CARRIES THE CODE ALONE
 * ================================================================
 *
 * Production audit, 2026-12-04 (K7): the sign-in code email showed a "Sign in
 * in this browser" button even when the app had no App URL. Pressing it used
 * the code up, then said the app had no App URL, and the code typed in the app
 * afterwards was refused. Magic links already stay off until there is an App
 * URL; the code's link follows the same rule now. A link sent while the app
 * had one, opened after it was taken away, says to type the code and uses
 * nothing up.
 *
 * Real database; the email sender is replaced to read what it was given.
 */

const mailed: Array<{ email: string; code: string; linkToken: string | null }> = []
jest.mock('@/lib/services/end-user-auth-email', () => {
  const actual = jest.requireActual('@/lib/services/end-user-auth-email')
  return {
    ...actual,
    sendEndUserEmailCode: async (_projectId: string, email: string, code: string, linkToken: string | null) => {
      mailed.push({ email, code, linkToken })
      return true
    },
  }
})

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { requestEmailCode, verifyEmailCode } from '@/lib/services/end-user-email-codes'
import { codeLinkPage, submitCodeLink } from '@/lib/services/end-user-code-link-page'
import { builtInAuthEmail } from '@/lib/email/auth-builtins'
import { mainAuthEnvironment } from '@/lib/branches/auth-environment'

let ownerId: string
let projectId: string
let n = 0
const ip = () => `10.100.${Math.floor(++n / 250) % 250}.${n % 250}`

async function setAppUrl(appUrl: string | null): Promise<void> {
  await prisma.projectAuthConfig.update({ where: { projectId }, data: { appUrl } })
}

async function mailFor(email: string): Promise<{ code: string; linkToken: string | null }> {
  const env = mainAuthEnvironment(projectId)
  expect((await requestEmailCode(projectId, { email }, { ip: ip(), env })).status).toBe(200)
  const until = Date.now() + 10_000
  while (Date.now() < until && !mailed.some((m) => m.email === email)) await new Promise((r) => setTimeout(r, 50))
  const mail = mailed.filter((m) => m.email === email).pop()
  if (!mail) throw new Error(`no code was mailed to ${email}`)
  return mail
}

beforeAll(async () => {
  ownerId = (await prisma.user.create({
    data: { email: `code-link-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'Code Link Suite' },
    select: { id: true },
  })).id
  projectId = (await prisma.project.create({
    data: { name: 'Corner Shop', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
    select: { id: true },
  })).id
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "workspace_${projectId}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "workspace_${projectId}"."users" (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text, name text,
       role text NOT NULL DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false, last_login timestamptz,
       created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
  )
  await prisma.projectAuthConfig.create({ data: { projectId, emailCodesEnabled: true } })
}, 60_000)

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${projectId}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

it('mails the code with no link when the app has no App URL, and the email offers no button', async () => {
  await setAppUrl(null)

  const mail = await mailFor('no-app-url@example.test')

  expect(mail.linkToken).toBeNull()
  const html = builtInAuthEmail('email_code', { appName: 'Corner Shop', email: 'no-app-url@example.test', code: mail.code, ctaUrl: '', expiry: '10 minutes' }).bodyHtml
  expect(html).not.toContain('button below')
  expect(html).not.toContain('Sign in in this browser')
}, 60_000)

it('still mails the link where the app has an App URL', async () => {
  await setAppUrl('https://shop.example.test')

  expect((await mailFor('with-app-url@example.test')).linkToken).toMatch(/^[0-9a-f]{64}$/)
}, 60_000)

it('a link opened after the App URL was taken away offers nothing to press and leaves the code working', async () => {
  await setAppUrl('https://shop.example.test')
  const mail = await mailFor('taken-away@example.test')
  await setAppUrl(null)

  const page = await codeLinkPage(projectId, mail.linkToken)
  expect(page.status).toBe(200)
  expect(page.html).not.toContain('<form')
  expect(page.html).toContain('type the six-digit code from the email')

  const pressed = await submitCodeLink(projectId, { token: mail.linkToken }, { ip: ip() })
  expect(pressed.status).toBe(409)
  expect(pressed.redirect).toBeUndefined()

  const typed = await verifyEmailCode(projectId, { email: 'taken-away@example.test', code: mail.code }, { ip: ip(), env: mainAuthEnvironment(projectId) })
  expect(typed.status).toBe(200)
}, 60_000)

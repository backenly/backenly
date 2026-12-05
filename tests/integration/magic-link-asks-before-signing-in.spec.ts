/**
 * OPENING A MAGIC LINK USES NOTHING UP; ITS PAGE'S BUTTON SIGNS IN
 * ===============================================================
 *
 * Production audit, 2026-12-05 (A5): a plain GET of the emailed magic link,
 * which is what Outlook Safe Links and other mail scanners do, signed in and
 * redirected, so the person who then opened it was told "This link has
 * already been used". And the link went to the App URL although the request
 * passed `redirectTo`, which the docs say is supported.
 *
 * Now the link opens a page with a Sign in button and changes nothing; the
 * button posts the token, which signs in and sends the person on, to
 * `redirectTo` when the project allows it (the App URL's origin or a
 * connected frontend) and to the App URL otherwise. A `redirectTo` it does
 * not allow is refused when the link is asked for.
 *
 * Real database and the real Express runtime; the mail transport records
 * instead of sending.
 */

import '@/tests/helpers/real-web-standard'
import crypto from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import jwt from 'jsonwebtoken'

jest.mock('nodemailer', () => {
  const sent: Array<{ to: string; subject: string; html: string }> = []
  const createTransport = () => ({
    sendMail: async (message: { to: string; subject: string; html: string }) => {
      sent.push(message)
      return { messageId: `captured-${sent.length}` }
    },
  })
  return { __esModule: true, default: { createTransport }, createTransport, __sent: sent }
})

import app from '@/server/app'
import { prisma } from '@/lib/db'

const mailbox = (): Array<{ to: string; html: string }> => jest.requireMock('nodemailer').__sent
const ENV_KEYS = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'NEXT_PUBLIC_APP_URL'] as const
const saved: Record<string, string | undefined> = {}

let server: http.Server
let base = ''
let ownerId: string
let projectId: string
let schema: string
let n = 0
const ip = () => `10.101.${Math.floor(++n / 250) % 250}.${n % 250}`

async function ask(email: string, redirectTo?: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/api/v1/${projectId}/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip() },
    body: JSON.stringify({ email, ...(redirectTo ? { redirectTo } : {}) }),
  })
  return { status: res.status, body: await res.json() }
}

/** The link in the newest email to `email`. */
async function linkFor(email: string): Promise<URL> {
  const until = Date.now() + 10_000
  let mail: { to: string; html: string } | undefined
  while (Date.now() < until && !(mail = mailbox().filter((m) => m.to === email).pop())) await new Promise((r) => setTimeout(r, 50))
  if (!mail) throw new Error(`no link was mailed to ${email}`)
  const href = /href="([^"]*\/auth\/magic\?token=[^"]+)"/.exec(mail.html)?.[1]
  if (!href) throw new Error('no magic link in the email')
  return new URL(href.replace(/&amp;/g, '&'))
}

const open = (link: URL) => fetch(link, { redirect: 'manual', headers: { 'x-forwarded-for': ip() } })

function press(fields: Record<string, string>): Promise<Response> {
  return fetch(`${base}/api/v1/${projectId}/auth/magic`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip() },
    body: new URLSearchParams(fields).toString(),
  })
}

async function used(token: string): Promise<boolean> {
  const [row] = await prisma.$queryRawUnsafe<Array<{ used_at: Date | null }>>(`SELECT used_at FROM "${schema}"."_magic_links" WHERE token = $1`, token)
  return row?.used_at != null
}

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  process.env.SMTP_HOST = 'smtp.example.test'
  process.env.SMTP_USER = 'mailer'
  process.env.SMTP_PASS = 'not-a-real-password'
  delete process.env.SMTP_FROM
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  process.env.NEXT_PUBLIC_APP_URL = base

  ownerId = (await prisma.user.create({ data: { email: `magic-page-${crypto.randomUUID()}@example.test`, name: 'magic page fixture' }, select: { id: true } })).id
  projectId = (await prisma.project.create({
    data: { name: 'Corner Shop', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
    select: { id: true },
  })).id
  schema = `workspace_${projectId}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "${schema}"."users" (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text, name text,
       role text NOT NULL DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false, last_login timestamptz,
       created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
  )
  await prisma.projectAuthConfig.create({ data: { projectId, appUrl: 'https://shop.example.test', magicLinksEnabled: true } })
  await prisma.connectedApp.create({ data: { projectId, origin: 'https://admin.example.test', isActive: true, connectedBy: 'UI', backendVersion: 1 } })
}, 180_000)

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}, 120_000)

it('opening the link changes nothing; the button signs in and sends the person to the app, once', async () => {
  expect((await ask('ana@example.test')).status).toBe(200)
  const link = await linkFor('ana@example.test')
  const token = link.searchParams.get('token')!

  const page = await open(link)
  expect(page.status).toBe(200)
  const html = await page.text()
  expect(html).toContain('<form method="post"')
  expect(html).toContain('Sign in to Corner Shop')
  expect(await used(token)).toBe(false)

  const pressed = await press({ token })
  expect(pressed.status).toBe(303)
  const location = pressed.headers.get('location') ?? ''
  expect(location.startsWith('https://shop.example.test#backenly_token=')).toBe(true)
  expect((jwt.decode(decodeURIComponent(location.split('#backenly_token=')[1])) as any).amr[0].method).toBe('otp')

  const again = await press({ token })
  expect(again.status).toBe(400)
  expect(await again.text()).toContain('This link has already been used.')
}, 60_000)

it('sends the person to a redirectTo on a connected frontend', async () => {
  expect((await ask('bea@example.test', 'https://admin.example.test/welcome')).status).toBe(200)
  const link = await linkFor('bea@example.test')
  expect(link.searchParams.get('redirect_to')).toBe('https://admin.example.test/welcome')

  const html = await (await open(link)).text()
  expect(html).toContain('name="redirect_to" value="https://admin.example.test/welcome"')

  const pressed = await press({ token: link.searchParams.get('token')!, redirect_to: link.searchParams.get('redirect_to')! })
  expect(pressed.status).toBe(303)
  expect((pressed.headers.get('location') ?? '').startsWith('https://admin.example.test/welcome#backenly_token=')).toBe(true)
}, 60_000)

it('refuses a redirectTo the project never connected, and sends no link', async () => {
  const before = mailbox().length

  const res = await ask('cleo@example.test', 'https://elsewhere.example.test/')

  expect(res.status).toBe(400)
  expect(res.body.error).toMatchObject({ code: 'REDIRECT_NOT_ALLOWED', message: expect.stringContaining('https://elsewhere.example.test') })
  await new Promise((r) => setTimeout(r, 300))
  expect(mailbox().length).toBe(before)
}, 60_000)

it('a link opened after the App URL was taken away offers nothing to press, and stays unused', async () => {
  expect((await ask('dana@example.test')).status).toBe(200)
  const link = await linkFor('dana@example.test')
  const token = link.searchParams.get('token')!
  await prisma.projectAuthConfig.update({ where: { projectId }, data: { appUrl: null } })
  try {
    const page = await open(link)
    expect(page.status).toBe(200)
    expect(await page.text()).not.toContain('<form')

    expect((await press({ token })).status).toBe(409)
    expect(await used(token)).toBe(false)
  } finally {
    await prisma.projectAuthConfig.update({ where: { projectId }, data: { appUrl: 'https://shop.example.test', magicLinksEnabled: true } })
  }
}, 60_000)

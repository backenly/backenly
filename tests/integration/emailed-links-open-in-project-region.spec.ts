/**
 * EMAILED AUTH LINKS OPEN IN THE PROJECT'S OWN REGION
 * ===================================================
 * Each region's projects are served only in that region; another region's
 * service answers 421 WRONG_REGION (lib/data-plane/serving.ts). The four
 * emailed auth links (email verification, magic link, the hosted password
 * reset page and the sign-in code's link page) were built on the deployment's
 * home address for every project, so for every project outside the home
 * region the link a person opened answered with a JSON error (production,
 * 2026-12-03, a project in us-west-2).
 *
 * Pinned against a real platform database, the real Express runtime and the
 * real Next route wrapper. Only the SMTP transport is a stand-in, one that
 * keeps what it is given:
 *
 *  1. Every one of the four links is built on the address the project's API
 *     is served at: the home address for a home-region project, the region's
 *     own address for each other region.
 *  2. A reset email still goes to the app when the project has an App URL.
 *  3. When this process has no address for the project's region, the link is
 *     built on the home address, with a warning, rather than no email sent.
 *  4. A link already sent on the home address still works: the home service
 *     redirects a GET or HEAD of exactly these four pages to the same page in
 *     the project's region (307, never cached). An app's API call is still
 *     refused with 421, and so is any page when no address is known.
 *  5. The redirect never points back at the host the request came in on.
 */

import '@/tests/helpers/real-web-standard'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { NextRequest } from 'next/server'
import app from '@/server/app'
import { prisma } from '@/lib/db'
import { HOME_REGION, type CloudRegionId } from '@/lib/regions'
import {
  getAuthEmailContext,
  sendEndUserEmailCode,
  sendEndUserMagicLinkEmail,
  sendEndUserPasswordResetEmail,
  sendEndUserVerificationEmail,
} from '@/lib/services/end-user-auth-email'
import { EMAILED_LINK_PAGES } from '@/lib/data-plane/serving'
import { GET as nextGet, POST as nextPost } from '@/app/api/v1/[projectId]/[...unmatched]/route'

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

const mailbox = (): Array<{ to: string; subject: string; html: string }> => jest.requireMock('nodemailer').__sent

const HOME = 'https://home.example.test'
const REGIONAL: Record<Exclude<CloudRegionId, typeof HOME_REGION>, string> = {
  'us-east-1': 'https://us-east-1.api.example.test',
  'us-west-2': 'https://us-west-2.api.example.test',
  'eu-central-1': 'https://eu-central-1.api.example.test',
  'ap-southeast-1': 'https://ap-southeast-1.api.example.test',
}
const REGIONAL_ENTRIES = Object.keys(REGIONAL).map((region) => ({ region, origin: REGIONAL[region as keyof typeof REGIONAL] }))
const variableFor = (region: string) => `PUBLIC_API_ORIGIN_${region.toUpperCase().replace(/-/g, '_')}`

const ENV_KEYS = [
  'SMTP_HOST',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'NEXT_PUBLIC_APP_URL',
  'BACKENLY_SERVICE_REGION',
  'RUNTIME_API_URL',
  ...Object.keys(REGIONAL).map(variableFor),
] as const
const saved: Record<string, string | undefined> = {}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

let ownerId = ''
const projects = new Map<string, string>() // label -> project id

async function createProject(label: string, region: string | null): Promise<string> {
  const project = await prisma.project.create({
    data: { name: `emailed-links-${label}-${randomUUID()}`, userId: ownerId, region },
    select: { id: true },
  })
  projects.set(label, project.id)
  return project.id
}

/** Send all four emails for a project and return each link, by page. */
async function sendAll(projectId: string): Promise<Record<string, string>> {
  const ctx = { ...(await getAuthEmailContext(projectId)), appUrl: null }
  const email = `reader-${randomUUID()}@example.test`
  const before = mailbox().length
  await sendEndUserVerificationEmail(projectId, email, 'verify-token', ctx)
  await sendEndUserMagicLinkEmail(projectId, email, 'magic-token', ctx)
  await sendEndUserPasswordResetEmail(projectId, email, 'reset-token', ctx)
  await sendEndUserEmailCode(projectId, email, '123456', 'code-link-token', ctx)
  const sent = mailbox().slice(before)
  expect(sent).toHaveLength(4)
  const linkIn = (html: string, page: string, token: string): string => {
    const match = new RegExp(`https?://[^"'\\s<>]+/api/v1/${projectId}/auth/${escapeRe(page)}\\?token=${token}`).exec(html)
    expect(match).not.toBeNull()
    return match![0]
  }
  return {
    'auth/verify-email': linkIn(sent[0].html, 'verify-email', 'verify-token'),
    'auth/magic': linkIn(sent[1].html, 'magic', 'magic-token'),
    'auth/reset': linkIn(sent[2].html, 'reset', 'reset-token'),
    'auth/otp/link': linkIn(sent[3].html, 'otp/link', 'code-link-token'),
  }
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  process.env.SMTP_HOST = 'smtp.example.test'
  process.env.SMTP_USER = 'mailer'
  process.env.SMTP_PASS = 'not-a-real-password'
  delete process.env.SMTP_FROM
  delete process.env.BACKENLY_SERVICE_REGION
  delete process.env.RUNTIME_API_URL
  process.env.NEXT_PUBLIC_APP_URL = `${HOME}/`
  for (const { region, origin } of REGIONAL_ENTRIES) process.env[variableFor(region)] = origin

  ownerId = (
    await prisma.user.create({
      data: { email: `owner-${randomUUID()}@example.test`, name: 'emailed links fixture' },
      select: { id: true },
    })
  ).id
  await createProject('home-unrecorded', null)
  await createProject('home-recorded', HOME_REGION)
  for (const region of Object.keys(REGIONAL)) await createProject(region, region)
}, 60_000)

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('the four emailed links', () => {
  it('cover every page the home service redirects, and nothing else', () => {
    expect([...EMAILED_LINK_PAGES].sort()).toEqual(['auth/magic', 'auth/otp/link', 'auth/reset', 'auth/verify-email'])
  })

  it.each([
    { label: 'home-unrecorded', origin: HOME },
    { label: 'home-recorded', origin: HOME },
    ...REGIONAL_ENTRIES.map(({ region, origin }) => ({ label: region, origin })),
  ])('are built on the address $label projects are served at', async ({ label, origin }) => {
    const projectId = projects.get(label)!
    const links = await sendAll(projectId)
    for (const [page, link] of Object.entries(links)) {
      expect(link.startsWith(`${origin}/api/v1/${projectId}/${page}?token=`)).toBe(true)
    }
    if (origin !== HOME) {
      for (const mail of mailbox().slice(-4)) expect(mail.html).not.toContain(`${HOME}/api/v1/`)
    }
  })

  it('send a reset to the app itself when the project has an App URL', async () => {
    const projectId = projects.get('us-west-2')!
    const ctx = { ...(await getAuthEmailContext(projectId)), appUrl: 'https://app.example.test' }
    const before = mailbox().length
    await sendEndUserPasswordResetEmail(projectId, 'reader@example.test', 'reset-token', ctx)
    const html = mailbox()[before].html
    expect(html).toContain('https://app.example.test/?backenly_reset_token=reset-token')
    expect(html).not.toContain('/auth/reset?token=')
  })

  it('go through the home address, with a warning, when this process has no address for the region', async () => {
    const projectId = projects.get('eu-central-1')!
    const variable = variableFor('eu-central-1')
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    delete process.env[variable]
    try {
      const links = await sendAll(projectId)
      for (const [page, link] of Object.entries(links)) {
        expect(link.startsWith(`${HOME}/api/v1/${projectId}/${page}?token=`)).toBe(true)
      }
      expect(warn.mock.calls.some(([message]) => String(message).includes(variable))).toBe(true)
    } finally {
      process.env[variable] = REGIONAL['eu-central-1']
      warn.mockRestore()
    }
  })
})

describe('a link already sent on the home address', () => {
  let server: http.Server
  let base = ''

  beforeAll(async () => {
    server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const oregon = () => projects.get('us-west-2')!

  it.each([...EMAILED_LINK_PAGES].flatMap((page) => [{ page, method: 'GET' }, { page, method: 'HEAD' }]))(
    'is sent on by the runtime to the same page in the project’s region ($method $page)',
    async ({ page, method }) => {
      const res = await fetch(`${base}/api/v1/${oregon()}/${page}?token=abc123`, { method, redirect: 'manual' })
      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe(`${REGIONAL['us-west-2']}/api/v1/${oregon()}/${page}?token=abc123`)
      expect(res.headers.get('cache-control')).toBe('no-store')
    },
  )

  it('is sent on by the web service’s route wrapper the same way', async () => {
    for (const page of EMAILED_LINK_PAGES) {
      const res = await nextGet(new NextRequest(`${HOME}/api/v1/${oregon()}/${page}?token=abc123`), {
        params: Promise.resolve({ projectId: oregon(), unmatched: page.split('/') }),
      })
      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe(`${REGIONAL['us-west-2']}/api/v1/${oregon()}/${page}?token=abc123`)
      expect(res.headers.get('cache-control')).toBe('no-store')
    }
  })

  it('leaves an app’s API calls refused with the address to use', async () => {
    for (const [method, path] of [
      ['POST', 'auth/otp/link'],
      ['POST', 'auth/reset'],
      ['POST', 'auth/verify-email'],
      ['GET', 'auth/me'],
      ['GET', 'db/posts'],
      ['GET', 'auth/otp/link/extra'],
    ] as const) {
      const res = await fetch(`${base}/api/v1/${oregon()}/${path}`, { method, redirect: 'manual' })
      expect(res.status).toBe(421)
      expect(await res.json()).toMatchObject({
        code: 'WRONG_REGION',
        region: 'us-west-2',
        apiUrl: `${REGIONAL['us-west-2']}/api/v1/${oregon()}`,
      })
    }
    const posted = await nextPost(new NextRequest(`${HOME}/api/v1/${oregon()}/auth/otp/link`, { method: 'POST', body: 'token=abc' }), {
      params: Promise.resolve({ projectId: oregon(), unmatched: ['auth', 'otp', 'link'] }),
    })
    expect(posted.status).toBe(421)
  })

  it('is refused, not redirected, when no address for the region is known', async () => {
    const variable = variableFor('us-west-2')
    delete process.env[variable]
    try {
      const res = await fetch(`${base}/api/v1/${oregon()}/auth/otp/link?token=abc123`, { redirect: 'manual' })
      expect(res.status).toBe(421)
      expect(await res.json()).toMatchObject({ code: 'WRONG_REGION', apiUrl: null })
    } finally {
      process.env[variable] = REGIONAL['us-west-2']
    }
  })

  it('never points back at the host the request came in on', async () => {
    const regionalHost = new URL(REGIONAL['us-west-2']).host
    const res = await fetch(`${base}/api/v1/${oregon()}/auth/magic?token=abc123`, {
      redirect: 'manual',
      headers: { 'x-forwarded-host': regionalHost },
    })
    expect(res.status).toBe(421)

    const viaNext = await nextGet(
      new NextRequest(`${REGIONAL['us-west-2']}/api/v1/${oregon()}/auth/magic?token=abc123`, {
        headers: { 'x-forwarded-host': regionalHost },
      }),
      { params: Promise.resolve({ projectId: oregon(), unmatched: ['auth', 'magic'] }) },
    )
    expect(viaNext.status).toBe(421)
  })

  it('is served where it is, not redirected, for a home-region project', async () => {
    const res = await fetch(`${base}/api/v1/${projects.get('home-recorded')}/auth/otp/link?token=abc123`, { redirect: 'manual' })
    expect(res.status).not.toBe(307)
    expect(res.status).not.toBe(421)
  })
})

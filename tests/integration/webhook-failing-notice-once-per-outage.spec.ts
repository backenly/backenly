/**
 * ONE "ENDPOINT PERSISTENTLY FAILING" NOTICE PER OUTAGE
 * =====================================================
 *
 * Each delivery that gave up (its fifth attempt, about 36 minutes after its
 * event) made its own "Webhook endpoint persistently failing" notice, emailed
 * it, and started a full observer scan, so an endpoint down for three hours at
 * two events a minute meant hundreds of emails (production audit 2026-12-05,
 * J1). Now the first delivery that gives up during an outage tells the owner
 * once and starts one scan; the endpoint's next successful delivery ends the
 * outage and resolves that notice without another email; a failure after that
 * is a new outage.
 *
 * Driven through the real retry ladder against a real local receiver; only the
 * mail transport and the observer's scan are stand-ins, so they can be counted.
 */

import crypto from 'crypto'
import http from 'http'
import type { AddressInfo } from 'net'

jest.mock('nodemailer', () => {
  const sent: Array<{ to: string; subject: string; text: string }> = []
  const createTransport = () => ({
    sendMail: async (message: { to: string; subject: string; text: string }) => {
      sent.push(message)
      return { messageId: `captured-${sent.length}` }
    },
  })
  return { __esModule: true, default: { createTransport }, createTransport, __sent: sent }
})

jest.mock('@/lib/services/workspace-observer', () => {
  const runs: string[] = []
  return {
    __runs: runs,
    runObserverForProject: async (projectId: string) => {
      runs.push(projectId)
      return { skipped: false }
    },
  }
})

import { prisma } from '@/lib/db/prisma'
import { retryFailedWebhooks } from '@/lib/webhooks'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

const mailbox = (): Array<{ to: string; subject: string }> => jest.requireMock('nodemailer').__sent
const scans = (): string[] => jest.requireMock('@/lib/services/workspace-observer').__runs

const ENV_KEYS = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'BACKENLY_WEBHOOK_EGRESS_ALLOW_PRIVATE'] as const
const savedEnv: Record<string, string | undefined> = {}

let server: http.Server
let receiverStatus = 500
let receiverUrl = ''
let ownerId = ''
let ownerEmail = ''
let projectId = ''
let webhookId = ''

beforeAll(async () => {
  assertSafeTestDatabase()
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  process.env.SMTP_HOST = 'smtp.example.test'
  process.env.SMTP_USER = 'mailer'
  process.env.SMTP_PASS = 'not-a-real-password'
  delete process.env.SMTP_FROM
  // The receiver is on loopback.
  process.env.BACKENLY_WEBHOOK_EGRESS_ALLOW_PRIVATE = 'true'

  server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(receiverStatus, { 'Content-Type': 'text/plain' })
      res.end(receiverStatus >= 400 ? 'down' : 'ok')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  receiverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`

  ownerEmail = `outage-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (
    await prisma.user.create({ data: { email: ownerEmail, password: 'not-a-real-hash', name: 'Outage Suite' }, select: { id: true } })
  ).id
  projectId = (await prisma.project.create({ data: { name: 'outage-suite', userId: ownerId }, select: { id: true } })).id
  webhookId = (
    await prisma.webhook.create({
      data: { projectId, eventType: 'row.inserted', targetUrl: receiverUrl, secret: crypto.randomBytes(16).toString('hex') },
      select: { id: true },
    })
  ).id
}, 120_000)

afterAll(async () => {
  await prisma.platformNotification.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  await new Promise<void>((resolve) => server.close(() => resolve()))
}, 60_000)

let seeded = 0

/** Events whose fifth and last attempt is due now, as the retry ladder leaves them after the fourth. */
async function lastAttemptsDue(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    seeded += 1
    await prisma.webhookLog.create({
      data: {
        webhookId,
        eventType: 'row.inserted',
        payload: { event: 'row.inserted', timestamp: new Date().toISOString(), projectId, data: { table: 'orders', record: { id: seeded } } },
        signature: 'sha256=0',
        status: 'RETRYING',
        attemptCount: 4,
        nextRetryAt: new Date(Date.now() - 1_000),
      },
    })
  }
}

async function until(check: () => Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** The notice's handlers run after the ladder returns; give stragglers time to land. */
const settle = () => new Promise((r) => setTimeout(r, 750))

const logsIn = (status: 'DEAD_LETTER' | 'SUCCESS') => prisma.webhookLog.count({ where: { webhookId, status } })

const failingNotices = () =>
  prisma.platformNotification.findMany({
    where: { userId: ownerId, metadata: { path: ['notice'], equals: 'webhook_failing' } },
    orderBy: { createdAt: 'asc' },
  })

const failingMails = () => mailbox().filter((m) => m.to === ownerEmail && /Webhook deliveries are failing/.test(m.subject))
const scansOfProject = () => scans().filter((id) => id === projectId)

describe('a webhook endpoint that keeps failing', () => {
  it('tells its owner once, and starts one scan, when five events give up during one outage', async () => {
    receiverStatus = 500
    await lastAttemptsDue(5)
    await retryFailedWebhooks()
    await until(async () => (await logsIn('DEAD_LETTER')) === 5, 'five dead letters')
    await settle()

    expect(await failingNotices()).toHaveLength(1)
    expect(failingMails()).toHaveLength(1)
    expect(scansOfProject()).toHaveLength(1)
  }, 60_000)

  it('sends nothing more for events that give up later in the same outage', async () => {
    await lastAttemptsDue(3)
    await retryFailedWebhooks()
    await until(async () => (await logsIn('DEAD_LETTER')) === 8, 'eight dead letters')
    await settle()

    expect(await failingNotices()).toHaveLength(1)
    expect(failingMails()).toHaveLength(1)
    expect(scansOfProject()).toHaveLength(1)
  }, 60_000)

  it('resolves the notice, without an email, when a delivery to the endpoint succeeds', async () => {
    receiverStatus = 200
    const mailsBefore = mailbox().length
    await lastAttemptsDue(1)
    await retryFailedWebhooks()
    await until(async () => (await logsIn('SUCCESS')) === 1, 'a successful delivery')
    await settle()

    const [notice] = await failingNotices()
    expect(notice.read).toBe(true)
    expect((notice.metadata as Record<string, unknown>).resolvedAt).toEqual(expect.any(String))
    expect(mailbox().length).toBe(mailsBefore)
  }, 60_000)

  it('treats a failure after that as a new outage, with one new notice', async () => {
    receiverStatus = 500
    await lastAttemptsDue(2)
    await retryFailedWebhooks()
    await until(async () => (await logsIn('DEAD_LETTER')) === 10, 'ten dead letters')
    await settle()

    const notices = await failingNotices()
    expect(notices).toHaveLength(2)
    expect(notices[1].read).toBe(false)
    expect(failingMails()).toHaveLength(2)
    expect(scansOfProject()).toHaveLength(2)
  }, 60_000)
})

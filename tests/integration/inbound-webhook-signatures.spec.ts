/**
 * INBOUND WEBHOOKS ARE CHECKED THE WAY EACH PROVIDER SIGNS THEM
 * =============================================================
 *
 * POST /webhooks/twilio with Twilio's form body answered 400 "Invalid JSON
 * body", and every provider but Stripe was checked as a hex HMAC-SHA256 of the
 * body, which neither Resend (Svix) nor Twilio (HMAC-SHA1 over the URL and
 * its fields) sends; a Resend whsec_ secret was refused by the key check, and
 * the connect step still told agents to set these URLs up (production audit
 * 2026-12-05, S4).
 *
 * The real receiver route, the real vault rows and the real connect step run
 * here; only the provider's key check is stood in for, so nothing is sent to
 * a provider. Requests are signed in this file with node:crypto from the
 * providers' published schemes, independently of the code under test.
 */
import '@/tests/helpers/real-web-standard'

import crypto from 'crypto'
import { NextRequest } from 'next/server'

jest.mock('@/lib/integrations/key-verification', () => {
  const actual = jest.requireActual('@/lib/integrations/key-verification')
  return {
    ...actual,
    // The provider is never asked: the receiver and the connect step are under test.
    verifyIntegrationKey: jest.fn(async () => ({ status: 'unverifiable', detail: 'Not checked in this suite.' })),
  }
})

import { prisma } from '@/lib/db/prisma'
import { encrypt } from '@/lib/services/encryption'
import { validateIntegrationKeyFormat } from '@/lib/services/integrationKeyStore'
import { executeAction } from '@/lib/ai/minimal-executor'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { POST } from '@/app/api/v1/[projectId]/webhooks/[integration]/route'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

/** The address the project's API is called at, as a provider sees it. */
const PUBLIC_ORIGIN = 'https://backenly.example.test'
/** Where the runtime forwards the request to the web server: never the URL a provider signed. */
const INTERNAL_ORIGIN = 'http://127.0.0.1:3000'

const AUTH_TOKEN = crypto.randomBytes(16).toString('hex')
const TWILIO_CREDENTIAL = `AC${crypto.randomBytes(16).toString('hex')}:${AUTH_TOKEN}:+15550001111`
const RESEND_SECRET = 'whsec_' + crypto.randomBytes(24).toString('base64')
const STRIPE_SECRET = 'whsec_' + crypto.randomBytes(24).toString('hex')
const CUSTOM_SECRET = crypto.randomBytes(24).toString('hex')

let savedAppUrl: string | undefined
let ownerId = ''
let projectId = ''
let connectProjectId = ''

async function vault(project: string, integrationId: string, value: string): Promise<void> {
  await prisma.projectIntegrationKey.create({
    data: { projectId: project, integrationId, encryptedKey: encrypt(value), maskedKey: `${value.slice(0, 6)}…`, verification: 'unverifiable' },
  })
}

beforeAll(async () => {
  assertSafeTestDatabase()
  savedAppUrl = process.env.NEXT_PUBLIC_APP_URL
  process.env.NEXT_PUBLIC_APP_URL = PUBLIC_ORIGIN
  ownerId = (
    await prisma.user.create({
      data: { email: `inbound-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'Inbound Suite' },
      select: { id: true },
    })
  ).id
  projectId = (await prisma.project.create({ data: { name: 'inbound-receiver', userId: ownerId }, select: { id: true } })).id
  connectProjectId = (await prisma.project.create({ data: { name: 'inbound-connect', userId: ownerId }, select: { id: true } })).id
  for (const id of [projectId, connectProjectId]) await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "workspace_${id}"`)
  // Written to the vault directly: these rows are what the receiver reads.
  await vault(projectId, 'twilio', TWILIO_CREDENTIAL)
  await vault(projectId, 'resend_webhook_secret', RESEND_SECRET)
  await vault(projectId, 'stripe_webhook_secret', STRIPE_SECRET)
  await vault(projectId, 'custom_webhook_secret', CUSTOM_SECRET)
}, 120_000)

afterAll(async () => {
  await flushRecordedRequests().catch(() => {})
  for (const id of [projectId, connectProjectId]) {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${id}" CASCADE`).catch(() => {})
  }
  await prisma.projectIntegrationKey.deleteMany({ where: { projectId: { in: [projectId, connectProjectId] } } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: { in: [projectId, connectProjectId] } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  if (savedAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL
  else process.env.NEXT_PUBLIC_APP_URL = savedAppUrl
}, 60_000)

/** A provider's request, as the web server receives it from the runtime. */
async function deliver(integration: string, init: { body: string; headers: Record<string, string>; query?: string }) {
  const path = `/api/v1/${projectId}/webhooks/${integration}${init.query ?? ''}`
  const req = new NextRequest(`${INTERNAL_ORIGIN}${path}`, {
    method: 'POST',
    headers: { host: '127.0.0.1:3000', ...init.headers },
    body: init.body,
  })
  const res = await POST(req, { params: Promise.resolve({ projectId, integration }) })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* TwiML */ }
  return { status: res.status, contentType: res.headers.get('content-type') ?? '', text, json }
}

// ── Twilio: https://www.twilio.com/docs/usage/security ───────────────────────

/** X-Twilio-Signature: base64 HMAC-SHA1, keyed with the auth token, of the URL and each field's name and value, sorted by name. */
function twilioSign(url: string, fields: Record<string, string>, token = AUTH_TOKEN): string {
  const data = url + Object.keys(fields).sort().map((name) => name + fields[name]).join('')
  return crypto.createHmac('sha1', token).update(data, 'utf8').digest('base64')
}

const SMS = {
  MessageSid: 'SM' + 'a1'.repeat(16),
  AccountSid: 'AC' + 'b2'.repeat(16),
  From: '+15550002222',
  To: '+15550001111',
  Body: 'Hello there, café',
  NumMedia: '0',
}
const twilioPath = () => `/api/v1/${projectId}/webhooks/twilio`
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString()
const FORM = { 'content-type': 'application/x-www-form-urlencoded' }

describe('Twilio', () => {
  it('accepts an incoming message signed for the public URL, and answers "received, no reply" in TwiML', async () => {
    const query = '?source=sms'
    const out = await deliver('twilio', {
      body: form(SMS),
      query,
      headers: { ...FORM, 'x-twilio-signature': twilioSign(`${PUBLIC_ORIGIN}${twilioPath()}${query}`, SMS) },
    })

    expect(out.status).toBe(200)
    expect(out.contentType).toMatch(/^text\/xml/)
    expect(out.text).toContain('<Response></Response>')
  })

  it('accepts a signature Twilio made over the URL with its default port', async () => {
    const out = await deliver('twilio', {
      body: form(SMS),
      headers: { ...FORM, 'x-twilio-signature': twilioSign(`${PUBLIC_ORIGIN}:443${twilioPath()}`, SMS) },
    })
    expect(out.status).toBe(200)
  })

  it('refuses a signature made for another address', async () => {
    const out = await deliver('twilio', {
      body: form(SMS),
      headers: { ...FORM, 'x-twilio-signature': twilioSign(`https://elsewhere.example.test${twilioPath()}`, SMS) },
    })
    expect(out.status).toBe(401)
    expect(out.json).toMatchObject({ error: 'Invalid webhook signature' })
  })

  it('refuses a request signed with another auth token, or with a changed field', async () => {
    const otherToken = await deliver('twilio', {
      body: form(SMS),
      headers: { ...FORM, 'x-twilio-signature': twilioSign(`${PUBLIC_ORIGIN}${twilioPath()}`, SMS, crypto.randomBytes(16).toString('hex')) },
    })
    expect(otherToken.status).toBe(401)

    const changed = await deliver('twilio', {
      body: form({ ...SMS, Body: 'Changed on the way' }),
      headers: { ...FORM, 'x-twilio-signature': twilioSign(`${PUBLIC_ORIGIN}${twilioPath()}`, SMS) },
    })
    expect(changed.status).toBe(401)
  })

  it('refuses a request without X-Twilio-Signature', async () => {
    const out = await deliver('twilio', { body: form(SMS), headers: FORM })
    expect(out.status).toBe(401)
  })

  it('accepts a JSON body whose bodySHA256 matches, and refuses it once the body is changed', async () => {
    const body = JSON.stringify({ event: 'com.twilio.messaging.message.delivered', MessageSid: SMS.MessageSid })
    const query = `?bodySHA256=${crypto.createHash('sha256').update(body, 'utf8').digest('hex')}`
    const signature = twilioSign(`${PUBLIC_ORIGIN}${twilioPath()}${query}`, {})

    const ok = await deliver('twilio', { body, query, headers: { 'content-type': 'application/json', 'x-twilio-signature': signature } })
    expect(ok.status).toBe(200)

    const changed = await deliver('twilio', {
      body: body.replace('delivered', 'failed'),
      query,
      headers: { 'content-type': 'application/json', 'x-twilio-signature': signature },
    })
    expect(changed.status).toBe(401)
  })

  it('takes no separate webhook secret: the key check says Twilio signs with the auth token', () => {
    const check = validateIntegrationKeyFormat('twilio_webhook_secret', AUTH_TOKEN)
    expect(check).toMatchObject({ ok: false })
    expect('error' in check ? check.error : '').toMatch(/no webhook secret is stored for Twilio/)
  })
})

// ── Resend (Svix): https://docs.svix.com/receiving/verifying-payloads/how-manual ─

/** v1,<base64 HMAC-SHA256 of `${id}.${timestamp}.${body}`>, keyed with the base64 after whsec_. */
function svixSign(id: string, timestamp: number, body: string, secret = RESEND_SECRET): string {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64')
  return 'v1,' + crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`, 'utf8').digest('base64')
}

const EMAIL_EVENT = JSON.stringify({ type: 'email.delivered', created_at: '2026-12-05T10:00:00.000Z', data: { email_id: 'em_1', to: ['someone@example.test'] } })
const now = () => Math.floor(Date.now() / 1000)
const svixHeaders = (id: string, ts: number, signature: string) => ({
  'content-type': 'application/json',
  'svix-id': id,
  'svix-timestamp': String(ts),
  'svix-signature': signature,
})

describe('Resend', () => {
  it('accepts an event with a valid Svix signature', async () => {
    const ts = now()
    const out = await deliver('resend', { body: EMAIL_EVENT, headers: svixHeaders('msg_1', ts, svixSign('msg_1', ts, EMAIL_EVENT)) })
    expect(out.status).toBe(200)
    expect(out.json).toMatchObject({ received: true })
  })

  it('accepts one valid signature among several, as while a secret is rotated, and the webhook-* header names', async () => {
    const ts = now()
    const other = 'whsec_' + crypto.randomBytes(24).toString('base64')
    const signatures = `${svixSign('msg_2', ts, EMAIL_EVENT, other)} ${svixSign('msg_2', ts, EMAIL_EVENT)}`
    const out = await deliver('resend', { body: EMAIL_EVENT, headers: svixHeaders('msg_2', ts, signatures) })
    expect(out.status).toBe(200)

    const standard = await deliver('resend', {
      body: EMAIL_EVENT,
      headers: { 'content-type': 'application/json', 'webhook-id': 'msg_3', 'webhook-timestamp': String(ts), 'webhook-signature': svixSign('msg_3', ts, EMAIL_EVENT) },
    })
    expect(standard.status).toBe(200)
  })

  it('refuses a message older than five minutes, or dated more than five minutes ahead', async () => {
    const old = now() - 6 * 60
    const stale = await deliver('resend', { body: EMAIL_EVENT, headers: svixHeaders('msg_4', old, svixSign('msg_4', old, EMAIL_EVENT)) })
    expect(stale.status).toBe(401)

    const ahead = now() + 6 * 60
    const future = await deliver('resend', { body: EMAIL_EVENT, headers: svixHeaders('msg_5', ahead, svixSign('msg_5', ahead, EMAIL_EVENT)) })
    expect(future.status).toBe(401)
  })

  it('refuses a changed body, a signature made with another secret, and a missing header', async () => {
    const ts = now()
    const changed = await deliver('resend', {
      body: EMAIL_EVENT.replace('delivered', 'bounced'),
      headers: svixHeaders('msg_6', ts, svixSign('msg_6', ts, EMAIL_EVENT)),
    })
    expect(changed.status).toBe(401)

    const otherSecret = 'whsec_' + crypto.randomBytes(24).toString('base64')
    const wrongKey = await deliver('resend', { body: EMAIL_EVENT, headers: svixHeaders('msg_7', ts, svixSign('msg_7', ts, EMAIL_EVENT, otherSecret)) })
    expect(wrongKey.status).toBe(401)

    const { ['svix-id']: _omitted, ...withoutId } = svixHeaders('msg_8', ts, svixSign('msg_8', ts, EMAIL_EVENT))
    const missing = await deliver('resend', { body: EMAIL_EVENT, headers: withoutId })
    expect(missing.status).toBe(401)
  })

  it('takes a whsec_ signing secret through the key check', () => {
    expect(validateIntegrationKeyFormat('resend_webhook_secret', RESEND_SECRET)).toEqual({ ok: true })
    expect(validateIntegrationKeyFormat('resend_webhook_secret', 're_' + 'k'.repeat(20))).toMatchObject({ ok: false })
  })
})

// ── Unchanged: Stripe and any other provider ─────────────────────────────────

describe('Stripe and other providers, as before', () => {
  it('Stripe: a Stripe-Signature over t.body is accepted, a changed one refused', async () => {
    const body = JSON.stringify({ id: 'evt_1', type: 'customer.created', data: { object: { id: 'cus_1' } } })
    const t = now()
    const v1 = crypto.createHmac('sha256', STRIPE_SECRET).update(`${t}.${body}`, 'utf8').digest('hex')
    const ok = await deliver('stripe', { body, headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${v1}` } })
    expect(ok.status).toBe(200)

    const bad = await deliver('stripe', { body, headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${'0'.repeat(64)}` } })
    expect(bad.status).toBe(401)
  })

  it('another provider: X-Webhook-Signature, sha256= and the hex HMAC of the body, is accepted; a wrong one refused', async () => {
    const body = JSON.stringify({ hello: 'world' })
    const sig = 'sha256=' + crypto.createHmac('sha256', CUSTOM_SECRET).update(body, 'utf8').digest('hex')
    const ok = await deliver('custom', { body, headers: { 'content-type': 'application/json', 'x-webhook-signature': sig } })
    expect(ok.status).toBe(200)

    const bad = await deliver('custom', { body, headers: { 'content-type': 'application/json', 'x-webhook-signature': 'sha256=' + 'f'.repeat(64) } })
    expect(bad.status).toBe(401)
  })
})

// ── The connect step ─────────────────────────────────────────────────────────

describe('connecting a provider', () => {
  // allowReplan false: a refused call is answered as it is, never re-planned by a model.
  const connect = (params: Record<string, unknown>) =>
    executeAction({ action: 'STORE_INTEGRATION_KEY', params } as any, connectProjectId, undefined, 0, undefined, false)
  const stored = async () =>
    (await prisma.projectIntegrationKey.findMany({ where: { projectId: connectProjectId }, select: { integrationId: true } }))
      .map((r) => r.integrationId)
      .sort()

  it('stores Resend with its whsec_ signing secret, and names the receiver to add in Resend', async () => {
    const out = await connect({ integrationId: 'resend', apiKey: 're_' + crypto.randomBytes(12).toString('hex'), webhookSecret: RESEND_SECRET })

    expect(out.success).toBe(true)
    expect(await stored()).toEqual(expect.arrayContaining(['resend', 'resend_webhook_secret']))
    expect(out.message).toContain(`${PUBLIC_ORIGIN}/api/v1/${connectProjectId}/webhooks/resend`)
  })

  it('refuses a webhook secret for Twilio before storing anything, and says why', async () => {
    const before = await stored()
    const out = await connect({ integrationId: 'twilio', apiKey: `AC${crypto.randomBytes(16).toString('hex')}:${crypto.randomBytes(16).toString('hex')}:+15550003333`, webhookSecret: 'anything' })

    expect(out.success).toBe(false)
    expect(out.message).toMatch(/auth token/)
    expect(await stored()).toEqual(before)
  })

  it("tells the agent where Twilio's receiver is, how it checks requests and what identifies one", async () => {
    const out = await connect({ integrationId: 'twilio', apiKey: `AC${crypto.randomBytes(16).toString('hex')}:${crypto.randomBytes(16).toString('hex')}:+15550003333` })

    expect(out.success).toBe(true)
    expect(out.message).toContain(`${PUBLIC_ORIGIN}/api/v1/${connectProjectId}/webhooks/twilio`)
    expect(out.message).toMatch(/MessageSid/)
  })
})

/**
 * A NEW SERVER KEY GETS ITS PLAN'S RATE
 * ====================================
 * Every key was created with 1,000 requests an hour unless its creator named a
 * rate, below even Free's per-minute ceiling, while Pricing said API requests
 * are unlimited (production audit 2026-12-05, W1). A server key, held by one
 * caller, now gets the most its plan lets one key go, per minute; a browser key
 * keeps the schema's default, which is what gives it the per-address burst
 * brake. Existing server keys still on the old default move once, at release,
 * and a rate anyone set by hand stays as it is.
 *
 * Real sessions, projects and keys. Stubbed: the plan (OSS has none) and the
 * organization half of project access, as in key-responses-say-what-the-key-is.
 */
import { randomBytes, randomUUID } from 'crypto'

jest.mock('@cloud/project-access', () => {
  try {
    return jest.requireActual('@/lib/cloud/project-access')
  } catch {
    return {
      async organizationRoleForProject() {
        return null
      },
      async organizationProjectClauses() {
        return []
      },
    }
  }
})

let ceiling: number | null = 60
jest.mock('@/lib/entitlements', () => {
  const actual = jest.requireActual('@/lib/entitlements')
  return { ...actual, getAccountEntitlements: jest.fn(async () => ({ planName: 'SANDBOX', apiRateLimitPerMin: ceiling })) }
})

import '@/tests/helpers/real-web-standard'
import { prisma } from '@/lib/db/prisma'
import { createSession } from '@/lib/auth/session'
import { raiseDefaultServerKeyRates } from '@/lib/quota/raise-default-key-rates'

let ownerId = ''
let token = ''
let projectId = ''
const ORIGINAL_EDITION = process.env.BACKENLY_EDITION

function request(body: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, 'x-project-id': projectId }
  const searchParams = new URLSearchParams({ projectId })
  return {
    method: 'POST',
    url: `http://localhost:3000/api/api-keys?${searchParams}`,
    nextUrl: { pathname: '/api/api-keys', searchParams, origin: 'http://localhost:3000' },
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    cookies: { get: () => undefined },
    json: async () => body,
  } as any
}

async function create(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/api-keys/route')
  const res: any = await POST(request({ projectId, ...body }))
  expect(res.status).toBe(201)
  const { apiKey } = await res.json()
  return prisma.apiKey.findUniqueOrThrow({ where: { id: apiKey.id }, select: { rateLimit: true, rateLimitWindow: true } })
}

/** A key written as an older release left it. */
async function seedKey(over: { serviceRole: boolean; rateLimit: number; rateLimitWindow: number; scope?: string; expiresAt?: Date }) {
  const raw = `${over.serviceRole ? 'svc' : 'proj'}_live_${randomBytes(24).toString('hex')}`
  const row = await prisma.apiKey.create({
    data: {
      name: 'Older key',
      keyHash: raw,
      keyPrefix: raw.slice(0, 12),
      keyType: 'public',
      role: over.serviceRole ? 'service' : 'client',
      permissions: ['read', 'write'],
      capabilities: [],
      serviceRole: over.serviceRole,
      scope: over.scope ?? 'runtime',
      projectId,
      userId: ownerId,
      rateLimit: over.rateLimit,
      rateLimitWindow: over.rateLimitWindow,
      expiresAt: over.expiresAt ?? null,
    },
    select: { id: true },
  })
  return row.id
}

const rateOf = (id: string) => prisma.apiKey.findUniqueOrThrow({ where: { id }, select: { rateLimit: true, rateLimitWindow: true } })

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  const email = `key-rate-${randomUUID()}@example.test`
  ownerId = (await prisma.user.create({ data: { email, name: 'Key rate' }, select: { id: true } })).id
  token = (await createSession(ownerId, email, 'user')).token
  projectId = (await prisma.project.create({ data: { name: `key-rate-${randomUUID().slice(0, 8)}`, userId: ownerId }, select: { id: true } })).id
})

afterEach(() => {
  ceiling = 60
})

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.session.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  if (ORIGINAL_EDITION === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = ORIGINAL_EDITION
})

describe('creating a key', () => {
  it("gives a server key its plan's rate per minute when no rate is named", async () => {
    expect(await create({ name: 'worker', role: 'admin', serviceRole: true })).toEqual({ rateLimit: 60, rateLimitWindow: 60 })
  })

  it('gives a server key 1,000 a minute where no plan sets a ceiling, as on a self-hosted install', async () => {
    ceiling = null
    expect(await create({ name: 'self-hosted worker', role: 'admin', serviceRole: true })).toEqual({ rateLimit: 1000, rateLimitWindow: 60 })
  })

  it("keeps a browser key on the schema's default, which is its per-address burst brake", async () => {
    expect(await create({ name: 'browser', role: 'client', serviceRole: false })).toEqual({ rateLimit: 1000, rateLimitWindow: 3600 })
  })

  it('keeps a rate the creator names', async () => {
    expect(await create({ name: 'slow worker', role: 'admin', serviceRole: true, rateLimit: 30, rateLimitWindow: 60 })).toEqual({
      rateLimit: 30,
      rateLimitWindow: 60,
    })
  })
})

describe('the release step for existing keys', () => {
  it('moves only server keys still on 1,000 an hour, and reports before it writes', async () => {
    const untouched = await seedKey({ serviceRole: true, rateLimit: 1000, rateLimitWindow: 3600 })
    const setByHand = await seedKey({ serviceRole: true, rateLimit: 300, rateLimitWindow: 60 })
    const browser = await seedKey({ serviceRole: false, rateLimit: 1000, rateLimitWindow: 3600 })
    const agent = await seedKey({ serviceRole: true, rateLimit: 1000, rateLimitWindow: 3600, scope: 'mcp' })
    const expired = await seedKey({ serviceRole: true, rateLimit: 1000, rateLimitWindow: 3600, expiresAt: new Date(Date.now() - 60_000) })

    const dryRun = await raiseDefaultServerKeyRates({ apply: false })
    expect(dryRun.moved).toBe(0)
    expect(dryRun.byRate['60 per 60 s']).toBeGreaterThanOrEqual(1)
    expect(await rateOf(untouched)).toEqual({ rateLimit: 1000, rateLimitWindow: 3600 })

    const applied = await raiseDefaultServerKeyRates({ apply: true })
    expect(applied.moved).toBeGreaterThanOrEqual(1)

    expect(await rateOf(untouched)).toEqual({ rateLimit: 60, rateLimitWindow: 60 })
    expect(await rateOf(setByHand)).toEqual({ rateLimit: 300, rateLimitWindow: 60 })
    expect(await rateOf(browser)).toEqual({ rateLimit: 1000, rateLimitWindow: 3600 })
    expect(await rateOf(agent)).toEqual({ rateLimit: 1000, rateLimitWindow: 3600 })
    expect(await rateOf(expired)).toEqual({ rateLimit: 1000, rateLimitWindow: 3600 })
  })
})

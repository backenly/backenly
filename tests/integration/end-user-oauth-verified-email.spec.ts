/**
 * AN END USER'S PROVIDER SIGN-IN USES ONLY AN ADDRESS THE PROVIDER VERIFIED (#1123)
 * ===============================================================================
 *
 * The callback links accounts by address. An address the provider never
 * verified would sign its claimant in to whichever account already holds it, so
 * it counts as no address: without a verified one, a person signs in only to
 * the account their provider identity is already linked to. An address the
 * provider did verify counts as verified here too, and where a verified email
 * is required, whoever held the account without proving it no longer does.
 *
 * A real provisioned project and the runtime app (server/app.ts) against real
 * PostgreSQL. The providers' own endpoints are the only thing stubbed.
 */

jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'BUILDER' }) }
})
jest.mock('@/lib/postgrest/registration', () => {
  const actual = jest.requireActual('@/lib/postgrest/registration')
  return {
    ...actual,
    registerSchemaByName: async (schema: string) => ({ registered: true, schema }),
    ensureSchemaRegistered: async (projectId: string) => ({ registered: true, schema: `workspace_${projectId}` }),
    unregisterSchema: async () => {},
  }
})

import '@/tests/helpers/real-web-standard'

import http from 'http'
import type { AddressInfo } from 'net'
import crypto, { randomUUID } from 'crypto'
import { spawnSync } from 'child_process'

import app from '@/server/app'
import { signState } from '@/server/routes/oauth'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { resolveEndUserFromToken } from '@/server/lib/end-user-identity'
import { addEmailVerifiedColumn } from '@/lib/services/end-user-auth-flows'
import { providerLinks, resetProviderLinks } from '@/lib/services/end-user-provider-links'
import { WorkspaceOAuthService } from '@/lib/services/workspaceOAuth'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { AUTH_LIMITS } from '@/lib/security/auth-rate-limit'

const PASSWORD = 'Correct-Horse-9-staple'
const PROVIDERS = ['google', 'github', 'discord', 'facebook'] as const
type Provider = (typeof PROVIDERS)[number]

let server: http.Server
let base: string
let ownerId: string
let projectId: string
let schema: string
let jwtSecret: string
let realFetch: typeof fetch
let savedOauthKey: string | undefined
let ip = 0
const originalEdition = process.env.BACKENLY_EDITION
/** What each provider endpoint answers, by URL without its query. */
let answers: Record<string, { status?: number; body: unknown }> = {}

const address = (label: string) => `${label}-${crypto.randomBytes(5).toString('hex')}@example.test`
const newId = () => String(crypto.randomInt(1_000_000, 2_000_000_000))

const TOKEN_URLS = [
  'https://oauth2.googleapis.com/token',
  'https://github.com/login/oauth/access_token',
  'https://discord.com/api/oauth2/token',
  'https://graph.facebook.com/v19.0/oauth/access_token',
]

/** The provider's profile answer for an identity whose address it did or did not verify. */
function profile(provider: Provider, id: string, email: string, verified: boolean): typeof answers {
  if (provider === 'google') {
    return { 'https://www.googleapis.com/oauth2/v3/userinfo': { body: { sub: id, email, email_verified: verified, name: 'P' } } }
  }
  if (provider === 'github') {
    return {
      // The profile's address carries no flag, so it must not count on its own.
      'https://api.github.com/user': { body: { id: Number(id), login: 'p', email } },
      'https://api.github.com/user/emails': { body: [{ email, primary: true, verified }] },
    }
  }
  if (provider === 'discord') {
    return { 'https://discord.com/api/users/@me': { body: { id, email, verified, username: 'p' } } }
  }
  // Facebook leaves out an address it has not confirmed.
  return { 'https://graph.facebook.com/me': { body: { id, name: 'P', ...(verified ? { email } : {}) } } }
}

async function callback(provider: Provider, given: typeof answers, from?: string) {
  answers = given
  const state = signState({ projectId, nonce: randomUUID(), iat: Date.now() }, jwtSecret)
  const res = await realFetch(
    `${base}/api/v1/${projectId}/auth/${provider}/callback?code=provider-code&state=${encodeURIComponent(state)}`,
    { redirect: 'manual', headers: from ? { 'x-forwarded-for': from } : {} },
  )
  return { status: res.status, headers: res.headers, body: (await res.json().catch(() => ({}))) as any }
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  ip++
  const res = await realFetch(`${base}/api/v1/${projectId}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.94.0.${ip % 250}`, ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
}

const signIn = (email: string) => post('/auth/signin', { email, password: PASSWORD })
const usersWith = (email: string) =>
  prisma.$queryRawUnsafe<Array<{ id: string; oauth_id: string | null; email_verified: boolean }>>(
    `SELECT id::text AS id, oauth_id, email_verified FROM "${schema}"."users" WHERE LOWER(email) = LOWER($1)`,
    email,
  )
const setAuthConfig = (data: { requireEmailVerification?: boolean; signUpMode?: string }) =>
  prisma.projectAuthConfig.upsert({ where: { projectId }, create: { projectId, ...data }, update: data })
const requireVerified = (required: boolean) => setAuthConfig({ requireEmailVerification: required })

const setUser = (email: string, set: string) => prisma.$executeRawUnsafe(`UPDATE "${schema}"."users" SET ${set} WHERE email = $1`, email)

async function signUp(email: string): Promise<string> {
  const r = await post('/auth/signup', { email, password: PASSWORD })
  expect(r.status).toBe(201)
  return r.body.data.user.id
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  ownerId = (await prisma.user.create({ data: { email: `oauth-verified-${crypto.randomBytes(6).toString('hex')}@example.test` } })).id
  const project = await createProvisionedProject({ name: 'oauth-verified-email', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
  jwtSecret = (await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { jwtSecret: true } })).jwtSecret!

  savedOauthKey = process.env.OAUTH_ENCRYPTION_KEY
  process.env.OAUTH_ENCRYPTION_KEY = savedOauthKey || crypto.randomBytes(32).toString('hex')
  for (const provider of PROVIDERS) {
    await WorkspaceOAuthService.upsertConfig(projectId, { provider, clientId: 'client', clientSecret: 'secret' })
  }

  realFetch = globalThis.fetch
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = (typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url).split('?')[0]
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (TOKEN_URLS.includes(url)) return json({ access_token: 'provider-access', token_type: 'Bearer' })
    if (answers[url]) return json(answers[url].body, answers[url].status)
    return realFetch(input, init)
  })

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  // The table and its verification column, as a project that requires it has them.
  await signUp(address('first'))
  await addEmailVerifiedColumn(projectId, schema)
  // And the provider columns, which the first provider sign-in adds.
  expect((await callback('google', profile('google', newId(), address('first-oauth'), true))).status).toBe(200)
}, 180_000)

afterAll(async () => {
  jest.restoreAllMocks()
  await flushRecordedRequests().catch(() => {})
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  if (ownerId) {
    await prisma.workspaceOAuthConfig.deleteMany({ where: { projectId } }).catch(() => {})
    await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  }
  if (savedOauthKey === undefined) delete process.env.OAUTH_ENCRYPTION_KEY
  else process.env.OAUTH_ENCRYPTION_KEY = savedOauthKey
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
}, 120_000)

describe.each(PROVIDERS)('%s', (provider) => {
  it('does not sign an unverified address in to the account that holds it', async () => {
    const victim = address(`${provider}-victim`)
    await signUp(victim)
    const r = await callback(provider, profile(provider, newId(), victim, false))
    expect(r.status).toBe(403)
    expect(r.body).toMatchObject({ success: false, code: 'EMAIL_NOT_VERIFIED' })
    expect(r.body.token).toBeUndefined()
    expect(await usersWith(victim)).toEqual([expect.objectContaining({ oauth_id: null })])
  }, 60_000)

  it('creates no account for an unverified address', async () => {
    const stranger = address(`${provider}-stranger`)
    expect((await callback(provider, profile(provider, newId(), stranger, false))).status).toBe(403)
    expect(await usersWith(stranger)).toHaveLength(0)
  }, 60_000)

  it('signs a returning person in to their own account without a verified address, and links nothing by the one it claims', async () => {
    const id = newId()
    const email = address(`${provider}-returning`)
    const first = await callback(provider, profile(provider, id, email, true))
    const victim = address(`${provider}-claimed`)
    await signUp(victim)
    const again = await callback(provider, profile(provider, id, victim, false))
    expect(again.status).toBe(200)
    expect(again.body.user).toMatchObject({ id: first.body.user.id, email })
    expect(await usersWith(victim)).toEqual([expect.objectContaining({ oauth_id: null })])
  }, 60_000)

  it('signs up a verified address as verified, and refreshes its session where that is required', async () => {
    const email = address(`${provider}-new`)
    const r = await callback(provider, profile(provider, newId(), email.toUpperCase(), true))
    expect(r.status).toBe(200)
    expect(await usersWith(email)).toEqual([expect.objectContaining({ id: r.body.user.id, email_verified: true })])
    await requireVerified(true)
    try {
      const refreshed = await post('/auth/refresh-token', {}, { authorization: `Bearer ${r.body.token}` })
      expect(refreshed.status).toBe(200)
    } finally {
      await requireVerified(false)
    }
  }, 60_000)
})

describe('GitHub', () => {
  it('takes the verified address, not the one shown on the profile', async () => {
    const victim = address('gh-shown')
    const own = address('gh-own')
    await signUp(victim)
    const r = await callback('github', {
      'https://api.github.com/user': { body: { id: 77_001, login: 'p', email: victim } },
      'https://api.github.com/user/emails': {
        body: [
          { email: victim, primary: true, verified: false },
          { email: own, primary: false, verified: true },
        ],
      },
    })
    expect(r.status).toBe(200)
    expect(r.body.user.email).toBe(own)
  }, 60_000)

  it('takes the address shown on the profile once the list says it is verified', async () => {
    const shown = address('gh-public')
    const id = await signUp(shown)
    const r = await callback('github', {
      'https://api.github.com/user': { body: { id: Number(newId()), login: 'p', email: shown } },
      'https://api.github.com/user/emails': {
        body: [
          { email: address('gh-primary'), primary: true, verified: true },
          { email: shown, primary: false, verified: true },
        ],
      },
    })
    expect(r).toMatchObject({ status: 200, body: { user: { id, email: shown } } })
  }, 60_000)

  it.each(['open', 'closed'])('finds an account by any address it verified, the first of them before the rest (sign-up %s)', async (signUpMode) => {
    const [first, second] = [address('gh-first'), address('gh-second')]
    const secondId = await signUp(second)
    const person = () => ({
      'https://api.github.com/user': { body: { id: Number(newId()), login: 'p', email: null } },
      'https://api.github.com/user/emails': {
        body: [
          { email: second, primary: false, verified: true },
          { email: first, primary: true, verified: true },
        ],
      },
    })
    await setAuthConfig({ signUpMode })
    try {
      expect(await callback('github', person())).toMatchObject({ status: 200, body: { user: { id: secondId } } })
    } finally {
      await setAuthConfig({ signUpMode: 'open' })
    }
    const firstId = await signUp(first)
    expect(await callback('github', person())).toMatchObject({ status: 200, body: { user: { id: firstId } } })
  }, 60_000)

  it('does not read an outage of its address list as an unverified address', async () => {
    const r = await callback('github', {
      'https://api.github.com/user': { body: { id: Number(newId()), login: 'p', email: address('gh-outage') } },
      'https://api.github.com/user/emails': { status: 502, body: { message: 'Bad Gateway' } },
    })
    expect(r.status).toBe(500)
    expect(r.body.code).not.toBe('EMAIL_NOT_VERIFIED')
  }, 60_000)

  it('refuses when it will not list the addresses', async () => {
    const r = await callback('github', {
      'https://api.github.com/user': { body: { id: 77_002, login: 'p', email: address('gh-noscope') } },
      'https://api.github.com/user/emails': { status: 404, body: { message: 'Not Found' } },
    })
    expect(r).toMatchObject({ status: 403, body: { code: 'EMAIL_NOT_VERIFIED' } })
  }, 60_000)
})

describe('the address is asked for whatever scopes the project set', () => {
  it.each<[Provider, string[], string]>([
    ['google', ['openid'], 'openid email'],
    ['github', ['read:user'], 'read:user user:email'],
    ['discord', ['identify'], 'identify email'],
    ['facebook', ['public_profile'], 'public_profile,email'],
    // Scopes that already cover it are sent as they are, and so are the defaults.
    ['google', ['https://www.googleapis.com/auth/userinfo.email'], 'https://www.googleapis.com/auth/userinfo.email'],
    ['github', ['repo', 'user'], 'repo user'],
    ['google', [], 'openid email profile'],
    ['github', [], 'read:user user:email'],
    ['discord', [], 'identify email'],
    ['facebook', [], 'email,public_profile'],
  ])('%s with %j', async (provider, scopes, asked) => {
    const config = { provider, clientId: 'client', clientSecret: 'secret' }
    await WorkspaceOAuthService.upsertConfig(projectId, { ...config, scopes })
    try {
      const res = await realFetch(`${base}/api/v1/${projectId}/auth/${provider}`, { redirect: 'manual' })
      expect(res.status).toBe(302)
      expect(new URL(res.headers.get('location')!).searchParams.get('scope')).toBe(asked)
    } finally {
      await WorkspaceOAuthService.upsertConfig(projectId, config)
    }
  }, 60_000)
})

it('never reads a provider error as a profile', async () => {
  const email = address('error-body')
  const r = await callback('google', {
    'https://www.googleapis.com/oauth2/v3/userinfo': { status: 401, body: { sub: newId(), email, email_verified: true } },
  })
  expect(r.status).toBe(500)
  expect(r.body.token).toBeUndefined()
  expect(await usersWith(email)).toHaveLength(0)
}, 60_000)

describe('which account signs in', () => {
  it('matches an identity by its provider as well as its id', async () => {
    const id = newId()
    const first = await callback('discord', profile('discord', id, address('same-id-discord'), true))
    const second = await callback('github', profile('github', id, address('same-id-github'), true))
    expect([first.status, second.status]).toEqual([200, 200])
    expect(second.body.user.id).not.toBe(first.body.user.id)
  }, 60_000)

  it('keeps a returning identity on its own account when its new address names another', async () => {
    const id = newId()
    const first = await callback('google', profile('google', id, address('mover'), true))
    const other = address('other')
    const otherId = await signUp(other)
    const again = await callback('google', profile('google', id, other, true))
    expect(again.body.user.id).toBe(first.body.user.id)
    expect(again.body.user.id).not.toBe(otherId)
  }, 60_000)

  it('signs an identity two accounts hold in to the one with its address', async () => {
    const id = newId()
    const emails = [address('twin-a'), address('twin-b')]
    for (const email of emails) {
      await signUp(email)
      await setUser(email, `oauth_provider = 'google', oauth_id = '${id}'`)
    }
    for (const email of [...emails, ...emails]) {
      expect((await callback('google', profile('google', id, email, true))).body.user.email).toBe(email)
    }
    // And always in to the same one when the provider confirms neither.
    const picked = new Set<string>()
    for (let i = 0; i < 4; i++) picked.add((await callback('google', profile('google', id, emails[0], false))).body.user.email)
    expect(picked.size).toBe(1)
  }, 60_000)

  it('where a verified email is required, signs nobody in to an account whose address is not', async () => {
    const id = newId()
    const email = address('unproven')
    await callback('google', profile('google', id, email, true))
    await setUser(email, 'email_verified = FALSE')
    await requireVerified(true)
    try {
      // Neither no address nor another one proves this account's.
      for (const given of [profile('google', id, email, false), profile('google', id, address('another'), true)]) {
        const refused = await callback('google', given)
        expect(refused).toMatchObject({ status: 403, body: { code: 'EMAIL_NOT_VERIFIED' } })
        expect(refused.body.error).toMatch(/new verification email/)
        expect(refused.body.token).toBeUndefined()
      }
      await setUser(email, 'is_blocked = TRUE')
      expect((await callback('google', profile('google', id, email, false))).body.code).toBe('FORBIDDEN')
      await setUser(email, 'is_blocked = FALSE')
      expect((await callback('google', profile('google', id, email, true))).status).toBe(200)
    } finally {
      await requireVerified(false)
    }
  }, 60_000)

  it('where a verified email is required, still opens the account whose address the provider verified', async () => {
    const id = newId()
    const [old, current] = [address('old-address'), address('current-address')]
    await callback('google', profile('google', id, old, true))
    await setUser(old, 'email_verified = FALSE')
    const currentId = await signUp(current)
    await requireVerified(true)
    try {
      const r = await callback('google', profile('google', id, current, true))
      expect(r).toMatchObject({ status: 200, body: { user: { id: currentId } } })
      expect(await usersWith(old)).toEqual([expect.objectContaining({ email_verified: false })])
    } finally {
      await requireVerified(false)
    }
  }, 60_000)

  it("proves an account's address with any that GitHub verified, not only the primary", async () => {
    const id = newId()
    const email = address('gh-former-primary')
    await callback('github', profile('github', id, email, true))
    await setUser(email, 'email_verified = FALSE')
    await requireVerified(true)
    try {
      const r = await callback('github', {
        'https://api.github.com/user': { body: { id: Number(id), login: 'p', email: null } },
        'https://api.github.com/user/emails': {
          body: [
            { email: address('gh-new-primary'), primary: true, verified: true },
            { email, primary: false, verified: true },
          ],
        },
      })
      expect(r).toMatchObject({ status: 200, body: { user: { email } } })
      expect(await usersWith(email)).toEqual([expect.objectContaining({ email_verified: true })])
    } finally {
      await requireVerified(false)
    }
  }, 60_000)

  it("does not verify an account's address from an identity that proved a different one", async () => {
    const id = newId()
    const email = address('changed')
    await callback('google', profile('google', id, email, true))
    await setUser(email, 'email_verified = FALSE')
    expect((await callback('google', profile('google', id, address('elsewhere'), true))).status).toBe(200)
    expect(await usersWith(email)).toEqual([expect.objectContaining({ email_verified: false })])
  }, 60_000)
})

describe('signing in to an account whose address nobody had proven', () => {
  it.each([
    { required: true, linked: false, what: 'where a verified email is required, ends its password and sessions' },
    { required: true, linked: true, what: 'where a verified email is required, ends its password and sessions' },
    { required: false, linked: false, what: 'where none is required, leaves the password and sessions that were working' },
    { required: false, linked: true, what: 'where none is required, leaves the password and sessions that were working' },
  ])('$what (linked before: $linked)', async ({ required, linked }) => {
    const email = address('squatted')
    const id = await signUp(email)
    const before = await signIn(email)
    expect(before.status).toBe(200)
    const identity = newId()
    await setUser(email, 'email_verified = FALSE')
    // As sign-ins before #1123 left it: the owner's identity, on an account still unverified.
    if (linked) await setUser(email, `oauth_provider = 'google', oauth_id = '${identity}'`)
    await requireVerified(required)
    try {
      expect((await signIn(email)).status).toBe(required ? 403 : 200)
      const owner = await callback('google', profile('google', identity, email, true))
      expect(owner.status).toBe(200)
      expect(owner.body.user.id).toBe(id)
      expect(await usersWith(email)).toEqual([expect.objectContaining({ oauth_id: identity, email_verified: true })])
      expect((await signIn(email)).status).toBe(required ? 401 : 200)
      expect((await resolveEndUserFromToken(projectId, before.body.data.token)) === null).toBe(required)
      await expect(resolveEndUserFromToken(projectId, owner.body.token)).resolves.toMatchObject({ userId: id })
    } finally {
      await requireVerified(false)
    }
  }, 60_000)

  it.each([
    ['TEXT', 'password_hash = password, password = NULL'],
    ["TEXT NOT NULL DEFAULT ''", 'password_hash = password, password = NULL'],
    // Not columns a password can be in, or be replaced in.
    ["VARCHAR(32) NOT NULL DEFAULT ''", 'oauth_id = NULL'],
    ['BYTEA', 'oauth_id = NULL'],
    ['TEXT GENERATED ALWAYS AS (password) STORED', 'oauth_id = NULL'],
  ])('ends the password whichever column holds it (password_hash %s)', async (definition, held) => {
    const email = address('second-column')
    await signUp(email)
    await prisma.$executeRawUnsafe(`ALTER TABLE "${schema}"."users" ADD COLUMN password_hash ${definition}`)
    try {
      await setUser(email, held)
      expect((await signIn(email)).status).toBe(200)
      await setUser(email, 'email_verified = FALSE')
      await requireVerified(true)
      expect((await callback('google', profile('google', newId(), email, true))).status).toBe(200)
      expect((await signIn(email)).status).toBe(401)
    } finally {
      await requireVerified(false)
      await prisma.$executeRawUnsafe(`ALTER TABLE "${schema}"."users" DROP COLUMN password_hash`)
    }
  }, 60_000)

  it('leaves a password working where the table never recorded an answer, as sign-in does', async () => {
    const email = address('unrecorded')
    await signUp(email)
    await prisma.$executeRawUnsafe(`ALTER TABLE "${schema}"."users" ALTER COLUMN email_verified DROP NOT NULL`)
    await setUser(email, 'email_verified = NULL')
    await requireVerified(true)
    try {
      expect((await signIn(email)).status).toBe(200)
      expect((await callback('google', profile('google', newId(), email, true))).status).toBe(200)
      expect(await usersWith(email)).toEqual([expect.objectContaining({ email_verified: true })])
      expect((await signIn(email)).status).toBe(200)
    } finally {
      await requireVerified(false)
    }
  }, 60_000)

  it('leaves the password of a verified account working', async () => {
    const email = address('own-password')
    await signUp(email)
    await requireVerified(true)
    try {
      expect((await callback('google', profile('google', newId(), email, true))).status).toBe(200)
      expect((await signIn(email)).status).toBe(200)
    } finally {
      await requireVerified(false)
    }
  }, 60_000)
})

describe('a table that keeps something else in email_verified', () => {
  it.each([
    ['the time it was verified', 'TIMESTAMPTZ', null],
    ['an answer it computes', 'BOOLEAN GENERATED ALWAYS AS (is_blocked) STORED', 'false'],
  ])('still signs its people in, and leaves %s alone', async (_what, definition, kept) => {
    const table = `"${schema}"."users"`
    const email = address('own-column')
    const id = await signUp(email)
    const identity = newId()
    await prisma.$executeRawUnsafe(`ALTER TABLE ${table} RENAME COLUMN email_verified TO email_verified_kept`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${table} ADD COLUMN email_verified ${definition}`)
    try {
      // Linked by the address, then found by the identity.
      for (const _time of ['first', 'second']) {
        const r = await callback('google', profile('google', identity, email, true))
        expect(r).toMatchObject({ status: 200, body: { user: { id } } })
        // As text: a query already run keeps the column's old type.
        const row = await prisma.$queryRawUnsafe(
          `SELECT oauth_id, email_verified::text AS kept FROM ${table} WHERE email = $1`, email)
        expect(row).toEqual([{ oauth_id: identity, kept }])
      }
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE ${table} DROP COLUMN email_verified`)
      await prisma.$executeRawUnsafe(`ALTER TABLE ${table} RENAME COLUMN email_verified_kept TO email_verified`)
    }
  }, 60_000)
})

describe('links made while an unverified address was enough', () => {
  /** An account somebody else's Discord identity is linked to, and the session that identity has. */
  const intrudedOn = async (label: string) => {
    const email = address(label)
    const id = await signUp(email)
    const intruder = newId()
    await setUser(email, `oauth_provider = 'discord', oauth_id = '${intruder}'`)
    const enter = () => callback('discord', profile('discord', intruder, email, false))
    const entered = await enter()
    expect(entered.body.user.id).toBe(id)
    return { email, id, intruder, enter, session: entered.body.token as string }
  }
  const signedIn = async (token: string) => (await resolveEndUserFromToken(projectId, token)) !== null
  const linkOf = (email: string) =>
    prisma.$queryRawUnsafe(`SELECT oauth_provider, oauth_id FROM "${schema}"."users" WHERE email = $1`, email)
  const script = (...args: string[]) =>
    spawnSync(process.execPath, [require.resolve('tsx/cli'), '--tsconfig', 'tsconfig.json', 'scripts/reset-provider-links.ts', ...args], {
      env: process.env,
      encoding: 'utf8',
    })

  it('are ended and signed out, and their owners link again by an address the provider verified', async () => {
    const victim = await intrudedOn('linked-by-another')
    const onFacebook = newId()
    const facebook = await callback('facebook', profile('facebook', onFacebook, address('on-facebook'), true))
    const unlinked = address('never-linked')
    await signUp(unlinked)
    const passwordSession = (await signIn(unlinked)).body.data.token
    const { facebook: kept, ...before } = await providerLinks(projectId)
    const ended = Object.values(before).reduce((sum, n) => sum + n, 0)

    expect(await resetProviderLinks(projectId)).toEqual({ signedOut: ended + kept, unlinked: ended, failed: [] })

    expect(await providerLinks(projectId)).toEqual({ facebook: kept })
    // The account still names its provider, as the console and the admin API show it.
    expect(await linkOf(victim.email)).toEqual([{ oauth_provider: 'discord', oauth_id: `reset:${victim.intruder}` }])
    expect(await signedIn(victim.session)).toBe(false)
    expect((await victim.enter()).status).toBe(403)
    // The account, its password and everyone else's session stay.
    expect((await signIn(victim.email)).status).toBe(200)
    expect((await callback('google', profile('google', newId(), victim.email, true))).body.user.id).toBe(victim.id)
    expect((await callback('facebook', profile('facebook', onFacebook, victim.email, false))).body.user.id).toBe(facebook.body.user.id)
    expect(await signedIn(passwordSession)).toBe(true)
  }, 120_000)

  it("are ended whatever the table's own rules allow, and one account that cannot change holds up no other", async () => {
    const table = `"${schema}"."users"`
    const [noPassword, refused, last] = [await intrudedOn('no-password'), await intrudedOn('refused'), await intrudedOn('last')]
    await setUser(noPassword.email, 'password = NULL')
    await prisma.$executeRawUnsafe(`ALTER TABLE ${table} ADD CONSTRAINT has_login CHECK (password IS NOT NULL OR oauth_id IS NOT NULL) NOT VALID`)
    await prisma.$executeRawUnsafe(`ALTER TABLE ${table} ADD CONSTRAINT own_rule CHECK (email NOT LIKE 'refused-%') NOT VALID`)
    try {
      const done = await resetProviderLinks(projectId)
      expect(done.failed).toEqual([{ id: refused.id, reason: expect.stringContaining('own_rule') }])
      expect(await providerLinks(projectId)).toMatchObject({ discord: 1 })
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE ${table} DROP CONSTRAINT has_login, DROP CONSTRAINT own_rule`)
    }
    for (const account of [noPassword, refused, last]) expect(await signedIn(account.session)).toBe(false)
    expect((await noPassword.enter()).status).toBe(403)
    expect((await last.enter()).status).toBe(403)
    await resetProviderLinks(projectId)
    expect((await refused.enter()).status).toBe(403)
  }, 120_000)

  it('are ended by the script only when told to, for the project it is given', async () => {
    const linked = await intrudedOn('counted')
    // Its owner removed this link by hand, and left the session it had started.
    const byHand = await intrudedOn('by-hand')
    await setUser(byHand.email, 'oauth_provider = NULL, oauth_id = NULL')
    const owner = (await signIn(byHand.email)).body.data.token
    const before = await providerLinks(projectId)

    const dryRun = script(`--project=${projectId}`)
    expect(dryRun.stdout).toMatch(new RegExp(`Dry run: nothing is changed[^]*${projectId}  linked accounts: .*discord ${before.discord}[^]*\\n1 project`))
    // Read past, any of these would reset every project.
    for (const args of [['--project'], ['--project', ''], ['--projct', projectId], [projectId]]) {
      expect(script('--apply', ...args).status).toBe(1)
    }
    expect(await providerLinks(projectId)).toEqual(before)
    expect([await signedIn(linked.session), await signedIn(byHand.session)]).toEqual([true, true])

    // A deleted project can be restored, with its links.
    await prisma.project.update({ where: { id: projectId }, data: { deletedAt: new Date() } })
    try {
      const applied = script(`--project=${projectId}`, '--apply')
      expect({ status: applied.status, stdout: applied.stdout }).toEqual({
        status: 0,
        stdout: expect.stringMatching(/\n1 project\(s\), 1 with linked accounts: .* 0 failure\(s\)\./),
      })
    } finally {
      await prisma.project.update({ where: { id: projectId }, data: { deletedAt: null } })
    }
    expect(await providerLinks(projectId)).toEqual({ facebook: before.facebook })
    expect([await signedIn(linked.session), await signedIn(byHand.session), await signedIn(owner)]).toEqual([false, false, true])
  }, 120_000)
})

it('holds one address to the ceiling on callbacks, before the provider is asked anything', async () => {
  const [busy, other] = ['203.0.113.77', '203.0.113.78']
  const exchanges = () =>
    (globalThis.fetch as unknown as jest.Mock).mock.calls.filter(([input]) => TOKEN_URLS.includes(String(input).split('?')[0])).length
  // A callback with no code is refused at once, and counted like any other.
  const url = `${base}/api/v1/${projectId}/auth/google/callback`
  for (let sent = 0; sent < AUTH_LIMITS.oauthCallback.ip.limit; sent += 25) {
    const batch = await Promise.all(Array.from({ length: 25 }, () => realFetch(url, { headers: { 'x-forwarded-for': busy } })))
    expect(batch.map((r) => r.status)).toEqual(Array(25).fill(400))
  }

  const before = exchanges()
  const refused = await callback('google', profile('google', newId(), address('busy'), true), busy)
  expect(refused).toMatchObject({ status: 429, body: { success: false, code: 'RATE_LIMITED' } })
  expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
  expect(exchanges()).toBe(before)

  expect((await callback('google', profile('google', newId(), address('quiet'), true), other)).status).toBe(200)
}, 60_000)

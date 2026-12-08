/**
 * DELETING AN ACCOUNT WAITS FOR ITS PLAN TO END
 * ============================================
 * Deleting an account removed the user and, with it, its subscription rows,
 * without stopping the payment provider: the plan kept charging an account
 * that no longer existed, later payment events found no row and were dropped,
 * and money paid in advance went with it (production audit 2026-12-05, B2).
 * Deleting an organization already refused while a plan was live.
 *
 * The edition says what has to be settled first (lib/entitlements
 * accountDeletionBlocker: Cloud's billing, nothing on a deployment that bills
 * nobody). Here it is stubbed for one account, which is all this route can
 * see of it; Cloud's own suite proves what it reads.
 *
 * Real sessions and accounts. Only requireUser's cookie read is replaced
 * (next/headers cannot run under jest), as in
 * deletion-asks-for-name-and-sign-in.spec.ts.
 */

import { randomUUID } from 'crypto'

let currentToken = ''
jest.mock('@/lib/auth/server', () => {
  const actual = jest.requireActual('@/lib/auth/server')
  return { ...actual, requireUser: jest.fn(async () => actual.userFromToken(currentToken)) }
})

const blocked = new Map<string, { code: 'ACCOUNT_HAS_LIVE_PLAN' | 'ACCOUNT_HOLDS_BALANCE'; message: string }>()
jest.mock('@/lib/entitlements', () => {
  const actual = jest.requireActual('@/lib/entitlements')
  return { ...actual, accountDeletionBlocker: jest.fn(async (userId: string) => blocked.get(userId) ?? null) }
})

import '@/tests/helpers/real-web-standard'
import { prisma } from '@/lib/db/prisma'
import { createSession } from '@/lib/auth/session'
import { DELETE as deleteAccountRoute } from '@/app/api/auth/delete-account/route'

const userIds: string[] = []

async function account() {
  const email = `settling-${randomUUID()}@example.test`
  const user = await prisma.user.create({
    data: { email, name: 'Settling', provider: 'email', password: 'not-a-real-hash' },
    select: { id: true },
  })
  userIds.push(user.id)
  const session = await createSession(user.id, email, 'user')
  return { userId: user.id, email, token: session.token }
}

async function deleteAccount(body?: unknown) {
  const req: any = {
    method: 'DELETE',
    url: 'http://localhost:3000/api/auth/delete-account',
    nextUrl: new URL('http://localhost:3000/api/auth/delete-account'),
    headers: new Headers(),
    cookies: { get: () => undefined, getAll: () => [] },
    json: async () => {
      if (body === undefined) throw new SyntaxError('Unexpected end of JSON input')
      return body
    },
  }
  const res: any = await deleteAccountRoute(req, {} as any)
  return { status: res.status as number, body: await res.json() }
}

const accountExists = async (id: string) => (await prisma.user.count({ where: { id } })) === 1

afterAll(async () => {
  await prisma.project.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {})
  await prisma.session.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {})
})

it('refuses while a plan is live, says what to do first, and keeps the account and its projects', async () => {
  const owner = await account()
  currentToken = owner.token
  const project = await prisma.project.create({ data: { name: 'still-billed', userId: owner.userId }, select: { id: true } })
  const message = 'Acme is on Pro. Cancel Pro on its Billing page; you can delete your account once Pro has ended.'
  blocked.set(owner.userId, { code: 'ACCOUNT_HAS_LIVE_PLAN', message })

  const r = await deleteAccount({ confirm: owner.email })

  expect(r.status).toBe(409)
  expect(r.body).toEqual({ error: message, code: 'ACCOUNT_HAS_LIVE_PLAN' })
  expect(await accountExists(owner.userId)).toBe(true)
  expect(await prisma.project.count({ where: { id: project.id, deletedAt: null } })).toBe(1)
})

it('says so before asking for the confirmation, so nobody types it for nothing', async () => {
  const owner = await account()
  currentToken = owner.token
  blocked.set(owner.userId, { code: 'ACCOUNT_HOLDS_BALANCE', message: 'It still holds a prepaid balance. Contact support first.' })

  const r = await deleteAccount()

  expect(r.status).toBe(409)
  expect(r.body.code).toBe('ACCOUNT_HOLDS_BALANCE')
  expect(await accountExists(owner.userId)).toBe(true)
})

it('deletes an account with nothing left to settle', async () => {
  const owner = await account()
  currentToken = owner.token

  const r = await deleteAccount({ confirm: owner.email })

  expect(r.status).toBe(200)
  expect(await accountExists(owner.userId)).toBe(false)
})

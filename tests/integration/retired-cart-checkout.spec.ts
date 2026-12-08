/**
 * The built-in cart and checkout are retired: every route answers 410.
 *
 * They kept the cart in one process's memory, one per API key, so visitors
 * shared a cart and each deploy emptied it; adding an item read columns a
 * table had to be named for, and checkout bound its insert values as a single
 * argument, so neither could succeed (production audit 2026-12-05, D9). A
 * request with a valid key is now told what to build instead, and nothing
 * changes; a request without one is refused as on every other route.
 */

import '@/tests/helpers/real-web-standard'

import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'

import * as cart from '@/app/api/v1/[projectId]/cart/route'
import * as cartClear from '@/app/api/v1/[projectId]/cart/clear/route'
import * as cartItems from '@/app/api/v1/[projectId]/cart/items/route'
import * as cartItem from '@/app/api/v1/[projectId]/cart/items/[productId]/route'
import * as checkout from '@/app/api/v1/[projectId]/checkout/route'
import { RETIRED_COMMERCE_MESSAGE } from '@/lib/api/v1/retired-commerce'
import { mintKey } from '@/lib/auth/key-prefix'
import { prisma } from '@/lib/db'
import { closeAllWorkspacePools } from '@/lib/services/workspace-pool'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { hashApiKey } from '@/server/lib/end-user-identity'

let ownerId = ''
let projectId = ''
let key = ''

type Handler = (request: NextRequest, props: { params: Promise<any> }) => Promise<Response>

const ROUTES: Array<[string, string, Handler, Record<string, string>]> = [
  ['GET', '/cart', cart.GET as Handler, {}],
  ['DELETE', '/cart', cart.DELETE as Handler, {}],
  ['DELETE', '/cart/clear', cartClear.DELETE as Handler, {}],
  ['POST', '/cart/items', cartItems.POST as Handler, {}],
  ['PATCH', '/cart/items/p1', cartItem.PATCH as Handler, { productId: 'p1' }],
  ['DELETE', '/cart/items/p1', cartItem.DELETE as Handler, { productId: 'p1' }],
  ['POST', '/checkout', checkout.POST as Handler, {}],
]

const send = async (method: string, path: string, handler: Handler, extra: Record<string, string>, apiKey?: string) => {
  const res = await handler(
    new NextRequest(`https://next.backenly.test/api/v1/${projectId}${path}`, {
      method,
      headers: { ...(apiKey ? { 'x-api-key': apiKey } : {}), 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: JSON.stringify({ productId: 'p1', quantity: 1 }) }),
    }),
    { params: Promise.resolve({ projectId, ...extra }) },
  )
  return { status: res.status, body: await res.json() }
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  ownerId = (await prisma.user.create({
    data: { email: `retired-cart-${randomUUID()}@example.test`, name: 'retired cart fixture' },
    select: { id: true },
  })).id
  projectId = (await prisma.project.create({
    data: { name: `retired-cart-${randomUUID()}`, userId: ownerId },
    select: { id: true },
  })).id
  const minted = mintKey({ keyType: 'public', serviceRole: false })
  key = minted.key
  await prisma.apiKey.create({
    data: {
      name: 'retired cart fixture', keyPrefix: minted.prefix, keyHash: hashApiKey(key), keyType: 'public',
      serviceRole: false, permissions: ['read', 'write'], capabilities: [], projectId, userId: ownerId,
    },
  })
}, 120_000)

afterAll(async () => {
  await flushRecordedRequests().catch(() => {})
  await closeAllWorkspacePools()
  if (projectId) {
    await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
    await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('the retired cart and checkout routes', () => {
  it.each(ROUTES)('%s %s answers 410 with what to build instead', async (method, path, handler, extra) => {
    const answer = await send(method, path, handler, extra, key)
    expect(answer.status).toBe(410)
    expect(answer.body.error).toEqual({ code: 'GONE', message: RETIRED_COMMERCE_MESSAGE })
  })

  it.each(ROUTES)('%s %s still refuses a request with no key', async (method, path, handler, extra) => {
    const answer = await send(method, path, handler, extra)
    expect(answer.status).toBe(401)
  })
})

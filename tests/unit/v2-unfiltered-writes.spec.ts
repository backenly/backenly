/**
 * /api/v2 refuses a PATCH or DELETE that names no rows, as Supabase does.
 *
 * Production audit 2026-12-05, D1: `DELETE /api/v2/{project}/categories` with
 * a server key and no filter answered 204 and deleted every category; a PATCH
 * with no filter changed every row the same way. /db, db_update and db_delete
 * all refuse an empty filter.
 *
 * Supabase loads pg-safeupdate for every PostgREST request
 * (supabase/postgres: `ALTER ROLE authenticator SET session_preload_libraries
 * = 'safeupdate'`). It raises SQLSTATE 21000 "DELETE requires a WHERE clause" /
 * "UPDATE requires a WHERE clause" when the statement has no WHERE at all
 * (safeupdate.c), and PostgREST answers that with 400 (v14.15 Error.hs). The
 * runtime now gives the same answer before anything is sent. A filter is what
 * PostgREST counts as one (QueryParams.hs: not select/columns/on_conflict, last
 * word not order/limit/offset/and/or), plus the root logic trees; `limit` alone
 * is not one (PostgREST 13 dropped limited updates and deletes).
 */

const auth = jest.fn(async (..._a: unknown[]): Promise<Record<string, unknown>> => ({
  success: true,
  projectId: 'b0e1f7a2-3c4d-4e5f-8a9b-0c1d2e3f4a5b',
  isServiceRole: true,
}))
jest.mock('@/server/routes/dynamic', () => ({
  getProjectIdFromAuth: (...a: unknown[]) => auth(...a),
  authRefusalStatus: () => 401,
  refuseIfKeyLacksMethodPermission: () => false,
}))
jest.mock('@/server/lib/auth', () => ({
  enforceKeyRateLimit: jest.fn(),
  enforceRateLimitByKeyId: jest.fn(),
}))
jest.mock('@/lib/data-plane/regional', () => ({
  projectPostgrest: async () => ({ url: 'http://127.0.0.1:3002', jwtSecret: 'test-secret-value' }),
}))
jest.mock('@/lib/postgrest/exposure', () => ({
  checkExposure: async () => ({ allowed: true }),
}))
jest.mock('@/lib/postgrest/registration', () => ({
  ensureSchemaRegistered: jest.fn(async () => ({ registered: false })),
}))
jest.mock('@/lib/projects/activity', () => ({
  touchProjectActivity: async () => {},
}))
jest.mock('@/lib/usage/restrictions', () => ({
  isGrowingWrite: (method: string) => ['POST', 'PUT', 'PATCH'].includes(method),
  projectRestriction: async () => ({ restricted: false }),
  restrictionDetails: () => ({}),
  restrictionMessage: () => '',
  RESTRICTED_CODE: 'PLAN_LIMIT_EXCEEDED',
}))

import v2Routes from '@/server/routes/v2'
import { postgrestErrorShape } from '@/server/lib/v2-error-shape'

const PROJECT = 'b0e1f7a2-3c4d-4e5f-8a9b-0c1d2e3f4a5b'

interface Answered { status: number; headers: Record<string, string>; json?: any; text?: string }

function send(method: string, pathAndQuery: string, body?: unknown): Promise<Answered> {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = String(v); return this },
    getHeader(k: string) { return this.headers[k.toLowerCase()] },
    status(c: number) { this.statusCode = c; return this },
    type(t: string) { this.headers['content-type'] = t; return this },
  }
  const view: Answered = { status: 0, headers: res.headers }
  return new Promise<Answered>((resolve, reject) => {
    res.json = (b: unknown) => { view.status = res.statusCode; view.json = b; resolve(view); return res }
    res.send = (t: string) => { view.status = res.statusCode; view.text = t; resolve(view); return res }
    const req: any = {
      method,
      url: pathAndQuery,
      originalUrl: `/api/v2${pathAndQuery}`,
      headers: { 'x-api-key': 'caller-key', 'content-type': 'application/json' },
      query: {},
      body,
    }
    postgrestErrorShape(req, res, () => {})
    v2Routes(req, res, (err?: unknown) => reject(err ?? new Error(`no v2 route answered ${method} ${pathAndQuery}`)))
  })
}

let upstream: Array<{ url: string; method: string }> = []
beforeEach(() => {
  upstream = []
  global.fetch = jest.fn(async (url: string, init: any) => {
    upstream.push({ url: String(url), method: init.method })
    return { ok: true, status: 204, headers: { get: () => null }, text: async () => '' }
  }) as unknown as typeof fetch
})

const T = `/${PROJECT}/categories`

describe('an unfiltered PATCH or DELETE on /api/v2', () => {
  it('DELETE with no filter answers 400 21000 and sends nothing', async () => {
    const answered = await send('DELETE', T)
    expect(answered.status).toBe(400)
    expect(answered.json).toMatchObject({ code: '21000', message: 'DELETE requires a WHERE clause', details: null })
    expect(answered.json.hint).toContain('id=not.is.null')
    expect(upstream).toEqual([])
  })

  it('PATCH with no filter answers 400 21000 and sends nothing', async () => {
    const answered = await send('PATCH', T, { name: 'x' })
    expect(answered.status).toBe(400)
    expect(answered.json).toMatchObject({ code: '21000', message: 'UPDATE requires a WHERE clause' })
    expect(upstream).toEqual([])
  })

  it.each([
    ['limit alone', '?limit=1'],
    ['order and limit', '?order=id&limit=1'],
    ['select alone', '?select=id'],
    ['on_conflict and columns', '?on_conflict=id&columns=name'],
    ['a filter on an embedded table', '?products.price=gt.1'],
    ['a logic tree on an embedded table', '?products.or=(price.gt.1,price.lt.0)'],
    ['an empty value', '?id='],
  ])('%s is not a filter: DELETE %s is refused', async (_label, query) => {
    const answered = await send('DELETE', `${T}${query}`)
    expect(answered.status).toBe(400)
    expect(answered.json.code).toBe('21000')
    expect(upstream).toEqual([])
  })

  it('is refused for an end user too, as on Supabase', async () => {
    auth.mockResolvedValueOnce({ success: true, projectId: PROJECT, isServiceRole: false, endUserId: 'u-1' })
    const answered = await send('DELETE', `/${PROJECT}/cart_items`)
    expect(answered.status).toBe(400)
    expect(upstream).toEqual([])
  })
})

describe('a PATCH or DELETE that names its rows is sent as before', () => {
  it.each([
    ['a column filter', '?id=eq.4'],
    ['a filter every row matches', '?id=not.is.null'],
    ['or', '?or=(name.eq.a,name.eq.b)'],
    ['and', '?and=(sort_order.gt.1,sort_order.lt.9)'],
    ['not.or', '?not.or=(name.eq.a,name.eq.b)'],
    ['not.and', '?not.and=(name.eq.a,name.eq.b)'],
    ['a JSON path', '?meta->>kind=eq.sale'],
    ['a quoted column with a dot', '?%22a.b%22=eq.1'],
    ['a filter beside select and limit', '?select=id&limit=1&slug=eq.x'],
  ])('%s: DELETE %s reaches PostgREST', async (_label, query) => {
    const answered = await send('DELETE', `${T}${query}`)
    expect(answered.status).toBe(204)
    expect(upstream).toHaveLength(1)
  })

  it('the /{id} path names its row', async () => {
    await send('PATCH', `${T}/4`, { name: 'x' })
    expect(upstream).toHaveLength(1)
    expect(upstream[0].url).toContain('id=eq.4')
  })

  it('a read with no filter is untouched', async () => {
    await send('GET', T)
    expect(upstream).toHaveLength(1)
  })
})

describe('namesRootRows', () => {
  it('reads keys as PostgREST does', () => {
    // Loaded here, so the router tests above still run where it is missing.
    const { namesRootRows } = require('@/lib/postgrest/unfiltered-writes') as typeof import('@/lib/postgrest/unfiltered-writes')
    expect(namesRootRows('')).toBe(false)
    expect(namesRootRows('select=*&order=id.desc&limit=5&offset=1')).toBe(false)
    expect(namesRootRows('id=eq.1')).toBe(true)
    expect(namesRootRows('items.order=id&items.limit=1')).toBe(false)
    expect(namesRootRows('or=(a.eq.1)')).toBe(true)
    expect(namesRootRows('child.not.or=(a.eq.1)')).toBe(false)
  })
})

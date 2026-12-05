/**
 * /api/v2 answers HEAD as PostgREST does.
 *
 * Production audit 2026-12-05, D12: HEAD on /api/v2 answered 405, so a
 * count-only request (postgrest-js sends HEAD for `select('*', { count:
 * 'exact', head: true })`) failed. PostgREST serves HEAD on a table: the
 * headers of the GET, Content-Range with the count, and no body (v14.15,
 * src/PostgREST/ApiRequest.hs: `(ResourceRelation rel, "HEAD")`).
 *
 * Drives the real v2 router with PostgREST stubbed, as
 * tests/unit/v2-schema-cache-refusal.spec.ts does.
 */

jest.mock('@/server/routes/dynamic', () => ({
  getProjectIdFromAuth: async () => ({
    success: true,
    projectId: 'b0e1f7a2-3c4d-4e5f-8a9b-0c1d2e3f4a5b',
    isServiceRole: false,
    keyId: undefined,
  }),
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
const checkExposure = jest.fn(async (..._a: unknown[]) => ({ allowed: true }))
jest.mock('@/lib/postgrest/exposure', () => ({
  checkExposure: (...a: unknown[]) => checkExposure(...a),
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

function send(method: string, path: string, extraHeaders: Record<string, string> = {}): Promise<Answered> {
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
      url: path,
      originalUrl: `/api/v2${path}`,
      headers: { 'x-api-key': 'caller-key', ...extraHeaders },
      query: {},
    }
    postgrestErrorShape(req, res, () => {})
    v2Routes(req, res, (err?: unknown) => reject(err ?? new Error(`no v2 route answered ${method} ${path}`)))
  })
}

let calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
beforeEach(() => {
  calls = []
  checkExposure.mockClear()
  global.fetch = jest.fn(async (url: string, init: any) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers })
    return {
      ok: true,
      status: 200,
      headers: { get: (k: string) => ({ 'content-range': '0-0/3', 'content-type': 'application/json; charset=utf-8' } as Record<string, string>)[k.toLowerCase()] ?? null },
      text: async () => '',
    }
  }) as unknown as typeof fetch
})

describe('HEAD on /api/v2', () => {
  it('is sent to PostgREST as HEAD and answers with its Content-Range', async () => {
    const answered = await send('HEAD', `/${PROJECT}/products?select=id`, { prefer: 'count=exact' })
    expect(answered.status).toBe(200)
    expect(answered.headers['content-range']).toBe('0-0/3')
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('HEAD')
    expect(calls[0].url).toContain('/products?select=id')
  })

  it('is gated as a read of the table, and of the row for /{id}', async () => {
    await send('HEAD', `/${PROJECT}/products`)
    expect(checkExposure).toHaveBeenLastCalledWith(PROJECT, 'products', 'list')
    await send('HEAD', `/${PROJECT}/products/7`)
    expect(checkExposure).toHaveBeenLastCalledWith(PROJECT, 'products', 'get')
    expect(calls[1].url).toContain('id=eq.7')
  })
})

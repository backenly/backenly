/**
 * /api/v2/{projectId}/rpc/{function} calls the function, as PostgREST does.
 *
 * Production audit 2026-12-05, D12: `POST /api/v2/{project}/rpc/fn` answered
 * 404 'Could not find the table "rpc"', because /api/v2 read every path as
 * `/{table}/{id}`. PostgREST routes `["rpc", name]` to the function and a
 * single segment to a table (v14.15, src/PostgREST/ApiRequest.hs), so
 * `/rpc/{fn}` now goes to the handler /api/v1's /rpc uses, after the same key,
 * rate-limit and permission checks, and `/rpc` alone is still a table.
 */

jest.mock('@/server/routes/dynamic', () => ({
  getProjectIdFromAuth: async () => ({
    success: true,
    projectId: 'b0e1f7a2-3c4d-4e5f-8a9b-0c1d2e3f4a5b',
    isServiceRole: false,
    endUserId: 'end-user-1',
    endUser: { email: 'ana@example.com', role: 'user', session: null },
    branchSchema: undefined,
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
const handleRpcViaPostgrest = jest.fn(async (_req: any, res: any, fn: string) => {
  if (fn === 'off') { res.status(404).json({ error: 'RPC is switched off for this project.', code: 'RPC_DISABLED' }); return }
  res.status(200).type('application/json').send('3')
})
jest.mock('@/server/routes/rpc-handler', () => ({
  handleRpcViaPostgrest: (...a: unknown[]) => (handleRpcViaPostgrest as any)(...a),
}))

import v2Routes from '@/server/routes/v2'
import { postgrestErrorShape } from '@/server/lib/v2-error-shape'

const PROJECT = 'b0e1f7a2-3c4d-4e5f-8a9b-0c1d2e3f4a5b'

interface Answered { status: number; headers: Record<string, string>; json?: any; text?: string }

function send(method: string, path: string, body?: unknown): Promise<Answered> {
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
      headers: { 'x-api-key': 'caller-key', 'content-type': 'application/json' },
      query: {},
      body,
    }
    postgrestErrorShape(req, res, () => {})
    v2Routes(req, res, (err?: unknown) => reject(err ?? new Error(`no v2 route answered ${method} ${path}`)))
  })
}

let upstreamUrls: string[] = []
beforeEach(() => {
  upstreamUrls = []
  checkExposure.mockClear()
  handleRpcViaPostgrest.mockClear()
  global.fetch = jest.fn(async (url: string) => {
    upstreamUrls.push(String(url))
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '[]' }
  }) as unknown as typeof fetch
})

describe('/api/v2/{projectId}/rpc/{function}', () => {
  it('POST calls the function through the RPC handler, as the caller', async () => {
    const answered = await send('POST', `/${PROJECT}/rpc/add_them`, { a: 1, b: 2 })
    expect(answered.status).toBe(200)
    expect(answered.text).toBe('3')
    expect(handleRpcViaPostgrest).toHaveBeenCalledTimes(1)
    const [, , fn, ctx] = handleRpcViaPostgrest.mock.calls[0] as unknown as [unknown, unknown, string, any]
    expect(fn).toBe('add_them')
    expect(ctx).toMatchObject({ projectId: PROJECT, endUserId: 'end-user-1', isServiceRole: false })
    expect(ctx.endUser).toMatchObject({ email: 'ana@example.com' })
    // Not read as a table called "rpc".
    expect(checkExposure).not.toHaveBeenCalled()
    expect(upstreamUrls).toEqual([])
  })

  it('GET calls it too, for a function that only reads', async () => {
    await send('GET', `/${PROJECT}/rpc/add_them?a=1&b=2`)
    expect(handleRpcViaPostgrest).toHaveBeenCalledTimes(1)
  })

  it("answers the handler's refusals in PostgREST's error shape", async () => {
    const answered = await send('POST', `/${PROJECT}/rpc/off`, {})
    expect(answered.status).toBe(404)
    expect(answered.json).toMatchObject({ code: 'RPC_DISABLED', message: 'RPC is switched off for this project.' })
  })

  it('/rpc alone is still a table called rpc', async () => {
    await send('GET', `/${PROJECT}/rpc`)
    expect(handleRpcViaPostgrest).not.toHaveBeenCalled()
    expect(checkExposure).toHaveBeenCalledWith(PROJECT, 'rpc', 'list')
    expect(upstreamUrls[0]).toContain('/rpc')
  })
})

/**
 * /db answers HEAD with the headers of the GET.
 *
 * Production audit 2026-12-05, D12: HEAD /db/{table} answered 404, because the
 * exposure gate had no operation for HEAD and the request fell through to "no
 * data-plane route". The read is sent upstream as the GET it stands for, so a
 * HEAD of a row that exists is not answered 404; Express sends no body for HEAD.
 */

const queryRawUnsafe = jest.fn()

jest.mock('@/lib/db', () => ({
  prisma: {
    apiDefinition: { findFirst: async () => ({ enabled: true, operations: ['GET', 'POST', 'PATCH', 'DELETE'] }) },
    $queryRawUnsafe: (...a: unknown[]) => queryRawUnsafe(...a),
  },
}))
jest.mock('@/lib/data-plane/regional', () => {
  const actual = jest.requireActual('@/lib/data-plane/regional')
  const { HOME_REGION } = jest.requireActual('@/lib/regions')
  return {
    ...actual,
    projectPostgrest: async () => actual.regionPostgrest(HOME_REGION),
    workspaceRawClient: async () => jest.requireMock('@/lib/db').prisma,
  }
})

import { handleViaPostgrest } from '@/server/routes/postgrest-handler'
import { clearSoftDeleteCache, operationFor } from '@/lib/postgrest/exposure'

const PROJECT = 'ac6b51fd-5ed7-4c00-9938-cff57f34d304'
const ROW = '5098990b-e48b-4d05-abd3-3b95e76d575e'

function mockRes() {
  const res: any = {
    statusCode: 0,
    body: undefined,
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; return this },
    getHeader(k: string) { return this.headers[k.toLowerCase()] },
    status(c: number) { this.statusCode = c; return this },
    json(b: unknown) { this.body = b; return this },
  }
  return res
}

let methods: string[] = []
beforeEach(() => {
  methods = []
  clearSoftDeleteCache()
  process.env.POSTGREST_URL = 'http://127.0.0.1:3002'
  process.env.POSTGREST_JWT_SECRET = 'test-secret-value'
  queryRawUnsafe.mockResolvedValue([{ n: BigInt(0) }])
  global.fetch = jest.fn(async (_url: string, init: any) => {
    methods.push(init.method)
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify([{ id: ROW }]) }
  }) as unknown as typeof fetch
})

describe('HEAD on /db', () => {
  it('maps to the read operations', () => {
    expect(operationFor('HEAD', false)).toBe('list')
    expect(operationFor('HEAD', true)).toBe('get')
  })

  it('a list answers 200, read upstream as a GET', async () => {
    const res = mockRes()
    const handled = await handleViaPostgrest({ method: 'HEAD', query: {}, headers: { 'x-api-key': 'k' } } as any, res, ['products'], { projectId: PROJECT })
    expect(handled).toBe(true)
    expect(res.statusCode).toBe(200)
    expect(methods).toEqual(['GET'])
  })

  it('a row that exists answers 200, not 404', async () => {
    const res = mockRes()
    await handleViaPostgrest({ method: 'HEAD', query: {}, headers: { 'x-api-key': 'k' } } as any, res, ['products', ROW], { projectId: PROJECT })
    expect(res.statusCode).toBe(200)
    expect(methods).toEqual(['GET'])
  })
})

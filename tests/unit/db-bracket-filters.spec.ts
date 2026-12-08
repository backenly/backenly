/**
 * /db answers a bracket filter with a 400 that says what to send instead.
 *
 * Production audit 2026-12-05, D10: `/db/products?price_cents[gte]=1500`
 * answered 500 "Internal server error", a client's mistake counted as a server
 * error in the project's error rate. Express's query parser reads
 * `price_cents[gte]=1500` as `{ price_cents: { gte: '1500' } }`, and the check
 * for /api/v2 syntax called a string method on that object and threw.
 * `?price_cents=gte.1500` already got a 400 naming the /api/v2 request; the
 * bracket form now gets the same kind of answer.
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
import { clearSoftDeleteCache } from '@/lib/postgrest/exposure'
import { translateReadQuery, v2GrammarIn } from '@/lib/postgrest/translate'

const PROJECT = 'ac6b51fd-5ed7-4c00-9938-cff57f34d304'
const target = { projectId: PROJECT, table: 'products' }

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

beforeEach(() => {
  jest.clearAllMocks()
  clearSoftDeleteCache()
  process.env.POSTGREST_URL = 'http://127.0.0.1:3002'
  process.env.POSTGREST_JWT_SECRET = 'test-secret-value'
  queryRawUnsafe.mockResolvedValue([{ n: BigInt(0) }])
  global.fetch = jest.fn(async () => {
    throw new Error('unexpected upstream call')
  }) as unknown as typeof fetch
})

describe('a bracket filter on /db', () => {
  it('is refused with the equality and the /api/v2 request that would work', () => {
    const refusal = v2GrammarIn({ price_cents: { gte: '1500' } } as any, target)
    expect(refusal).toContain('"price_cents[gte]=1500" is not /db syntax')
    expect(refusal).toContain('?price_cents=1500')
    expect(refusal).toContain(`/api/v2/${PROJECT}/products?price_cents=gte.1500`)
  })

  it('names the operator PostgREST uses where the bracket name differs', () => {
    expect(v2GrammarIn({ status: { ne: 'paid' } } as any, target)).toContain(`/api/v2/${PROJECT}/products?status=neq.paid`)
  })

  it('still says what to send for an operator it does not know, or a deeper bracket', () => {
    const unknown = v2GrammarIn({ price_cents: { between: '1,5' } } as any, target)
    expect(unknown).toContain('"price_cents[between]=1,5" is not /db syntax')
    expect(unknown).toContain(`/api/v2/${PROJECT}/products`)
    const deeper = v2GrammarIn({ price: { range: { gte: '5' } } } as any, target)
    expect(deeper).toContain('"price[range][gte]=5" is not /db syntax')
  })

  it('is refused on a control parameter too, which used to throw the same way', () => {
    expect(v2GrammarIn({ select: { a: 'b' } } as any, target)).toContain('"select[a]=b" is not /db syntax')
    expect(v2GrammarIn({ limit: { max: '5' } } as any, target)).toContain('"limit[max]=5" is not /db syntax')
  })

  it('answers 400 UNSUPPORTED_QUERY from the handler, before anything is forwarded', async () => {
    const res = mockRes()
    const req = { method: 'GET', query: { price_cents: { gte: '1500' } }, headers: { 'x-api-key': 'k' } } as any
    await handleViaPostgrest(req, res, ['products'], { projectId: PROJECT })
    expect(res.statusCode).toBe(400)
    expect(res.body.code).toBe('UNSUPPORTED_QUERY')
    expect(res.body.error).toContain(`/api/v2/${PROJECT}/products?price_cents=gte.1500`)
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('is never turned into a filter on the text "[object Object]"', () => {
    const { search } = translateReadQuery({ query: { price_cents: { gte: '1500' } } as any, hasSoftDelete: false })
    expect(new URLSearchParams(search).get('price_cents')).toBeNull()
  })

  it('leaves repeated plain values alone: the first one is the filter, as before', () => {
    expect(v2GrammarIn({ status: ['paid', 'unpaid'] }, target)).toBeNull()
  })
})

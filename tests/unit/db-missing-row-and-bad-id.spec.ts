/**
 * /db names the right problem when a row id finds nothing, or is not an id.
 *
 * Production audit 2026-12-05, D11. A row id that does not exist answered 404
 * with the diagnosis '"products" is not reachable through the REST API. Either
 * it does not exist, or it is not exposed', though the table was fine and only
 * the row was missing. A malformed id answered 404 "No data-plane route for
 * GET /products/not-a-uuid. /db is deprecated…".
 *
 * The error text and code of a missing row stay as they were ("Record not
 * found", NOT_FOUND): apps read them.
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
import { classifyRequestOutcome } from '@/lib/observability/request-trace'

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

function req(method: string, body?: unknown) {
  return { method, query: {}, body, headers: { 'x-api-key': 'k' } } as any
}

/** PostgREST answering every request with no rows. */
function upstreamWithNoRows() {
  global.fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => '[]',
  })) as unknown as typeof fetch
}

beforeEach(() => {
  jest.clearAllMocks()
  clearSoftDeleteCache()
  process.env.POSTGREST_URL = 'http://127.0.0.1:3002'
  process.env.POSTGREST_JWT_SECRET = 'test-secret-value'
  // No deleted_at column, unless a test says otherwise.
  queryRawUnsafe.mockResolvedValue([{ n: BigInt(0) }])
  global.fetch = jest.fn(async () => {
    throw new Error('unexpected upstream call')
  }) as unknown as typeof fetch
})

describe('a row id that finds no row', () => {
  it.each(['GET', 'PATCH', 'DELETE'])('%s says no row has that id, not that the table is unreachable', async (method) => {
    upstreamWithNoRows()
    const res = mockRes()
    await handleViaPostgrest(req(method, method === 'PATCH' ? { name: 'x' } : undefined), res, ['products', ROW], { projectId: PROJECT })
    expect(res.statusCode).toBe(404)
    expect(res.body.error).toBe('Record not found')
    expect(res.body.code).toBe('NOT_FOUND')
    expect(res.body.diagnosis).toContain('No row in "products" has that id')
    expect(res.body.diagnosis).not.toMatch(/not reachable/)
  })

  it('says how deleted rows are read when the table soft-deletes', async () => {
    queryRawUnsafe.mockResolvedValue([{ n: BigInt(1) }])
    upstreamWithNoRows()
    const res = mockRes()
    await handleViaPostgrest(req('GET'), res, ['products', ROW], { projectId: PROJECT })
    expect(res.statusCode).toBe(404)
    expect(res.body.hint).toContain('include_deleted=true')
  })

  it('the classifier keeps the table diagnosis for a 404 that is not about a row', () => {
    const missingTable = classifyRequestOutcome({ status: 404, endUserIdentityPresent: false, serviceRole: true, table: 'nope' })
    expect(missingTable.explanation).toMatch(/not reachable/)
    const missingRow = classifyRequestOutcome({ status: 404, endUserIdentityPresent: false, serviceRole: true, table: 'products', missingRow: true })
    expect(missingRow.explanation).toContain('No row in "products" has that id')
    expect(missingRow.explanation).toContain('row-level security')
  })
})

describe('a path segment that is not a row id', () => {
  it.each(['GET', 'PATCH', 'PUT', 'DELETE'])('%s answers 400 INVALID_ID, before anything is forwarded', async (method) => {
    const res = mockRes()
    const handled = await handleViaPostgrest(req(method, method === 'GET' || method === 'DELETE' ? undefined : { name: 'x' }), res, ['products', 'not-a-uuid'], { projectId: PROJECT })
    expect(handled).toBe(true)
    expect(res.statusCode).toBe(400)
    expect(res.body.code).toBe('INVALID_ID')
    expect(res.body.error).toContain('"not-a-uuid" is not a row id')
    expect(res.body.error).toContain('/db/products?')
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('a POST to a path below a table is still no route', async () => {
    const res = mockRes()
    const handled = await handleViaPostgrest(req('POST', [{ name: 'x' }]), res, ['products', 'bulk'], { projectId: PROJECT })
    expect(handled).toBe(false)
  })
})

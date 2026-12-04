/**
 * /db pages a list by cursor and by page.
 *
 * Production audit 2026-12-05, D7: `/db/products?limit=1` returned a
 * `nextCursor`, and passing it back as `?cursor=` returned the same first row
 * and the same `nextCursor`, so a paging loop never ended; `?page=2` was ignored
 * too. Both were read as controls and then never applied.
 *
 * Now, as on the SDK's /database/query: a list with no sort is in id order;
 * `cursor` (the last row's id, which `nextCursor` is) continues it with
 * `id > cursor` (`<` with order=desc); `page` counts from 1. A cursor cannot
 * continue a list sorted by another column, so that is refused rather than
 * looping.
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
import { translateReadQuery } from '@/lib/postgrest/translate'

const PROJECT = 'ac6b51fd-5ed7-4c00-9938-cff57f34d304'
const A = '0f6f0c1e-0000-4000-8000-000000000001'
const B = '0f6f0c1e-0000-4000-8000-000000000002'
const C = '0f6f0c1e-0000-4000-8000-000000000003'

const params = (search: string) => new URLSearchParams(search)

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

const list = (query: Record<string, unknown>, headers: Record<string, string> = {}) =>
  ({ method: 'GET', query, headers: { 'x-api-key': 'k', ...headers } }) as any

beforeEach(() => {
  jest.clearAllMocks()
  clearSoftDeleteCache()
  process.env.POSTGREST_URL = 'http://127.0.0.1:3002'
  process.env.POSTGREST_JWT_SECRET = 'test-secret-value'
  // The table has an id column and no deleted_at column.
  queryRawUnsafe.mockImplementation(async (sql: string, ...args: unknown[]) => {
    const asksForId = args.includes('id') || /column_name\s*=\s*'id'/.test(sql)
    return [{ n: BigInt(asksForId ? 1 : 0) }]
  })
  global.fetch = jest.fn(async () => {
    throw new Error('unexpected upstream call')
  }) as unknown as typeof fetch
})

describe('translateReadQuery: order, cursor and page', () => {
  it('orders a list with no sort by id when the table has one', () => {
    expect(params(translateReadQuery({ query: {}, hasSoftDelete: false, defaultOrder: true } as any).search).get('order')).toBe('id.asc')
    expect(params(translateReadQuery({ query: { order: 'desc' }, hasSoftDelete: false, defaultOrder: true } as any).search).get('order')).toBe('id.desc')
  })

  it('keeps a sort the caller chose', () => {
    expect(params(translateReadQuery({ query: { sort: 'price', order: 'desc' }, hasSoftDelete: false, defaultOrder: true } as any).search).get('order')).toBe('price.desc')
  })

  it('continues after the cursor in id order, and ignores offset and page with it', () => {
    const q = translateReadQuery({ query: { limit: '2', cursor: A, offset: '40', page: '3' }, hasSoftDelete: false, extraRow: true, defaultOrder: true } as any)
    const p = params(q.search)
    expect(p.get('id')).toBe(`gt.${A}`)
    expect(p.get('order')).toBe('id.asc')
    expect(p.get('limit')).toBe('3')
    expect(p.get('offset')).toBeNull()
  })

  it('continues downwards with order=desc', () => {
    const p = params(translateReadQuery({ query: { cursor: B, order: 'desc' }, hasSoftDelete: false, defaultOrder: true } as any).search)
    expect(p.get('id')).toBe(`lt.${B}`)
    expect(p.get('order')).toBe('id.desc')
  })

  it('reads page from 1, ahead of offset', () => {
    expect(translateReadQuery({ query: { limit: '10', page: '3' }, hasSoftDelete: false } as any).offset).toBe(20)
    expect(params(translateReadQuery({ query: { limit: '10', page: '3' }, hasSoftDelete: false } as any).search).get('offset')).toBe('20')
    expect(translateReadQuery({ query: { limit: '10', page: '2', offset: '5' }, hasSoftDelete: false } as any).offset).toBe(10)
    expect(translateReadQuery({ query: { limit: '10', page: '1' }, hasSoftDelete: false } as any).offset).toBe(0)
  })
})

describe('the refusals', () => {
  it.each([
    [{ cursor: A, sort: 'price' }, 'sorted by "price"'],
    [{ page: '0' }, 'page counts from 1'],
    [{ page: '-1' }, 'page counts from 1'],
    [{ page: 'two' }, 'page counts from 1'],
  ])('%j is refused (%s)', (query, text) => {
    // Loaded here, so the other tests still run where it is missing.
    const { dbPagingRefusal } = require('@/lib/postgrest/translate') as { dbPagingRefusal: (q: Record<string, unknown>) => string | null }
    expect(dbPagingRefusal(query)).toContain(text)
  })

  it.each([[{ cursor: A }], [{ cursor: A, sort: 'id' }], [{ page: '2' }], [{}]])('%j is fine', (query) => {
    const { dbPagingRefusal } = require('@/lib/postgrest/translate') as { dbPagingRefusal: (q: Record<string, unknown>) => string | null }
    expect(dbPagingRefusal(query)).toBeNull()
  })

  it('the handler answers a cursor on a list sorted by another column with 400, before anything is sent', async () => {
    const res = mockRes()
    await handleViaPostgrest(list({ cursor: A, sort: 'price' }), res, ['products'], { projectId: PROJECT })
    expect(res.statusCode).toBe(400)
    expect(res.body.code).toBe('UNSUPPORTED_QUERY')
    expect(global.fetch).not.toHaveBeenCalled()
  })
})

describe('a paging loop over /db ends', () => {
  it('follows nextCursor through every row once', async () => {
    const rows = [{ id: A }, { id: B }, { id: C }]
    const seen: string[] = []
    global.fetch = jest.fn(async (url: string) => {
      seen.push(String(url))
      const p = new URL(String(url)).searchParams
      const after = p.get('id')?.replace(/^gt\./, '')
      const limit = Number(p.get('limit'))
      const page = rows.filter((r) => !after || r.id > after).slice(0, limit)
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(page) }
    }) as unknown as typeof fetch

    const got: string[] = []
    let cursor: string | null = null
    for (let i = 0; i < 5; i++) {
      const res = mockRes()
      await handleViaPostgrest(list(cursor ? { limit: '2', cursor } : { limit: '2' }), res, ['products'], { projectId: PROJECT })
      expect(res.statusCode).toBe(200)
      got.push(...res.body.data.map((r: { id: string }) => r.id))
      cursor = res.body.pagination.nextCursor
      if (!cursor) break
    }
    expect(got).toEqual([A, B, C])
    expect(seen).toHaveLength(2)
    expect(new URL(seen[0]).searchParams.get('order')).toBe('id.asc')
    expect(new URL(seen[1]).searchParams.get('id')).toBe(`gt.${B}`)
  })

  it('a cursor page says what it knows: no total, and no count is run for it', async () => {
    let prefer: string | undefined
    global.fetch = jest.fn(async (_url: string, init: any) => {
      prefer = init.headers.prefer
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify([{ id: C }]) }
    }) as unknown as typeof fetch
    const res = mockRes()
    await handleViaPostgrest(list({ limit: '2', cursor: B, count: 'exact' }), res, ['products'], { projectId: PROJECT })
    expect(res.body.pagination.total).toBeNull()
    expect(res.body.pagination.hasMore).toBe(false)
    expect(prefer).toBeUndefined()
  })

  it('page=2 reads the second page', async () => {
    let url = ''
    global.fetch = jest.fn(async (u: string) => {
      url = String(u)
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => '[]' }
    }) as unknown as typeof fetch
    const res = mockRes()
    await handleViaPostgrest(list({ limit: '1', page: '2' }), res, ['products'], { projectId: PROJECT })
    expect(new URL(url).searchParams.get('offset')).toBe('1')
    expect(res.body.pagination.offset).toBe(1)
  })
})

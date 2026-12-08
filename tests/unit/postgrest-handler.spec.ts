/**
 * The PostgREST request handler, executed end to end against a stubbed upstream.
 *
 * Until now this module had never run — not in a test, not in production, since
 * no project is cut over. Every claim about the translation layer was a claim
 * about translate.ts's unit tests, not about the code that actually calls it.
 * These tests execute the real handler: exposure gate, query translation,
 * upstream call, envelope construction, error mapping.
 *
 * PostgREST itself is stubbed rather than run, so what is verified here is the
 * handler's own behaviour: what it forwards, what it refuses, and what it turns
 * the response into. Whether a live PostgREST agrees is a different question and
 * is what scripts/verify-postgrest-parity.ts exists to answer.
 */

const apiFindFirst = jest.fn()
const queryRawUnsafe = jest.fn()

jest.mock('@/lib/db', () => ({
  prisma: {
    apiDefinition: { findFirst: (...a: unknown[]) => apiFindFirst(...a) },
    $queryRawUnsafe: (...a: unknown[]) => queryRawUnsafe(...a),
  },
}))
// The project resolves to the home region, as every project does until regions
// open: its PostgREST is POSTGREST_URL, and its raw client the one above. Which
// region a project is in, and that nothing crosses regions, is
// tests/integration/project-region.spec.ts.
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

const PROJECT = 'ac6b51fd-5ed7-4c00-9938-cff57f34d304'

interface Captured {
  url: string
  init: RequestInit & { headers: Record<string, string> }
}

let captured: Captured | null = null

function stubUpstream(status: number, body: unknown, headers: Record<string, string> = {}) {
  global.fetch = jest.fn(async (url: string, init: any) => {
    captured = { url: String(url), init }
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    }
  }) as unknown as typeof fetch
}

function mockRes() {
  const res: any = {
    statusCode: 0,
    body: undefined,
    // The handler now stamps x-backenly-request-id and x-backenly-layer on every
    // response, so the double has to model setHeader. Captured rather than
    // discarded: the layer header is a user-facing contract and worth asserting.
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; return this },
    getHeader(k: string) { return this.headers[k.toLowerCase()] },
    status(c: number) { this.statusCode = c; return this },
    json(b: unknown) { this.body = b; return this },
  }
  return res
}

function mockReq(method: string, query: Record<string, unknown> = {}, body?: unknown) {
  return {
    method,
    query,
    body,
    headers: { 'x-api-key': 'caller-secret', 'user-agent': 'jest' },
  } as any
}

beforeEach(() => {
  jest.clearAllMocks()
  clearSoftDeleteCache()
  captured = null
  process.env.POSTGREST_URL = 'http://127.0.0.1:3002'
  process.env.POSTGREST_JWT_SECRET = 'test-secret-value'
  // Default: table is exposed and has no soft-delete column.
  apiFindFirst.mockResolvedValue({ enabled: true, operations: ['GET', 'POST', 'PATCH', 'DELETE'] })
  queryRawUnsafe.mockResolvedValue([{ n: BigInt(0) }])
  // Stubbed with a throwing mock by default so "did not contact PostgREST"
  // assertions have a mock to inspect — and so any test that unexpectedly
  // reaches the network fails loudly instead of hanging on a real socket.
  global.fetch = jest.fn(async () => {
    throw new Error('unexpected upstream call')
  }) as unknown as typeof fetch
})

describe('a refusal by row-level security reaches the caller as one', () => {
  // Production QA (2026-11-09): a policy's refusal was diagnosed as Backenly's
  // exposure rules, because the error path passes the database's code and not
  // whether the table has row-level security (lib/observability/request-trace.ts).
  it('a signed-in insert the policy declines names row-level security, not the exposure rules', async () => {
    stubUpstream(403, { code: '42501', message: 'new row violates row-level security policy for table "reviews"' })
    const res = mockRes()
    await handleViaPostgrest(mockReq('POST', {}, { rating: 9 }), res, ['reviews'], { projectId: PROJECT, endUserId: 'u-1' })
    expect(res.statusCode).toBe(403)
    expect(res.body.layer).toBe('database')
    expect(res.body.diagnosis).toMatch(/row-level security/i)
    expect(res.body.diagnosis).not.toMatch(/exposure rules/i)
    expect(res.headers['x-backenly-layer']).toBe('database')
  })

  it('an anonymous insert the policy declines names it too, not the API key', async () => {
    stubUpstream(401, { code: '42501', message: 'permission denied for table reviews' })
    const res = mockRes()
    await handleViaPostgrest(mockReq('POST', {}, { rating: 9 }), res, ['reviews'], { projectId: PROJECT })
    // The code says what the status says (production QA re-test, 2026-11-16, N15).
    expect(res.statusCode).toBe(401)
    expect(res.body.code).toBe('UNAUTHORIZED')
    expect(res.body.layer).toBe('database')
    expect(res.body.diagnosis).toMatch(/no end-user token/)
    expect(res.body.diagnosis).not.toMatch(/API key/)
  })
})

describe('/api/v2 syntax sent to /db', () => {
  it('is refused with the /api/v2 request, before anything is forwarded', async () => {
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET', { status: 'eq.paid' }), res, ['orders'], { projectId: PROJECT })
    expect(res.statusCode).toBe(400)
    expect(res.body.code).toBe('UNSUPPORTED_QUERY')
    expect(res.body.error).toContain(`/api/v2/${PROJECT}/orders?status=eq.paid`)
    expect(global.fetch).not.toHaveBeenCalled()
  })
})

describe('exposure gate — runs before anything is forwarded', () => {
  it('404s the users table without contacting PostgREST', async () => {
    // PostgREST would serve this, password column and all. The gate is what the
    // legacy executor provided implicitly by having no ApiDefinition for users.
    const res = mockRes()
    const handled = await handleViaPostgrest(mockReq('GET'), res, ['users'], { projectId: PROJECT })
    expect(handled).toBe(true)
    expect(res.statusCode).toBe(404)
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('404s underscore-prefixed internal tables', async () => {
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET'), res, ['_token_blacklist'], { projectId: PROJECT })
    expect(res.statusCode).toBe(404)
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('404s the auth table by name, not by projection', async () => {
    // The denial that must survive every refactor. It is a name check, so no
    // ApiDefinition, cache or projection can be stale in a way that opens it.
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET'), res, ['users'], { projectId: PROJECT })
    expect(res.statusCode).toBe(404)
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('forwards a normal table WITHOUT requiring an ApiDefinition', async () => {
    // Changed deliberately 2026-07-21. This used to 404 when no ApiDefinition
    // row existed. ApiDefinition was a second source of truth for a question
    // Postgres already answers, and it could be missing or stale while the table
    // was perfectly reachable — which is how the APIs page ended up advertising
    // CRUD on tables the runtime 404s. The catalog decides what exists; grants
    // and RLS decide who may touch it.
    apiFindFirst.mockResolvedValueOnce(null)
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
    expect(global.fetch).toHaveBeenCalled()
  })

  it('does not consult ApiDefinition at all', async () => {
    // Guards against the projection creeping back in as a gate. If a future
    // change re-adds the lookup, this fails rather than silently reintroducing
    // a second source of truth.
    apiFindFirst.mockClear()
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
    expect(apiFindFirst).not.toHaveBeenCalled()
  })

  it('declines paths deeper than a row, and answers a segment that is not a row id with 400', async () => {
    // There is no second engine behind /db: a read of /orders/search reads a
    // row whose id is "search", which is not an id at all, so the caller is
    // told so and how to filter instead (production audit 2026-12-05, D11).
    const res = mockRes()
    expect(await handleViaPostgrest(mockReq('GET'), res, ['orders', 'search'], { projectId: PROJECT })).toBe(true)
    expect(res.statusCode).toBe(400)
    expect(res.body.code).toBe('INVALID_ID')
    expect(global.fetch).not.toHaveBeenCalled()
    expect(await handleViaPostgrest(mockReq('GET'), mockRes(), ['a', 'b', 'c'], { projectId: PROJECT })).toBe(false)
  })

  it('refuses an unbounded DELETE', async () => {
    // Without a record id this would delete every row the caller can see.
    const res = mockRes()
    expect(await handleViaPostgrest(mockReq('DELETE'), res, ['orders'], { projectId: PROJECT })).toBe(false)
  })
})

describe('request forwarding', () => {
  it('strips the caller credentials and sets the schema server-side', async () => {
    stubUpstream(200, [])
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })

    const h = captured!.init.headers
    // Accept-Profile IS the isolation boundary. A caller-supplied value would
    // select another tenant's schema.
    expect(h['accept-profile']).toBe(`workspace_${PROJECT}`)
    expect(h['x-api-key']).toBeUndefined()
    expect(h['authorization']).toMatch(/^Bearer /)
    expect(h['authorization']).not.toContain('caller-secret')
  })

  it('counts a list only when the caller asks, with ?count=exact or Prefer: count=exact', async () => {
    // An exact count runs the filtered query a second time, and /db asked for
    // one on every list (production QA 2026-11-09, report 18).
    stubUpstream(200, [])
    await handleViaPostgrest(mockReq('GET'), mockRes(), ['orders'], { projectId: PROJECT })
    expect(captured!.init.headers['prefer']).toBeUndefined()

    stubUpstream(200, [])
    await handleViaPostgrest(mockReq('GET', { count: 'exact' }), mockRes(), ['orders'], { projectId: PROJECT })
    expect(captured!.init.headers['prefer']).toBe('count=exact')
    // The switch is not forwarded as a filter on a column named count.
    expect(captured!.url).not.toContain('count=')

    stubUpstream(200, [])
    const asked = mockReq('GET')
    asked.headers.prefer = 'count=exact'
    await handleViaPostgrest(asked, mockRes(), ['orders'], { projectId: PROJECT })
    expect(captured!.init.headers['prefer']).toBe('count=exact')
  })

  it('reads one row past the page, so hasMore is exact without a count', async () => {
    stubUpstream(200, [{ id: 1 }, { id: 2 }, { id: 3 }], { 'content-range': '0-2/*' })
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET', { limit: '2' }), res, ['orders'], { projectId: PROJECT })
    expect(captured!.url).toContain('limit=3')
    expect(res.body.data).toEqual([{ id: 1 }, { id: 2 }])
    expect(res.body.pagination).toEqual({ total: null, limit: 2, offset: 0, hasMore: true, nextCursor: 2 })
  })

  it('still knows the total, uncounted, on the page where the rows end', async () => {
    stubUpstream(200, [{ id: 5 }], { 'content-range': '4-4/*' })
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET', { limit: '2', offset: '4' }), res, ['orders'], { projectId: PROJECT })
    expect(res.body.pagination).toEqual({ total: 5, limit: 2, offset: 4, hasMore: false, nextCursor: null })
  })

  it('sets Content-Profile on writes, not only Accept-Profile', async () => {
    // PostgREST reads Content-Profile for mutations; setting only the former
    // would point writes at the default schema while reads were correctly scoped.
    stubUpstream(201, [{ id: 1 }])
    await handleViaPostgrest(mockReq('POST', {}, { name: 'x' }), mockRes(), ['orders'], { projectId: PROJECT })
    expect(captured!.init.headers['content-profile']).toBe(`workspace_${PROJECT}`)
  })

  it('translates a filter into PostgREST operator syntax', async () => {
    stubUpstream(200, [])
    await handleViaPostgrest(mockReq('GET', { status: 'paid' }), mockRes(), ['orders'], { projectId: PROJECT })
    expect(captured!.url).toContain('status=eq.paid')
  })

  it('adds the soft-delete predicate when the table has deleted_at', async () => {
    // The leak that a transparent proxy would have introduced: PostgREST has no
    // concept of soft deletion, so without this every deleted row becomes visible.
    queryRawUnsafe.mockResolvedValue([{ n: BigInt(1) }])
    stubUpstream(200, [])
    await handleViaPostgrest(mockReq('GET'), mockRes(), ['orders'], { projectId: PROJECT })
    expect(captured!.url).toContain('deleted_at=is.null')
  })

  it('scopes an update to the record id, never to caller-supplied filters', async () => {
    // A crafted query string must not widen a single-row update into a
    // table-wide one.
    queryRawUnsafe.mockResolvedValue([{ n: BigInt(0) }])
    stubUpstream(200, [{ id: 7 }])
    await handleViaPostgrest(
      mockReq('PATCH', { status: 'anything' }, { name: 'x' }),
      mockRes(),
      ['orders', '7'],
      { projectId: PROJECT },
    )
    expect(captured!.url).toContain('id=eq.7')
    expect(captured!.url).not.toContain('status=eq.anything')
  })

  // The documented contract is that PUT is the same partial update as PATCH.
  // Forwarded as PUT, PostgREST read it as its full-row upsert and answered 405
  // to every one (found by fuzzing the data API against its OpenAPI document).
  it('sends a PUT upstream as the PATCH it is documented to be', async () => {
    stubUpstream(200, [{ id: 7, name: 'x' }])
    const res = mockRes()
    await handleViaPostgrest(mockReq('PUT', {}, { name: 'x' }), res, ['orders', '7'], { projectId: PROJECT })
    expect(captured!.init.method).toBe('PATCH')
    expect(captured!.url).toContain('id=eq.7')
    expect(res.statusCode).toBe(200)
  })

  it('mints service_role only from a server decision', async () => {
    stubUpstream(200, [])
    await handleViaPostgrest(mockReq('GET'), mockRes(), ['orders'], {
      projectId: PROJECT,
      isServiceRole: true,
    })
    const token = captured!.init.headers['authorization'].replace('Bearer ', '')
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
    expect(claims.role).toBe('service_role')
    // service_role carries no subject — it is not acting as any end user.
    expect(claims.sub).toBeUndefined()
  })

  it('mints an authenticated role carrying the end-user id', async () => {
    stubUpstream(200, [])
    await handleViaPostgrest(mockReq('GET'), mockRes(), ['orders'], {
      projectId: PROJECT,
      endUserId: 'user-123',
    })
    const token = captured!.init.headers['authorization'].replace('Bearer ', '')
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
    expect(claims.role).toBe('authenticated')
    expect(claims.sub).toBe('user-123')
  })
})

describe('response translation', () => {
  it('wraps a list in the legacy {data,pagination} envelope', async () => {
    stubUpstream(200, [{ id: 1 }, { id: 2 }], { 'content-range': '0-1/57' })
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET', { limit: '2' }), res, ['orders'], { projectId: PROJECT })
    expect(res.statusCode).toBe(200)
    expect(res.body.data).toHaveLength(2)
    expect(res.body.pagination).toEqual({ total: 57, limit: 2, offset: 0, hasMore: true, nextCursor: 2 })
  })

  it('unwraps a single record and 404s when absent', async () => {
    stubUpstream(200, [{ id: 7, name: 'x' }])
    const found = mockRes()
    await handleViaPostgrest(mockReq('GET'), found, ['orders', '7'], { projectId: PROJECT })
    expect(found.body.data).toEqual({ id: 7, name: 'x' })

    stubUpstream(200, [])
    const missing = mockRes()
    await handleViaPostgrest(mockReq('GET'), missing, ['orders', '7'], { projectId: PROJECT })
    expect(missing.statusCode).toBe(404)
  })

  it('returns 201 with the legacy message on create', async () => {
    stubUpstream(201, [{ id: 9 }])
    const res = mockRes()
    await handleViaPostgrest(mockReq('POST', {}, { name: 'x' }), res, ['orders'], { projectId: PROJECT })
    expect(res.statusCode).toBe(201)
    expect(res.body.message).toBe('Record created successfully')
  })

  it('404s an update that matched nothing, without revealing whether RLS hid it', async () => {
    stubUpstream(200, [])
    const res = mockRes()
    await handleViaPostgrest(mockReq('PATCH', {}, { a: 1 }), res, ['orders', '7'], { projectId: PROJECT })
    expect(res.statusCode).toBe(404)
  })
})

describe('error handling', () => {
  it('replays one request after a newly-created table misses the schema cache', async () => {
    queryRawUnsafe.mockResolvedValue([{ present: true }])
    const responses = [
      { ok: false, status: 404, body: { code: 'PGRST205', message: 'Could not find the table' } },
      { ok: true, status: 200, body: [{ id: 1, name: 'ready' }] },
    ]
    global.fetch = jest.fn(async () => {
      const next = responses.shift()!
      return {
        ok: next.ok,
        status: next.status,
        headers: { get: () => null },
        text: async () => JSON.stringify(next.body),
      }
    }) as unknown as typeof fetch

    jest.useFakeTimers()
    try {
      const res = mockRes()
      const pending = handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
      await jest.advanceTimersByTimeAsync(999)
      expect(global.fetch).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(1)
      await pending

      expect(global.fetch).toHaveBeenCalledTimes(2)
      const [firstUrl, firstRequest] = (global.fetch as jest.Mock).mock.calls[0]
      const [secondUrl, secondRequest] = (global.fetch as jest.Mock).mock.calls[1]
      expect(secondUrl).toBe(firstUrl)
      expect(secondRequest.method).toBe(firstRequest.method)
      expect(secondRequest.headers).toBe(firstRequest.headers)
      expect(secondRequest.body).toBe(firstRequest.body)
      expect(res.statusCode).toBe(200)
      expect(res.body.data).toEqual([{ id: 1, name: 'ready' }])
    } finally {
      jest.useRealTimers()
    }
  })

  it('replays PGRST205 only once when the cache miss persists', async () => {
    queryRawUnsafe.mockResolvedValue([{ present: true }])
    stubUpstream(404, { code: 'PGRST205', message: 'Could not find the table' })

    jest.useFakeTimers()
    try {
      const res = mockRes()
      const pending = handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
      await jest.advanceTimersByTimeAsync(1_000)
      await pending

      expect(global.fetch).toHaveBeenCalledTimes(2)
      expect(res.statusCode).toBe(503)
      expect(res.body.layer).toBe('platform')
      expect(res.body.diagnosis).toMatch(/schema cache/i)
    } finally {
      jest.useRealTimers()
    }
  })

  it('returns an immediate 404 when the table really is absent', async () => {
    queryRawUnsafe.mockResolvedValue([{ present: false }])
    stubUpstream(404, { code: 'PGRST205', message: 'Could not find the table' })

    const res = mockRes()
    await handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })

    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(404)
    expect(res.body.layer).toBe('api')
  })

  it('returns 503 if it cannot check whether the table exists', async () => {
    queryRawUnsafe.mockRejectedValue(new Error('catalog unavailable'))
    stubUpstream(404, { code: 'PGRST205' })

    const res = mockRes()
    await handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })

    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(503)
  })

  it('keeps the original cache miss when the replay cannot reach PostgREST', async () => {
    queryRawUnsafe.mockResolvedValue([{ present: true }])
    global.fetch = jest.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        headers: { get: () => null },
        text: async () => JSON.stringify({ code: 'PGRST205' }),
      })
      .mockRejectedValueOnce(new Error('connection lost')) as unknown as typeof fetch

    jest.useFakeTimers()
    try {
      const res = mockRes()
      const pending = handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
      await jest.advanceTimersByTimeAsync(1_000)
      await pending

      expect(global.fetch).toHaveBeenCalledTimes(2)
      expect(res.statusCode).toBe(503)
      expect(res.body.code).toBe('DATA_PLANE_UNAVAILABLE')
    } finally {
      jest.useRealTimers()
    }
  })

  it('replays a write only after PostgREST reports it never found the table', async () => {
    queryRawUnsafe.mockResolvedValue([{ present: true }])
    const responses = [
      { ok: false, status: 404, body: { code: 'PGRST205' } },
      { ok: true, status: 201, body: [{ id: 1 }] },
    ]
    global.fetch = jest.fn(async () => {
      const next = responses.shift()!
      return {
        ok: next.ok,
        status: next.status,
        headers: { get: () => null },
        text: async () => JSON.stringify(next.body),
      }
    }) as unknown as typeof fetch

    jest.useFakeTimers()
    try {
      const res = mockRes()
      const branchSchema = `workspace_${PROJECT}_br_test`
      const pending = handleViaPostgrest(mockReq('POST', {}, { name: 'new' }), res, ['orders'], {
        projectId: PROJECT,
        branchSchema,
      })
      await jest.advanceTimersByTimeAsync(1_000)
      await pending

      expect(global.fetch).toHaveBeenCalledTimes(2)
      const first = (global.fetch as jest.Mock).mock.calls[0]
      const second = (global.fetch as jest.Mock).mock.calls[1]
      expect(second[0]).toBe(first[0])
      expect(second[1].method).toBe('POST')
      expect(second[1].body).toBe(first[1].body)
      expect(second[1].headers).toBe(first[1].headers)
      expect(second[1].headers['content-profile']).toBe(branchSchema)
      expect(queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('pg_class'), branchSchema, 'orders')
      expect(res.statusCode).toBe(201)
    } finally {
      jest.useRealTimers()
    }
  })

  describe('while PostgREST reloads its schema cache (PGRST002)', () => {
    // Production QA re-test (2026-11-16): during a merge the REST API briefly
    // answered 503 DATA_PLANE_UNAVAILABLE. PostgREST refuses requests with
    // PGRST002 while a failed schema-cache reload is retried, about a second,
    // and refuses them before running anything, so the gateway sends them again.
    const REFUSAL = { code: 'PGRST002', message: 'Could not query the database for the schema cache. Retrying.' }

    /** Answers in order; the last answer repeats. */
    function upstreamAnswers(answers: Array<{ status: number; body: unknown }>) {
      global.fetch = jest.fn(async () => {
        const next = answers.length > 1 ? answers.shift()! : answers[0]
        return {
          ok: next.status >= 200 && next.status < 300,
          status: next.status,
          headers: { get: () => null },
          text: async () => JSON.stringify(next.body),
        }
      }) as unknown as typeof fetch
    }

    let random: jest.SpyInstance
    beforeEach(() => {
      jest.useFakeTimers()
      // No jitter: each wait is exactly 100 ms.
      random = jest.spyOn(Math, 'random').mockReturnValue(0.5)
    })
    afterEach(() => {
      random.mockRestore()
      jest.useRealTimers()
    })

    it('sends the request again and answers 200 once the cache is back', async () => {
      upstreamAnswers([
        { status: 503, body: REFUSAL },
        { status: 200, body: [{ id: 1, name: 'ready' }] },
      ])
      const res = mockRes()
      const pending = handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
      await jest.advanceTimersByTimeAsync(99)
      expect(global.fetch).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(1)
      await pending

      expect(global.fetch).toHaveBeenCalledTimes(2)
      const [firstUrl, first] = (global.fetch as jest.Mock).mock.calls[0]
      const [secondUrl, second] = (global.fetch as jest.Mock).mock.calls[1]
      expect(secondUrl).toBe(firstUrl)
      expect(second.method).toBe(first.method)
      expect(second.headers).toBe(first.headers)
      expect(res.statusCode).toBe(200)
      expect(res.body.data).toEqual([{ id: 1, name: 'ready' }])
      expect(res.headers['retry-after']).toBeUndefined()
    })

    it('sends a write again with the same body, because PostgREST never ran it', async () => {
      upstreamAnswers([
        { status: 503, body: REFUSAL },
        { status: 503, body: REFUSAL },
        { status: 201, body: [{ id: 9, name: 'x' }] },
      ])
      const res = mockRes()
      const pending = handleViaPostgrest(mockReq('POST', {}, { name: 'x' }), res, ['orders'], { projectId: PROJECT })
      await jest.advanceTimersByTimeAsync(200)
      await pending

      expect(global.fetch).toHaveBeenCalledTimes(3)
      const calls = (global.fetch as jest.Mock).mock.calls
      for (const [url, init] of calls.slice(1)) {
        expect(url).toBe(calls[0][0])
        expect(init.method).toBe('POST')
        expect(init.body).toBe(calls[0][1].body)
        expect(init.headers).toBe(calls[0][1].headers)
      }
      expect(JSON.parse(calls[2][1].body)).toEqual({ name: 'x' })
      expect(res.statusCode).toBe(201)
      expect(res.body.data).toEqual({ id: 9, name: 'x' })
    })

    // Production QA (2026-11-30): during a merge 35 answers took 1.6 to 2.3 s.
    // The waits grew (250, 500, 1000 ms), so a cache back after 0.8 s kept the
    // request waiting until 1.75 s. Even waits answer it within one of them.
    it('answers within one short wait of the cache coming back', async () => {
      upstreamAnswers([
        ...Array.from({ length: 8 }, () => ({ status: 503, body: REFUSAL })),
        { status: 200, body: [{ id: 1, name: 'ready' }] },
      ])
      const res = mockRes()
      const pending = handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
      await jest.advanceTimersByTimeAsync(799)
      expect(res.statusCode).toBe(0)
      await jest.advanceTimersByTimeAsync(1)
      await pending

      expect(global.fetch).toHaveBeenCalledTimes(9)
      expect(res.statusCode).toBe(200)
    })

    it('answers 503 with Retry-After: 1 when the refusal outlasts about 2 s', async () => {
      upstreamAnswers([{ status: 503, body: REFUSAL }])
      const res = mockRes()
      const pending = handleViaPostgrest(mockReq('PATCH', {}, { name: 'x' }), res, ['orders', '7'], { projectId: PROJECT })
      await jest.advanceTimersByTimeAsync(1_999)
      expect(global.fetch).toHaveBeenCalledTimes(20)
      expect(res.statusCode).toBe(0)
      await jest.advanceTimersByTimeAsync(1)
      await pending

      expect(global.fetch).toHaveBeenCalledTimes(21)
      expect(res.statusCode).toBe(503)
      expect(res.headers['retry-after']).toBe('1')
      expect(res.body.code).toBe('DATA_PLANE_UNAVAILABLE')
      expect(res.body.error).toMatch(/did not run this request/)
      expect(res.body.layer).toBe('platform')
    })

    it('never waits more than 2 s in all, however the jitter falls', async () => {
      random.mockReturnValue(0.999999)
      upstreamAnswers([{ status: 503, body: REFUSAL }])
      const res = mockRes()
      const pending = handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
      await jest.advanceTimersByTimeAsync(1_999)
      expect(res.statusCode).toBe(0)
      await jest.advanceTimersByTimeAsync(1)
      await pending

      // Waits of 120 ms, the last cut to end on the budget: 17 resends.
      expect(global.fetch).toHaveBeenCalledTimes(18)
      expect(res.statusCode).toBe(503)
      expect(res.headers['retry-after']).toBe('1')
    })

    // The budget is read off the wall clock. One stepped back during a refusal
    // (here: a clock that never moves) must not keep a request resending.
    it('stops after 25 resends even when the clock does not move', async () => {
      const frozen = jest.spyOn(Date, 'now').mockReturnValue(Date.now())
      try {
        upstreamAnswers([{ status: 503, body: REFUSAL }])
        const res = mockRes()
        const pending = handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
        await jest.advanceTimersByTimeAsync(5_000)
        await pending

        expect(global.fetch).toHaveBeenCalledTimes(26)
        expect(res.statusCode).toBe(503)
        expect(res.headers['retry-after']).toBe('1')
      } finally {
        frozen.mockRestore()
      }
    })

    it('does not send again a 503 that is not PGRST002', async () => {
      // No database connection (PGRST000): it may not clear within a second,
      // and a write refused for another reason is not known to be unrun.
      upstreamAnswers([{ status: 503, body: { code: 'PGRST000', message: 'Could not connect' } }])
      const res = mockRes()
      await handleViaPostgrest(mockReq('POST', {}, { name: 'x' }), res, ['orders'], { projectId: PROJECT })

      expect(global.fetch).toHaveBeenCalledTimes(1)
      expect(res.statusCode).toBeGreaterThanOrEqual(500)
      expect(res.headers['retry-after']).toBeUndefined()
    })
  })

  it('maps a unique violation to 409', async () => {
    stubUpstream(400, { code: '23505', message: 'duplicate key' })
    const res = mockRes()
    await handleViaPostgrest(mockReq('POST', {}, {}), res, ['orders'], { projectId: PROJECT })
    expect(res.statusCode).toBe(409)
  })

  it('never echoes PostgREST wording on a privilege error', async () => {
    // "permission denied for table users" names a table the caller was not
    // meant to learn exists.
    stubUpstream(403, { code: '42501', message: 'permission denied for table users' })
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
    expect(JSON.stringify(res.body)).not.toMatch(/users|permission denied/i)
    expect(res.body.code).toBe('FORBIDDEN')
  })

  it('returns 502 when the upstream is unreachable', async () => {
    global.fetch = jest.fn(async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
    expect(res.statusCode).toBe(502)
    expect(res.body.code).toBe('UPSTREAM_UNAVAILABLE')
  })

  it('returns 504 when the upstream times out', async () => {
    global.fetch = jest.fn(async () => {
      const e = new Error('aborted'); e.name = 'AbortError'; throw e
    }) as unknown as typeof fetch
    const res = mockRes()
    await handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })
    expect(res.statusCode).toBe(504)
  })
})

describe('configuration guards', () => {
  it('declines when PostgREST is not configured, so the legacy path runs', async () => {
    delete process.env.POSTGREST_JWT_SECRET
    const res = mockRes()
    expect(await handleViaPostgrest(mockReq('GET'), res, ['orders'], { projectId: PROJECT })).toBe(false)
  })
})

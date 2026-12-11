/**
 * Contract tests for the PostgREST translation layer.
 *
 * These assert the things that break QUIETLY. A wrong status code is reported by
 * the first caller who sees it; a missing soft-delete predicate serves deleted
 * rows to everyone and is reported by nobody.
 */

import {
  parseContentRange,
  toApiError,
  toListEnvelope,
  wantsExactCount,
  toRecordEnvelope,
  translateReadQuery,
  stripUpstreamError,
  v2GrammarIn,
} from '@/lib/postgrest/translate'
import { isOperationEnabled, operationFor } from '@/lib/postgrest/exposure'

describe('translateReadQuery — soft delete', () => {
  it('hides soft-deleted rows on every read of a soft-delete table', () => {
    const { search } = translateReadQuery({ query: {}, hasSoftDelete: true })
    expect(search).toContain('deleted_at=is.null')
  })

  it('lifts the predicate only for an explicit include_deleted=true', () => {
    const on = translateReadQuery({ query: { include_deleted: 'true' }, hasSoftDelete: true })
    expect(on.search).not.toContain('deleted_at')

    // Anything other than the exact opt-in keeps rows hidden — "1", "yes" and a
    // bare flag must not be enough to expose deleted data.
    for (const v of ['1', 'yes', 'TRUE', '']) {
      const off = translateReadQuery({ query: { include_deleted: v }, hasSoftDelete: true })
      expect(off.search).toContain('deleted_at=is.null')
    }
  })

  it('does not add the predicate to tables without deleted_at', () => {
    const { search } = translateReadQuery({ query: {}, hasSoftDelete: false })
    expect(search).not.toContain('deleted_at')
  })

  it('applies the predicate to single-record fetches too', () => {
    // A get-by-id that skipped the filter would resurrect one deleted row —
    // exactly the row someone might probe for.
    const { search } = translateReadQuery({
      query: {},
      hasSoftDelete: true,
      recordId: '11111111-1111-1111-1111-111111111111',
    })
    expect(search).toContain('deleted_at=is.null')
  })
})

describe('translateReadQuery — grammar', () => {
  it('converts bare equality to PostgREST operator form', () => {
    const { search } = translateReadQuery({ query: { status: 'paid' }, hasSoftDelete: false })
    expect(search).toContain('status=eq.paid')
  })

  it('collapses sort+order into PostgREST order syntax', () => {
    const desc = translateReadQuery({
      query: { sort: 'created_at', order: 'desc' },
      hasSoftDelete: false,
    })
    expect(desc.search).toContain(`order=${encodeURIComponent('created_at.desc')}`)

    const asc = translateReadQuery({ query: { sort: 'created_at' }, hasSoftDelete: false })
    expect(asc.search).toContain(`order=${encodeURIComponent('created_at.asc')}`)
  })

  it('drops keys that are not valid identifiers', () => {
    // The legacy executor ignored these. Forwarding them would turn a
    // previously-inert param into a live predicate.
    const { search } = translateReadQuery({
      query: { 'x;DROP': 'v', 'a b': 'v', "or'1'='1": 'v' },
      hasSoftDelete: false,
    })
    expect(search).not.toContain('DROP')
    expect(search).not.toContain('a b')
    expect(search).not.toContain("or'")
  })

  it('does not treat reserved control params as column filters', () => {
    const { search } = translateReadQuery({
      query: { limit: '10', offset: '5', sort: 'id', page: '2', cursor: 'abc' },
      hasSoftDelete: false,
    })
    expect(search).not.toContain('page=eq.')
    expect(search).not.toContain('cursor=eq.')
    expect(search).not.toContain('limit=eq.')
  })

  it('clamps limit and rejects nonsense values', () => {
    expect(translateReadQuery({ query: { limit: '999999' }, hasSoftDelete: false }).limit).toBe(1000)
    expect(translateReadQuery({ query: { limit: '-5' }, hasSoftDelete: false }).limit).toBe(50)
    expect(translateReadQuery({ query: { limit: 'abc' }, hasSoftDelete: false }).limit).toBe(50)
    expect(translateReadQuery({ query: { offset: '-1' }, hasSoftDelete: false }).offset).toBe(0)
  })

  it('takes the first value when a param is repeated', () => {
    // ?status=a&status=b arrives as an array; picking the array itself would
    // stringify to "a,b" and become a different predicate than either.
    const { search } = translateReadQuery({
      query: { status: ['paid', 'unpaid'] },
      hasSoftDelete: false,
    })
    expect(search).toContain('status=eq.paid')
    expect(search).not.toContain('unpaid')
  })
})

describe('equality values reach PostgREST as written', () => {
  // PostgREST reads everything after `eq.` as the value, quote marks included:
  // a query-string filter is parsed with `pOpExpr pSingleVal`, and
  // `pSingleVal = toS <$> many anyChar` (PostgREST v14.15,
  // src/PostgREST/ApiRequest/QueryParams.hs). Double quotes are an escape only
  // inside in.(…) and or=(…). /db used to wrap any value with a dot, comma,
  // slash or space in quotes, so ?email=… and ?image_url=… compared against
  // the value with its quote marks and matched nothing (production audit
  // 2026-12-05, D6).
  const sent = (query: Record<string, string>) =>
    new URLSearchParams(translateReadQuery({ query, hasSoftDelete: false }).search)

  it.each([
    ['email', 'ana@example.com'],
    ['image_url', 'https://picsum.photos/seed/earbuds/600/600'],
    ['description', 'Bluetooth 5.3 earbuds with 24 hours of battery life.'],
    ['price', '1.5'],
    ['tags', 'a,b'],
    ['title', '(draft) "launch" \\ notes'],
  ])('?%s=%s is sent as eq.<the value>', (column, value) => {
    expect(sent({ [column]: value }).get(column)).toBe(`eq.${value}`)
  })

  it('leaves ordinary values as they were', () => {
    expect(sent({ status: 'paid' }).get('status')).toBe('eq.paid')
    expect(sent({ slug: 'a-b_c' }).get('slug')).toBe('eq.a-b_c')
  })

  it('a value cannot add a filter or an operator of its own', () => {
    // The whole value is one percent-encoded query value, and PostgREST takes
    // all of it as the operand, so neither an ampersand nor a quote ends it.
    const params = sent({ name: 'x&role=eq.admin', note: 'x",role.eq.admin' })
    expect(params.get('name')).toBe('eq.x&role=eq.admin')
    expect(params.get('note')).toBe('eq.x",role.eq.admin')
    expect(params.get('role')).toBeNull()
  })

  it('a record id is sent as written', () => {
    const { search } = translateReadQuery({ query: {}, hasSoftDelete: false, recordId: '42' })
    expect(new URLSearchParams(search).get('id')).toBe('eq.42')
  })
})

describe('pagination envelope', () => {
  it('parses Content-Range totals', () => {
    expect(parseContentRange('0-24/573')).toBe(573)
    expect(parseContentRange('*/0')).toBe(0)
  })

  it('returns null when the count is unavailable', () => {
    expect(parseContentRange('0-24/*')).toBeNull()
    expect(parseContentRange(null)).toBeNull()
    expect(parseContentRange('')).toBeNull()
  })

  it('reproduces the legacy {data,pagination} shape', () => {
    // Asserted with toEqual, not toMatchObject: a MISSING field is the failure
    // mode here. The parity verifier caught nextCursor being absent while every
    // unit test passed, because the tests asserted the fields I remembered
    // rather than the fields the old engine actually returns.
    const env = toListEnvelope([{ id: 1 }, { id: 2 }], '0-1/57', 2, 0)
    expect(env.data).toHaveLength(2)
    expect(env.pagination).toEqual({
      total: 57, limit: 2, offset: 0, hasMore: true, nextCursor: 2,
    })
  })

  it('emits nextCursor: null rather than omitting it on the last page', () => {
    // undefined and null are different to a client that checks the field.
    const env = toListEnvelope([{ id: 3 }], '2-2/3', 2, 2)
    expect(env.pagination.nextCursor).toBeNull()
    expect('nextCursor' in env.pagination).toBe(true)
  })

  it('carries the last row id as the cursor when more pages remain', () => {
    const env = toListEnvelope([{ id: 'a' }, { id: 'b' }], '0-1/9', 2, 0)
    expect(env.pagination.nextCursor).toBe('b')
  })

  it('reports hasMore=false on the final page', () => {
    const env = toListEnvelope([{ id: 3 }], '2-2/3', 2, 2)
    expect(env.pagination.hasMore).toBe(false)
  })

  it('with one row past the page, trims it and knows hasMore exactly', () => {
    const more = toListEnvelope([{ id: 1 }, { id: 2 }, { id: 3 }], '0-2/*', 2, 0, { extraRow: true })
    expect(more.data).toEqual([{ id: 1 }, { id: 2 }])
    expect(more.pagination).toEqual({ total: null, limit: 2, offset: 0, hasMore: true, nextCursor: 2 })

    // Exactly a page left: a full page is no longer read as "more follow".
    const end = toListEnvelope([{ id: 1 }, { id: 2 }], '0-1/*', 2, 0, { extraRow: true })
    expect(end.pagination).toEqual({ total: 2, limit: 2, offset: 0, hasMore: false, nextCursor: null })
  })

  it('does not place the end of the rows by an offset past it', () => {
    expect(toListEnvelope([], '*/*', 2, 10, { extraRow: true }).pagination.total).toBeNull()
    expect(toListEnvelope([], '*/*', 2, 0, { extraRow: true }).pagination.total).toBe(0)
  })

  it('reads count=exact as a request for a total, not a filter', () => {
    expect(wantsExactCount({ count: 'exact' }, undefined)).toBe(true)
    expect(wantsExactCount({}, 'return=minimal, count=exact')).toBe(true)
    expect(wantsExactCount({ count: '5' }, undefined)).toBe(false)
    expect(wantsExactCount({}, undefined)).toBe(false)
    expect(translateReadQuery({ query: { count: 'exact' }, hasSoftDelete: false }).search).not.toContain('count')
    expect(translateReadQuery({ query: { count: '5' }, hasSoftDelete: false }).search).toContain('count=eq.5')
  })

  it('infers hasMore from a full page when the total is unknown', () => {
    // Claiming "no more rows" without knowing would stop a paginating client
    // early and silently truncate its results.
    const full = toListEnvelope([{ id: 1 }, { id: 2 }], null, 2, 0)
    expect(full.pagination.hasMore).toBe(true)

    const partial = toListEnvelope([{ id: 1 }], null, 2, 0)
    expect(partial.pagination.hasMore).toBe(false)
  })
})

describe('toApiError', () => {
  it('maps constraint SQLSTATEs to the statuses the old executor used', () => {
    expect(toApiError(400, { code: '23505', message: 'dup' }).status).toBe(409)
    expect(toApiError(400, { code: '23503', message: 'fk' }).status).toBe(409)
    expect(toApiError(400, { code: '23502', message: 'null' }).status).toBe(400)
    expect(toApiError(400, { code: '42P01', message: 'no table' }).status).toBe(404)
  })

  it('does not echo PostgREST wording for authorization failures', () => {
    // PostgREST names the role and the policy; a caller learning that
    // `service_role` exists, or which policy denied them, is a free hint.
    const res = toApiError(403, { code: '42501', message: 'permission denied for table users' })
    expect(res.body.error).not.toMatch(/users|role|policy/i)
    expect(res.body.code).toBe('FORBIDDEN')
  })

  it('never surfaces internal detail on a 5xx', () => {
    const res = toApiError(500, { message: 'connection to server at "10.0.0.5" failed' })
    expect(res.body.error).toBe('Internal server error')
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.5')
  })
})

describe('operation mapping', () => {
  it('names operations the way the legacy executor did', () => {
    expect(operationFor('GET', false)).toBe('list')
    expect(operationFor('GET', true)).toBe('get')
    expect(operationFor('POST', false)).toBe('create')
    expect(operationFor('PATCH', true)).toBe('update')
    expect(operationFor('DELETE', true)).toBe('delete')
  })

  it('refuses unbounded update and delete', () => {
    // A PATCH or DELETE with no record id would apply to every row the caller
    // can see. The legacy executor required an id; so does this.
    expect(operationFor('PATCH', false)).toBeNull()
    expect(operationFor('DELETE', false)).toBeNull()
  })
})

describe('isOperationEnabled', () => {
  it('reads every stored shape of the operations field', () => {
    expect(isOperationEnabled(['GET', 'POST'], 'list')).toBe(true)
    expect(isOperationEnabled([{ method: 'DELETE' }], 'delete')).toBe(true)
    expect(isOperationEnabled({ get: true, delete: false }, 'list')).toBe(true)
  })

  it('denies when the operation is absent or switched off', () => {
    expect(isOperationEnabled(['GET'], 'delete')).toBe(false)
    expect(isOperationEnabled({ delete: false }, 'delete')).toBe(false)
  })

  it('denies on an unreadable value rather than allowing', () => {
    // A stored value this code cannot parse is not evidence of permission.
    expect(isOperationEnabled(null, 'list')).toBe(false)
    expect(isOperationEnabled(undefined, 'list')).toBe(false)
    expect(isOperationEnabled('everything', 'list')).toBe(false)
    expect(isOperationEnabled([], 'list')).toBe(false)
  })
})

describe('record envelopes', () => {
  it('keeps the legacy messages so clients asserting on them still pass', () => {
    expect(toRecordEnvelope({ id: 1 }, 'created').message).toBe('Record created successfully')
    expect(toRecordEnvelope({ id: 1 }, 'updated').message).toBe('Record updated successfully')
    expect(toRecordEnvelope({ id: 1 }, 'fetched').message).toBeUndefined()
  })
})

/**
 * ── PGRST106 must not be a 4xx, and must not echo PostgREST's message ────────
 *
 * PostgREST answers a request for an unregistered schema with
 *
 *   406  {"code":"PGRST106","message":"Invalid schema: workspace_<id>. Only the
 *         following schemas are exposed: workspace_<a>, workspace_<b>, ..."}
 *
 * Two independent failures came out of passing that through:
 *
 *  1. A server-side provisioning gap was reported as the caller's fault — 406
 *     with code BAD_REQUEST, which is also self-contradictory (406 says the
 *     representation was unacceptable, BAD_REQUEST says the request was
 *     malformed). Every reader, human and agent, went to debug the client. One
 *     did, for a whole build, before rewriting their data layer around it.
 *
 *  2. That message enumerates every OTHER tenant's schema. A real user's
 *     unrelated key was handed four other customers' project ids.
 */
describe('toApiError — an upsert with no conflict target', () => {
  it('names the problem and how to make an index an upsert can use', () => {
    const out = toApiError(400, {
      code: '42P10',
      message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification',
    })
    expect(out.status).toBe(400)
    expect(out.body.code).toBe('UPSERT_TARGET_NOT_UNIQUE')
    expect(out.body.error).toMatch(/on_conflict columns/)
    expect(out.body.hint).toMatch(/WHERE deleted_at IS NULL/)
    // A UNIQUE INDEX declared in SQL is made as written, over every row, so the
    // statement itself is the answer; no `WHERE true` is needed. It names the
    // call an agent has (apply_migration), never create_index, which no agent
    // is offered (production QA, 2026-12-02).
    expect(out.body.hint).toMatch(/CREATE UNIQUE INDEX … ON <table> \(<columns>\) in SQL, sent to apply_migration, which creates it as written/)
    expect(out.body.hint).not.toMatch(/create_index/)
    expect(out.body.hint).not.toMatch(/WHERE true/)
  })
})

describe('toApiError — data-plane provisioning errors', () => {
  it('maps PGRST106 to 503, never a 4xx', () => {
    const out = toApiError(406, {
      code: 'PGRST106',
      message:
        'Invalid schema: workspace_7e65d1a8-38d1-4130-9cef-48bdf5a5d370. Only the following ' +
        'schemas are exposed: workspace_ce18214a-51bc-42cf-8b69-ffaf495234b0, ' +
        'workspace_07339e54-7b07-4b09-bbf6-5954204d5792',
    })
    expect(out.status).toBe(503)
    expect(out.body.code).toBe('DATA_PLANE_PROVISIONING')
  })

  it('leaks no schema name from the PGRST106 message', () => {
    const out = toApiError(406, {
      code: 'PGRST106',
      message:
        'Invalid schema: workspace_mine. Only the following schemas are exposed: ' +
        'workspace_ce18214a-51bc-42cf-8b69-ffaf495234b0, workspace_07339e54',
    })
    const serialised = JSON.stringify(out.body)
    expect(serialised).not.toMatch(/workspace_/)
    expect(serialised).not.toMatch(/ce18214a/)
    expect(serialised).not.toMatch(/Only the following schemas/)
  })

  it('tells the caller it is not their fault', () => {
    const out = toApiError(406, { code: 'PGRST106', message: 'Invalid schema: x' })
    expect(JSON.stringify(out.body)).toMatch(/not a problem with your request or your key/i)
  })

  it('maps PGRST002 (wedged schema cache) to 503', () => {
    const out = toApiError(503, {
      code: 'PGRST002',
      message: 'Could not query the database for the schema cache. Retrying.',
    })
    expect(out.status).toBe(503)
    expect(out.body.code).toBe('DATA_PLANE_UNAVAILABLE')
  })

  it('never reports a bare 406 as a client error', () => {
    const out = toApiError(406, {})
    expect(out.status).toBe(503)
    expect(out.body.code).not.toBe('BAD_REQUEST')
  })

  it('still reports real constraint violations as the caller\'s 4xx', () => {
    // The fix must not swallow errors that ARE about the request.
    const out = toApiError(400, {
      code: '23514',
      message: 'new row for relation "orders" violates check constraint "chk_orders_payment_status"',
    })
    expect(out.status).toBe(400)
    expect(out.body.code).toBe('DB_CONSTRAINT_ERROR')
    expect(out.body.error).toMatch(/check constraint/)
  })
})

/**
 * v2 forwards PostgREST's response verbatim — that is its entire purpose, and
 * it stays true for SUCCESS bodies. ERROR bodies are written for an operator
 * who owns the instance, and one of them lists every tenant.
 */
describe('stripUpstreamError — v2 passthrough', () => {
  it('refuses to forward the PGRST106 schema list', () => {
    const out = stripUpstreamError(406, {
      code: 'PGRST106',
      message: 'Invalid schema: workspace_a. Only the following schemas are exposed: workspace_b, workspace_c',
    })
    expect(out.status).toBe(503)
    expect(JSON.stringify(out.body)).not.toMatch(/workspace_/)
  })

  it('keeps PostgREST\'s shape so its clients still parse the error', () => {
    const out = stripUpstreamError(400, {
      code: '23505',
      message: 'duplicate key value violates unique constraint "users_email_key"',
      details: 'Key (email)=(a@b.c) already exists.',
    })
    expect(out.status).toBe(400)
    expect(out.body.code).toBe('23505')
    expect(out.body.message).toMatch(/duplicate key/)
    expect(out.body.details).toMatch(/already exists/)
  })

  it("answers a privilege error with PostgREST's code, without naming the table", () => {
    const out = stripUpstreamError(403, {
      code: '42501',
      message: 'permission denied for table users',
    })
    expect(out.status).toBe(403)
    expect(out.body.code).toBe('42501')
    expect(JSON.stringify(out.body)).not.toMatch(/users/)
  })

  it('says why an upsert found no conflict target, and how to make one', () => {
    const out = stripUpstreamError(400, {
      code: '42P10',
      message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification',
      details: null,
      hint: null,
    })
    expect(out.status).toBe(400)
    expect(out.body.code).toBe('42P10')
    expect(out.body.message).toBe('there is no unique or exclusion constraint matching the ON CONFLICT specification')
    // The call an agent has (apply_migration), never create_index, which no
    // agent is offered (production QA, 2026-12-02).
    expect(out.body.hint).toMatch(/in SQL, sent to apply_migration, which creates it as written/)
    expect(out.body.hint).not.toMatch(/create_index/)
  })

  it('reduces anything unrecognised rather than forwarding it', () => {
    const out = stripUpstreamError(500, {
      code: 'XX000',
      message: 'internal error: connection to backenly_authenticator@10.0.0.4 failed',
    })
    expect(JSON.stringify(out.body)).not.toMatch(/backenly_authenticator|10\.0\.0\.4/)
  })
})

/**
 * Production QA (2026-11-09): "abc" sent for an integer column through /db came
 * back DB_CONSTRAINT_ERROR, while /database/insert answered the same row
 * VALIDATION_ERROR. A value of the wrong type or format, a value too long and
 * a column the table does not have are about the request's values, not a
 * constraint the row broke.
 */
describe('toApiError — which errors are about the values sent', () => {
  const code = (pg: string) => toApiError(400, { code: pg, message: 'm' }).body.code

  it('labels a value of the wrong type, format or length, and an unknown column, VALIDATION_ERROR', () => {
    expect(code('22P02')).toBe('VALIDATION_ERROR') // invalid input syntax for type integer: "abc"
    expect(code('22007')).toBe('VALIDATION_ERROR') // invalid datetime format
    expect(code('22001')).toBe('VALIDATION_ERROR') // value too long
    expect(code('42703')).toBe('VALIDATION_ERROR') // column does not exist
  })

  it('keeps DB_CONSTRAINT_ERROR for a constraint the row broke, and TABLE_NOT_FOUND', () => {
    for (const pg of ['23502', '23503', '23505', '23514']) expect(code(pg)).toBe('DB_CONSTRAINT_ERROR')
    expect(code('42P01')).toBe('TABLE_NOT_FOUND')
  })

  it('keeps the status it had', () => {
    expect(toApiError(400, { code: '22P02', message: 'm' }).status).toBe(400)
    expect(toApiError(400, { code: '42703', message: 'm' }).status).toBe(400)
  })
})

/**
 * Production QA (2026-11-30, was #16): a v1 insert with a column the table does
 * not have answered 400 "Request could not be completed", while the same insert
 * on /api/v2 said "Could not find the 'email' column of 'admins'". PostgREST
 * refuses it as PGRST204, which toApiError did not know, so v1 never said which
 * column. It is answered as PostgreSQL's 42703 is, in /database/insert's words.
 */
describe('toApiError — a column the table does not have (PGRST204)', () => {
  const upstream = { code: 'PGRST204', details: null, hint: null, message: "Could not find the 'email' column of 'admins' in the schema cache" }

  it('names the column and the table, as a validation error', () => {
    expect(toApiError(400, upstream, 'admins')).toEqual({
      status: 400,
      body: {
        error: 'Column "email" does not exist on "admins".',
        code: 'VALIDATION_ERROR',
        hint: 'Send only columns the table has, written exactly as they were created. If the column was added a moment ago, send the request again.',
      },
    })
  })

  it('reads the table out of the message when it is not given, without a schema in front of it', () => {
    expect(toApiError(400, upstream).body.error).toBe('Column "email" does not exist on "admins".')
    const qualified = { ...upstream, message: "Could not find the 'email' column of 'workspace_9f2c.admins' in the schema cache" }
    const body = JSON.stringify(toApiError(400, qualified).body)
    expect(body).toContain('Column \\"email\\" does not exist on \\"admins\\".')
    expect(body).not.toMatch(/workspace_/)
  })

  it('still says what kind of mistake it is when the message is not in the form it knows', () => {
    expect(toApiError(400, { code: 'PGRST204', message: 'something else' }, 'admins').body).toMatchObject({
      error: 'A column this request names does not exist on "admins".',
      code: 'VALIDATION_ERROR',
    })
    expect(toApiError(400, { code: 'PGRST204' }).body.error).toBe('A column this request names does not exist.')
  })

  it('never answers "Request could not be completed" for it', () => {
    expect(toApiError(400, upstream, 'admins').body.error).not.toBe('Request could not be completed')
  })
})

/**
 * Production QA (2026-11-09): a 20,000-row batch to /api/v2 came back
 * `400 REQUEST_FAILED, "Request could not be completed"`, and the reason was
 * only in the runtime's log. stripUpstreamError forwarded a short list of
 * codes and replaced every other 4xx with that sentence, PostgREST's own
 * request errors included: rows whose keys differ (PGRST102), a column the
 * table does not have (PGRST204), the project's own RAISE EXCEPTION (P0001).
 * Each describes the request the caller made.
 */
describe('stripUpstreamError — errors about the request the caller made', () => {
  const forwarded = (status: number, body: Record<string, unknown>) => stripUpstreamError(status, body)

  it('keeps PostgREST’s reason for a request it refused', () => {
    const out = forwarded(400, { code: 'PGRST102', message: 'All object keys must match', details: null, hint: null })
    expect(out).toEqual({ status: 400, body: { code: 'PGRST102', message: 'All object keys must match', details: null, hint: null } })
    expect(forwarded(400, { code: 'PGRST122', message: 'Invalid preferences given with handling=strict' }).body.code).toBe('PGRST122')
  })

  it('keeps an unknown column on a write, the v2 form of 42703', () => {
    const out = forwarded(400, { code: 'PGRST204', message: "Could not find the 'colour' column of 'products' in the schema cache" })
    expect(out.body).toMatchObject({ code: 'PGRST204', message: expect.stringContaining("'colour' column") })
  })

  it('keeps the project’s own RAISE EXCEPTION text', () => {
    const out = forwarded(400, { code: 'P0001', message: 'Orders over 500 need approval' })
    expect(out.body).toMatchObject({ code: 'P0001', message: 'Orders over 500 need approval' })
  })

  // Production QA, 2026-11-27: a table that does not exist answered 404
  // "Request could not be completed" on v2.
  it('says which table does not exist, in PostgREST’s shape and under its code', () => {
    const upstream = {
      code: 'PGRST205',
      details: null,
      hint: "Perhaps you meant the table 'workspace_9f2c.admins'",
      message: "Could not find the table 'workspace_9f2c.prodcuts' in the schema cache",
    }
    // The handler passes the table the request named.
    expect(stripUpstreamError(404, upstream, 'prodcuts')).toEqual({
      status: 404,
      body: {
        code: 'PGRST205',
        message: 'Could not find the table "prodcuts" in this project.',
        details: null,
        hint: 'Check the name: it is written exactly as the table was created. If the table was created a moment ago, send the request again.',
      },
    })
    // Without it, the name is read back out of PostgREST's message, without the schema.
    expect(forwarded(404, upstream).body.message).toBe('Could not find the table "prodcuts" in this project.')
    expect(forwarded(404, { code: 'PGRST205' }).body.message).toBe('Could not find the table this request names in this project.')
  })

  it('passes on neither the schema’s name nor the other table PostgREST suggests', () => {
    const out = JSON.stringify(
      stripUpstreamError(404, {
        code: 'PGRST205',
        hint: "Perhaps you meant the table 'workspace_9f2c.admins'",
        message: "Could not find the table 'workspace_9f2c.prodcuts' in the schema cache",
      }, 'prodcuts'),
    )
    expect(out).not.toMatch(/workspace_/)
    expect(out).not.toMatch(/admins/)
    expect(out).not.toMatch(/Perhaps you meant/)
  })

  it('still hides the schema list and anything it does not recognise', () => {
    expect(JSON.stringify(forwarded(406, { code: 'PGRST106', message: 'Only the following schemas are exposed: workspace_b' }).body)).not.toMatch(/workspace_/)
    expect(forwarded(400, { code: 'XX000', message: 'internal error at 10.0.0.4' }).body).toEqual({
      code: 'REQUEST_FAILED',
      message: 'Request could not be completed',
    })
  })
})

/**
 * Production QA (2026-11-09): /db reads filters by equality only, and read
 * /api/v2's grammar as data. `?status=eq.paid` matched the literal "eq.paid"
 * and answered 200 with no rows; `?order=created_at.desc` and
 * `?select=*,author(*)` were dropped without a word. Each is refused with the
 * /api/v2 request that does what was asked.
 */
describe('v2GrammarIn — /api/v2 syntax sent to /db', () => {
  const target = { projectId: 'p1', table: 'orders' }
  const refuse = (query: Record<string, string>) => v2GrammarIn(query, target)

  it('refuses an operator filter, naming the /api/v2 request', () => {
    expect(refuse({ status: 'eq.paid' })).toBe(
      '"status=eq.paid" is /api/v2\'s filter syntax. On /db a filter is an equality (?status=paid); ' +
        'for operators, use /api/v2/p1/orders?status=eq.paid.',
    )
    expect(refuse({ total: 'gt.100' })).toMatch(/\/api\/v2\/p1\/orders\?total=gt\.100/)
    expect(refuse({ id: 'in.(1,2)' })).not.toBeNull()
    expect(refuse({ deleted_at: 'is.null' })).not.toBeNull()
    expect(refuse({ name: 'not.ilike.*bot*' })).not.toBeNull()
  })

  it('refuses or/and, a v2 order and an embedding select', () => {
    expect(refuse({ or: '(status.eq.paid,status.eq.sent)' })).toMatch(/^"or" combines filters on \/api\/v2 only/)
    expect(refuse({ order: 'created_at.desc' })).toBe(
      'On /db, sort names the column and order is asc or desc (?sort=created_at&order=desc). ' +
        '"order=created_at.desc" is /api/v2\'s syntax: /api/v2/p1/orders?order=created_at.desc.',
    )
    expect(refuse({ select: '*,author(*)' })).toBe(
      'On /db, select lists columns (?select=id,title). To embed related rows or rename columns, use ' +
        '/api/v2/p1/orders?select=*,author(*).',
    )
  })

  it('leaves /db’s own grammar, and literal values that only look alike, alone', () => {
    expect(refuse({ status: 'paid' })).toBeNull()
    expect(refuse({ domain: 'is.gd' })).toBeNull()
    expect(refuse({ team: 'in.house' })).toBeNull()
    expect(refuse({ sort: 'created_at', order: 'desc', select: 'id,title', limit: '10' })).toBeNull()
    expect(refuse({ select: '*' })).toBeNull()
  })
})

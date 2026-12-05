/**
 * The SDK recovers once when the server refuses the saved end-user token.
 *
 * Production audit 2026-12-05, D8: the data routes now answer 401
 * USER_TOKEN_EXPIRED or INVALID_USER_TOKEN for a token that is sent but is not
 * a session of the project, where they used to read the request as a
 * signed-out visitor. The SDK restores a saved token when it starts, so an app
 * opened a week after sign-in would meet that 401 on its first read. Its request
 * layer now refreshes an expired token once and sends the request again; a
 * token that cannot be refreshed, or is not valid, is forgotten and the request
 * is sent again signed out, which is what it got before.
 */

import '@/tests/helpers/real-web-standard'

import { BackenlyClient, BackenlyError } from '@backenly/sdk'

const PROJECT = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const API = 'https://backenly.test'
const KEY = 'proj_live_recovery_test_not_a_real_key'
const OLD = 'old.token.value'
const NEW = 'new.token.value'
const QUERY = `/api/v1/${PROJECT}/database/query`
const REFRESH = `/api/v1/${PROJECT}/auth/refresh-token`

interface Sent { path: string; method: string; userToken: string | undefined; body: unknown }
type Answer = { status: number; body: unknown }

let sent: Sent[] = []
const realFetch = globalThis.fetch

/** Each path answers from its own list in order; the last answer repeats. */
function serve(answers: Record<string, Answer[]>): void {
  sent = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const headers = (init?.headers ?? {}) as Record<string, string>
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body
    sent.push({ path: url.pathname, method: (init?.method ?? 'GET').toUpperCase(), userToken: headers['X-User-Token'], body })
    const list = answers[url.pathname] ?? [{ status: 404, body: { error: 'no route' } }]
    const next = list.length > 1 ? list.shift()! : list[0]
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

afterAll(() => {
  globalThis.fetch = realFetch
})

function client(token: string | null = OLD): BackenlyClient {
  const c = new BackenlyClient({ projectId: PROJECT, apiKey: KEY, apiUrl: API })
  c.setUserToken(token)
  return c
}

const expired = { status: 401, body: { error: "The end user's session token has expired.", code: 'USER_TOKEN_EXPIRED' } }
const invalid = { status: 401, body: { error: { code: 'INVALID_USER_TOKEN', message: 'The end-user token is not a valid session token for this project.' } } }
const rows = { status: 200, body: { data: { data: [{ id: 1 }] } } }
const query = (c: BackenlyClient) => c.request(QUERY, { method: 'POST', body: JSON.stringify({ table: 'notes' }) })

describe('an expired end-user token', () => {
  it('is refreshed once and the request sent again with the new token', async () => {
    serve({ [QUERY]: [expired, rows], [REFRESH]: [{ status: 200, body: { data: { token: NEW, user: { id: 'u' } } } }] })
    const c = client()
    await expect(query(c)).resolves.toEqual(rows.body)
    expect(sent.map((s) => [s.path, s.userToken])).toEqual([
      [QUERY, OLD],
      [REFRESH, undefined],
      [QUERY, NEW],
    ])
    expect(sent[1].body).toEqual({ token: OLD })
    expect(c.getUserToken()).toBe(NEW)
  })

  it('that cannot be refreshed is forgotten, and the request sent again signed out', async () => {
    serve({ [QUERY]: [expired, rows], [REFRESH]: [{ status: 401, body: { error: 'Token has expired beyond the refresh grace period.' } }] })
    const c = client()
    await expect(query(c)).resolves.toEqual(rows.body)
    expect(sent.map((s) => [s.path, s.userToken])).toEqual([
      [QUERY, OLD],
      [REFRESH, undefined],
      [QUERY, undefined],
    ])
    expect(c.getUserToken()).toBeNull()
  })

  it('met by requests at the same time is refreshed once for all of them', async () => {
    serve({ [QUERY]: [expired, expired, rows], [REFRESH]: [{ status: 200, body: { data: { token: NEW } } }] })
    const c = client()
    await Promise.all([query(c), query(c)])
    expect(sent.filter((s) => s.path === REFRESH)).toHaveLength(1)
    expect(sent.filter((s) => s.path === QUERY && s.userToken === NEW)).toHaveLength(2)
  })

  it('is recovered on the raw requests the Supabase-style client sends too', async () => {
    serve({ [QUERY]: [expired, rows], [REFRESH]: [{ status: 200, body: { data: { token: NEW } } }] })
    const c = client()
    const res = await c.rawRequest(QUERY, { method: 'POST', body: JSON.stringify({ table: 'notes' }) })
    expect(res.status).toBe(200)
    expect(c.getUserToken()).toBe(NEW)
  })
})

describe('a token that is not valid', () => {
  it('is forgotten without a refresh, and the request sent again signed out', async () => {
    serve({ [QUERY]: [invalid, rows] })
    const c = client()
    await expect(query(c)).resolves.toEqual(rows.body)
    expect(sent.map((s) => [s.path, s.userToken])).toEqual([
      [QUERY, OLD],
      [QUERY, undefined],
    ])
    expect(c.getUserToken()).toBeNull()
  })
})

describe('other answers are left as they were', () => {
  it('a signed-out session (SESSION_NOT_VALID) comes back as the error, token kept', async () => {
    serve({ [QUERY]: [{ status: 401, body: { error: 'This session was signed out. Please sign in again.', code: 'SESSION_NOT_VALID' } }] })
    const c = client()
    await expect(query(c)).rejects.toMatchObject({ status: 401, code: 'SESSION_NOT_VALID' })
    expect(sent).toHaveLength(1)
    expect(c.getUserToken()).toBe(OLD)
  })

  it('a 401 with no token sent is not retried', async () => {
    serve({ [QUERY]: [invalid] })
    const c = client(null)
    await expect(query(c)).rejects.toBeInstanceOf(BackenlyError)
    expect(sent).toHaveLength(1)
  })

  it('a request that names its own end-user token is not retried', async () => {
    serve({ [QUERY]: [expired] })
    const c = client()
    await expect(
      c.request(QUERY, { method: 'POST', body: '{}', headers: { 'X-User-Token': 'someone.else' } }),
    ).rejects.toMatchObject({ status: 401, code: 'USER_TOKEN_EXPIRED' })
    expect(sent).toHaveLength(1)
    expect(c.getUserToken()).toBe(OLD)
  })
})

/**
 * THE SDK'S ADMIN USERS, EMAIL CODES, SESSIONS, RPC AND SIGNED LINKS
 * ==================================================================
 * Each method sends what its route takes and returns what its route answers:
 * the admin users API (lib/services/end-user-admin.ts), sign-in by emailed
 * code (lib/services/end-user-email-codes.ts), the signed-in user's sessions
 * (lib/services/end-user-auth-flows.ts), database functions
 * (server/routes/rpc-handler.ts) and storage links
 * (app/api/v1/[projectId]/storage/*). The same for the supabase-js compatible
 * entry point, which answers { data, error } and never throws.
 *
 * The network here is a stub that answers each route with the body its handler
 * builds. That is the client's contract with the API, and nothing in it is a
 * database; the integration suites drive the routes themselves.
 */
import '@/tests/helpers/real-web-standard'

import { BackenlyClient, BackenlyError, createSupabaseCompatClient } from '@backenly/sdk'

const PROJECT = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const API = 'https://backenly.test'
const KEY = 'proj_live_contract_test_not_a_real_key'
const USER_ID = '0b8c4f1e-2d3a-4b5c-9d6e-7f8091a2b3c4'
const FILE_ID = '1c9d5a2f-3e4b-4c6d-8e7f-90a1b2c3d4e5'
const SESSION_ID = '2d0e6b3a-4f5c-4d7e-9f80-a1b2c3d4e5f6'

/** An unsigned token with these claims: the SDK reads them, the server checks the signature. */
const tokenWith = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`
const TOKEN = tokenWith({ userId: USER_ID, email: 'ana@example.test', session_id: SESSION_ID })

const ADMIN_USER = {
  id: USER_ID,
  email: 'ana@example.test',
  name: 'Ana',
  role: 'staff',
  emailVerified: true,
  blocked: false,
  provider: 'email',
  metadata: { team: 'north' },
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
  lastSignInAt: null,
}

interface Answer {
  status?: number
  body?: unknown
  /** A body sent as it is (an empty one for a void function). */
  text?: string
  headers?: Record<string, string>
}

interface Sent {
  url: URL
  path: string
  method: string
  headers: Record<string, string>
  body: unknown
}

let sent: Sent[] = []
const realFetch = globalThis.fetch

/** Answer `METHOD path` (path under /api/v1/{projectId}, or a full URL) as its route does. */
function serve(answers: Record<string, Answer>): void {
  sent = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const path = url.origin === API ? url.pathname.replace(`/api/v1/${PROJECT}`, '') : url.toString()
    const method = (init?.method ?? 'GET').toUpperCase()
    let body: unknown = init?.body
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body)
      } catch {
        /* sent as text */
      }
    }
    sent.push({ url, path, method, headers: { ...(init?.headers as Record<string, string>) }, body })
    const answer = answers[`${method} ${path}`]
    if (!answer) throw new Error(`no answer for ${method} ${path}`)
    const text = answer.text ?? JSON.stringify(answer.body)
    // A HEAD answer and a 204 carry no body at all.
    return new Response(method === 'HEAD' || answer.status === 204 ? null : text, {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json', ...answer.headers },
    })
  }) as typeof fetch
}

afterEach(() => {
  globalThis.fetch = realFetch
})

const client = (userToken?: string) => {
  const c = new BackenlyClient({ projectId: PROJECT, apiKey: KEY, apiUrl: API })
  if (userToken) c.setUserToken(userToken)
  return c
}

const compat = () => createSupabaseCompatClient(`${API}/api/v1/${PROJECT}`, KEY)

describe('auth.admin manages accounts with the admin users API', () => {
  it('creates, lists, reads, changes and deletes accounts, and ends their sessions', async () => {
    serve({
      'POST /auth/admin/users': { status: 201, body: { data: { user: ADMIN_USER } } },
      'GET /auth/admin/users': { body: { data: { users: [ADMIN_USER], page: 2, perPage: 10, total: 11 } } },
      [`GET /auth/admin/users/${USER_ID}`]: { body: { data: { user: ADMIN_USER } } },
      [`PATCH /auth/admin/users/${USER_ID}`]: { body: { data: { user: { ...ADMIN_USER, blocked: true } } } },
      [`DELETE /auth/admin/users/${USER_ID}`]: { body: { data: { id: USER_ID, deleted: true } } },
      [`GET /auth/admin/users/${USER_ID}/sessions`]: { body: { data: { sessions: [{ id: SESSION_ID }] } } },
      [`DELETE /auth/admin/users/${USER_ID}/sessions`]: { body: { data: { revoked: 2 } } },
    })
    const admin = client().auth.admin

    expect(await admin.createUser({ email: 'ana@example.test', password: 'long-enough-1', role: 'staff' })).toEqual(ADMIN_USER)
    expect(sent[0]).toMatchObject({
      method: 'POST',
      headers: { 'x-api-key': KEY },
      body: { email: 'ana@example.test', password: 'long-enough-1', role: 'staff' },
    })

    expect(await admin.listUsers({ page: 2, perPage: 10, email: 'ana@example.test' })).toEqual({
      users: [ADMIN_USER],
      page: 2,
      perPage: 10,
      total: 11,
    })
    expect(Object.fromEntries(sent[1].url.searchParams)).toEqual({ page: '2', perPage: '10', email: 'ana@example.test' })

    expect(await admin.getUser(USER_ID)).toEqual(ADMIN_USER)
    expect((await admin.updateUser(USER_ID, { blocked: true, metadata: { team: null } })).blocked).toBe(true)
    expect(sent[3].body).toEqual({ blocked: true, metadata: { team: null } })
    expect(await admin.deleteUser(USER_ID)).toEqual({ id: USER_ID, deleted: true })
    expect(await admin.listSessions(USER_ID)).toEqual([{ id: SESSION_ID }])
    expect(await admin.revokeSessions(USER_ID)).toBe(2)
  })

  it('creates an account blocked, in the create itself', async () => {
    serve({ 'POST /auth/admin/users': { status: 201, body: { data: { user: { ...ADMIN_USER, blocked: true } } } } })
    const user = await client().auth.admin.createUser({ email: 'ana@example.test', blocked: true })
    expect(sent).toHaveLength(1)
    expect(sent[0].body).toEqual({ email: 'ana@example.test', blocked: true })
    expect(user.blocked).toBe(true)
  })

  it('never sends an id that would reach another route', async () => {
    serve({})
    const c = client()
    for (const id of ['..', '.', '']) {
      await expect(c.auth.admin.deleteUser(id)).rejects.toMatchObject({ code: 'INVALID_ID' })
      await expect(c.storage.delete(id)).rejects.toMatchObject({ code: 'INVALID_ID' })
      await expect(c.auth.revokeSession(id)).rejects.toMatchObject({ code: 'INVALID_ID' })
    }
    expect(sent).toHaveLength(0)

    // A "/" stays inside its segment.
    serve({ [`DELETE /storage/files/..%2F..%2Fauth%2Fadmin%2Fusers%2F${USER_ID}`]: { status: 404, body: { error: { code: 'NOT_FOUND', message: 'File not found' } } } })
    await expect(c.storage.delete(`../../auth/admin/users/${USER_ID}`)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(sent[0].url.pathname).toBe(`/api/v1/${PROJECT}/storage/files/..%2F..%2Fauth%2Fadmin%2Fusers%2F${USER_ID}`)
  })

  it('throws the API refusal as a BackenlyError with its code and status', async () => {
    serve({
      'GET /auth/admin/users': {
        status: 403,
        body: { error: { code: 'SERVICE_ROLE_REQUIRED', message: 'The admin users API takes a service-role key.' } },
      },
    })
    const refusal = await client().auth.admin.listUsers().catch((e) => e)
    expect(refusal).toBeInstanceOf(BackenlyError)
    expect(refusal).toMatchObject({ code: 'SERVICE_ROLE_REQUIRED', status: 403 })
  })
})

describe('sign-in by emailed code', () => {
  it('asks for a code, then signs in with it and keeps the session', async () => {
    serve({
      'POST /auth/otp': { body: { data: { message: 'If that address can sign in, a code is on its way.' } } },
      'POST /auth/otp/verify': { body: { data: { token: TOKEN, user: { id: USER_ID, email: 'ana@example.test', name: null } } } },
    })
    const c = client()
    expect(await c.auth.requestEmailCode({ email: 'ana@example.test' })).toEqual({
      message: 'If that address can sign in, a code is on its way.',
    })
    expect(sent[0].body).toEqual({ email: 'ana@example.test' })

    // Only to an address that has an account.
    await c.auth.requestEmailCode({ email: 'ana@example.test', createUser: false })
    expect(sent[1].body).toEqual({ email: 'ana@example.test', createUser: false })
    sent.splice(1, 1)

    const signedIn = await c.auth.verifyEmailCode({ email: 'ana@example.test', code: '123456' })
    expect(signedIn.token).toBe(TOKEN)
    expect(sent[1].body).toEqual({ email: 'ana@example.test', code: '123456' })
    expect(c.getUserToken()).toBe(TOKEN)
  })

  it('throws on a wrong code and keeps no session', async () => {
    serve({ 'POST /auth/otp/verify': { status: 400, body: { error: { code: 'INVALID_CODE', message: 'That code is not valid.' } } } })
    const c = client()
    await expect(c.auth.verifyEmailCode({ email: 'ana@example.test', code: '000000' })).rejects.toMatchObject({
      code: 'INVALID_CODE',
      status: 400,
    })
    expect(c.getUserToken()).toBeNull()
  })
})

describe('the signed-in user’s sessions', () => {
  it('lists them, and revoking another device’s keeps this one', async () => {
    const OTHER = '3e1f7c4b-5a6d-4e8f-8091-b2c3d4e5f6a7'
    serve({
      'GET /auth/sessions': { body: { data: { sessions: [{ id: SESSION_ID, current: true }, { id: OTHER, current: false }] } } },
      [`DELETE /auth/sessions/${OTHER}`]: { body: { data: { message: 'Session signed out.', sessionId: OTHER } } },
      [`DELETE /auth/sessions/${SESSION_ID}`]: { body: { data: { message: 'Session signed out.', sessionId: SESSION_ID } } },
    })
    const c = client(TOKEN)
    expect((await c.auth.listSessions()).map((s) => s.id)).toEqual([SESSION_ID, OTHER])
    expect(sent[0].headers['X-User-Token']).toBe(TOKEN)

    await c.auth.revokeSession(OTHER)
    expect(c.getUserToken()).toBe(TOKEN)

    // This session's own id is in its token: revoking it forgets the token.
    await c.auth.revokeSession(SESSION_ID)
    expect(c.getUserToken()).toBeNull()
  })

  it('signs the other devices out and stays signed in; a plain logout forgets the token', async () => {
    serve({ 'POST /auth/logout': { body: { data: { message: 'Signed out.' } } } })
    const c = client(TOKEN)
    await c.auth.logout({ scope: 'others' })
    expect(sent[0].body).toEqual({ token: TOKEN, scope: 'others' })
    expect(c.getUserToken()).toBe(TOKEN)

    await c.auth.logout()
    expect(sent[1].body).toEqual({ token: TOKEN })
    expect(c.getUserToken()).toBeNull()
  })

  it('reports a failure to sign the others out, which a plain logout never throws', async () => {
    serve({ 'POST /auth/logout': { status: 503, body: { error: { code: 'SIGN_OUT_FAILED', message: 'Try again.' } } } })
    const c = client(TOKEN)
    await expect(c.auth.logout({ scope: 'others' })).rejects.toMatchObject({ code: 'SIGN_OUT_FAILED' })
    expect(c.getUserToken()).toBe(TOKEN)
    await expect(c.auth.logout()).resolves.toBeUndefined()
    expect(c.getUserToken()).toBeNull()
  })

  it('reports a failure to sign out everywhere, and still forgets this session', async () => {
    serve({ 'POST /auth/logout': { status: 503, body: { error: { code: 'SIGN_OUT_FAILED', message: 'Try again.' } } } })
    const c = client(TOKEN)
    await expect(c.auth.logout({ scope: 'global' })).rejects.toMatchObject({ code: 'SIGN_OUT_FAILED' })
    expect(sent[0].body).toEqual({ token: TOKEN, scope: 'global' })
    expect(c.getUserToken()).toBeNull()
  })
})

describe('rpc() calls a PostgreSQL function of the project', () => {
  it('POSTs the arguments by name with the key and the user token, and returns the result', async () => {
    serve({ 'POST /rpc/reserve_slot': { body: { slot: 7, status: 'held' } } })
    expect(await client(TOKEN).rpc('reserve_slot', { p_slot_id: 7 })).toEqual({ slot: 7, status: 'held' })
    expect(sent[0]).toMatchObject({
      method: 'POST',
      headers: { 'x-api-key': KEY, 'X-User-Token': TOKEN },
      body: { p_slot_id: 7 },
    })
  })

  it('calls with GET and the arguments in the query string when asked', async () => {
    serve({ 'GET /rpc/open_slots': { body: [{ id: 1 }, { id: 2 }] } })
    expect(await client().rpc('open_slots', { day: '2026-12-07', size: 2 }, { get: true })).toEqual([{ id: 1 }, { id: 2 }])
    expect(Object.fromEntries(sent[0].url.searchParams)).toEqual({ day: '2026-12-07', size: '2' })
  })

  it('returns null for a void function', async () => {
    serve({ 'POST /rpc/touch': { status: 204, text: '' } })
    expect(await client().rpc('touch')).toBeNull()
  })

  it('throws PostgreSQL’s error with its code, details and hint', async () => {
    serve({
      'POST /rpc/reserve_slot': {
        status: 400,
        body: { code: 'P0001', message: 'slot already taken', details: 'slot 7', hint: 'Pick another slot.' },
      },
      'POST /rpc/missing': { status: 404, body: { error: 'Database functions are off for this project.', code: 'RPC_DISABLED' } },
    })
    const raised = await client().rpc('reserve_slot', { p_slot_id: 7 }).catch((e) => e)
    expect(raised).toBeInstanceOf(BackenlyError)
    expect(raised).toMatchObject({ code: 'P0001', status: 400, message: 'slot already taken', hint: 'Pick another slot.' })
    expect(raised.details).toMatchObject({ details: 'slot 7' })

    await expect(client().rpc('missing')).rejects.toMatchObject({
      code: 'RPC_DISABLED',
      status: 404,
      message: 'Database functions are off for this project.',
    })
  })

  it('leaves a table named rpc to from()', () => {
    expect(typeof (client() as any).rpc).toBe('function')
  })
})

describe('storage: exact names, checksums and signed links', () => {
  it('sends exact and the checksum with an upload', async () => {
    serve({ 'POST /storage/upload': { status: 201, body: { data: { id: FILE_ID, path: 'p/1.jpg', url: '/x', size: 3 } } } })
    await client().storage.upload(new Blob(['abc']) as File, 'reservations/r1/receipt.jpg', {
      bucket: 'receipts',
      exact: true,
      checksumSha256: 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=',
    })
    const form = sent[0].body as FormData
    expect(form.get('exact')).toBe('true')
    expect(form.get('path')).toBe('reservations/r1/receipt.jpg')
    expect(sent[0].headers['x-amz-checksum-sha256']).toBe('ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=')
  })

  // Production audit 2026-12-05 (K5, S7): the answer's `path` is the storage
  // key, which /storage/sign never finds, and a renamed upload did not say the
  // name it got. The file's name rides along now, from both kinds of upload.
  it('resolves an upload, and a signed upload, with the name the file got', async () => {
    serve({
      'POST /storage/upload': { status: 201, body: { data: { id: FILE_ID, name: 'r1/receipt_1.jpg', path: 'p/1.jpg', url: '/x', size: 3 } } },
      'POST /storage/confirm-upload': { body: { data: { id: FILE_ID, name: 'r1/scan.pdf', path: 'p', url: 'https://s3.test/a', size: 3, status: 'complete' } } },
      [`PUT https://bucket.s3.test/obj`]: { status: 200, text: '' },
    })
    const c = client()
    const uploaded = await c.storage.upload(new Blob(['abc']) as File, 'r1/receipt.jpg', { bucket: 'receipts' })
    expect(uploaded.name).toBe('r1/receipt_1.jpg')
    const signed = { uploadUrl: 'https://bucket.s3.test/obj', fileId: FILE_ID, expiresAt: '2026-12-02T11:00:00.000Z', method: 'PUT' as const, maxBytes: 3, name: 'r1/scan.pdf' }
    const stored = await c.storage.uploadToSignedUrl(signed, new Blob(['abc'], { type: 'application/pdf' }))
    expect(stored.name).toBe('r1/scan.pdf')
  })

  it('signs one file for a given time, and up to a hundred at once', async () => {
    serve({
      [`GET /storage/files/${FILE_ID}`]: {
        body: { data: { id: FILE_ID, path: 'x', name: 'r1/receipt.jpg', url: 'https://s3.test/a?sig', expiresAt: '2026-12-02T10:01:00.000Z' } },
      },
      'POST /storage/sign': {
        body: {
          data: [
            { fileId: FILE_ID, path: 'r1/receipt.jpg', signedUrl: '/api/storage/files/a/download?t=1', expiresAt: '2026-12-02T10:01:00.000Z' },
            { path: 'r2/missing.jpg', error: 'File not found' },
          ],
        },
      },
    })
    const c = client()
    expect(await c.storage.createSignedUrl(FILE_ID, 60)).toEqual({
      fileId: FILE_ID,
      path: 'r1/receipt.jpg',
      signedUrl: 'https://s3.test/a?sig',
      expiresAt: '2026-12-02T10:01:00.000Z',
    })
    expect(sent[0].url.searchParams.get('expiresIn')).toBe('60')

    const links = await c.storage.createSignedUrls({ bucket: 'receipts', paths: ['r1/receipt.jpg', 'r2/missing.jpg'] }, 60)
    expect(sent[1].body).toEqual({ bucket: 'receipts', paths: ['r1/receipt.jpg', 'r2/missing.jpg'], expiresIn: 60 })
    // A link on the deployment's own origin is made absolute, as upload() makes its url.
    expect(links[0]).toMatchObject({ signedUrl: `${API}/api/storage/files/a/download?t=1` })
    expect(links[1]).toEqual({ path: 'r2/missing.jpg', error: 'File not found' })
  })

  it('uploads to a signed link with its headers, then confirms the upload', async () => {
    const PUT_URL = 'https://bucket.s3.test/obj?X-Amz-Signature=abc'
    serve({
      'POST /storage/signed-upload': {
        body: {
          data: {
            uploadUrl: PUT_URL,
            fileId: FILE_ID,
            expiresAt: '2026-12-02T11:00:00.000Z',
            method: 'PUT',
            maxBytes: 5_000_000_000,
            name: 'r1/receipt.jpg',
            headers: { 'Content-Type': 'image/jpeg', 'x-amz-checksum-sha256': 'c2hh' },
          },
        },
      },
      [`PUT ${PUT_URL}`]: { status: 200, text: '' },
      'POST /storage/confirm-upload': { body: { data: { id: FILE_ID, path: 'p', url: 'https://s3.test/a', size: 3, status: 'complete' } } },
    })
    const c = client()
    const signed = await c.storage.createSignedUploadUrl({
      bucket: 'receipts',
      path: 'r1',
      filename: 'receipt.jpg',
      contentType: 'image/jpeg',
      contentLength: 3,
      exact: true,
      checksumSha256: 'c2hh',
    })
    expect(sent[0].body).toMatchObject({ bucket: 'receipts', path: 'r1', filename: 'receipt.jpg', exact: true, checksumSha256: 'c2hh' })

    const stored = await c.storage.uploadToSignedUrl(signed, new Blob(['abc'], { type: 'image/jpeg' }))
    expect(sent[1]).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'image/jpeg', 'x-amz-checksum-sha256': 'c2hh' } })
    expect(sent[1].headers['x-api-key']).toBeUndefined()
    expect(sent[2].body).toEqual({ fileId: FILE_ID })
    expect(stored).toMatchObject({ id: FILE_ID, size: 3, url: 'https://s3.test/a' })
  })
})

describe('a signed upload on a deployment that stores files on its own disk', () => {
  it('uploads with what the link was signed for: the name, exact, public or not, and the checksum', async () => {
    serve({
      'POST /storage/signed-upload': {
        body: {
          data: {
            uploadUrl: `${API}/api/v1/${PROJECT}/storage/upload`,
            fileId: FILE_ID,
            method: 'POST',
            name: 'r1/receipt.jpg',
            fields: { bucket: 'receipts', path: 'r1/receipt.jpg', exact: 'true', isPublic: 'false', checksumSha256: 'c2hh' },
          },
        },
      },
      'POST /storage/upload': { status: 201, body: { data: { id: FILE_ID, path: 'r1/receipt.jpg', url: '/api/storage/files/x', size: 3 } } },
    })
    const c = client()
    const signed = await c.storage.createSignedUploadUrl({
      bucket: 'receipts',
      path: 'r1',
      filename: 'receipt.jpg',
      contentType: 'image/jpeg',
      contentLength: 3,
      isPublic: false,
      checksumSha256: 'c2hh',
      exact: true,
    })
    await c.storage.uploadToSignedUrl(signed, new Blob(['abc'], { type: 'image/jpeg' }))
    const form = sent[1].body as FormData
    expect(form.get('bucket')).toBe('receipts')
    expect(form.get('path')).toBe('r1/receipt.jpg')
    expect(form.get('exact')).toBe('true')
    expect(form.get('isPublic')).toBe('false')
    expect(sent[1].headers['x-amz-checksum-sha256']).toBe('c2hh')
  })
})

describe('the supabase-js compatible entry point', () => {
  it('rpc() resolves { data, error } and never throws', async () => {
    serve({
      'POST /rpc/reserve_slot': { body: { slot: 7 } },
      'POST /rpc/taken': { status: 400, body: { code: 'P0001', message: 'slot already taken', details: null, hint: null } },
      'GET /rpc/count_open': { body: 3, headers: { 'content-range': '0-0/3' } },
    })
    const sb = compat()
    expect(await sb.rpc('reserve_slot', { p_slot_id: 7 })).toMatchObject({ data: { slot: 7 }, error: null, status: 200 })
    expect(await sb.rpc('taken')).toMatchObject({
      data: null,
      error: { code: 'P0001', message: 'slot already taken', details: null, hint: null },
      status: 400,
    })
    expect(await sb.rpc('count_open', { day: 'mon' }, { get: true, count: 'exact' })).toMatchObject({ data: 3, count: 3 })
    expect(sent[2].headers.Prefer).toBe('count=exact')
  })

  it('signInWithOtp and verifyOtp sign in with an emailed code', async () => {
    serve({
      'POST /auth/otp': { body: { data: { message: 'sent' } } },
      'POST /auth/otp/verify': { body: { data: { token: TOKEN, user: { id: USER_ID, email: 'ana@example.test', name: null } } } },
    })
    const sb = compat()
    expect(await sb.auth.signInWithOtp({ email: 'ana@example.test' })).toEqual({ data: { user: null, session: null }, error: null })
    const verified = await sb.auth.verifyOtp({ email: 'ana@example.test', token: '123456', type: 'email' })
    expect(verified.error).toBeNull()
    expect(verified.data.session?.access_token).toBe(TOKEN)
    expect(sent[1].body).toEqual({ email: 'ana@example.test', code: '123456' })

    // shouldCreateUser: false, as supabase-js sends it.
    await sb.auth.signInWithOtp({ email: 'ana@example.test', options: { shouldCreateUser: false } })
    expect(sent[2].body).toEqual({ email: 'ana@example.test', createUser: false })

    expect((await sb.auth.signInWithOtp({ phone: '+15550100' })).error?.code).toBe('UNSUPPORTED')
    expect((await sb.auth.verifyOtp({ email: 'ana@example.test', token: '1', type: 'recovery' })).error?.code).toBe('UNSUPPORTED')
  })

  it('auth.admin takes supabase-js attribute names and answers its user shape', async () => {
    serve({
      'POST /auth/admin/users': { status: 201, body: { data: { user: ADMIN_USER } } },
      [`PATCH /auth/admin/users/${USER_ID}`]: { body: { data: { user: { ...ADMIN_USER, blocked: true } } } },
      'GET /auth/admin/users': { body: { data: { users: [ADMIN_USER], page: 1, perPage: 1, total: 2 } } },
      [`DELETE /auth/admin/users/${USER_ID}`]: { status: 409, body: { error: { code: 'USER_REFERENCED', message: 'Rows of bookings reference this user.' } } },
    })
    const admin = compat().auth.admin
    const created = await admin.createUser({
      email: 'ana@example.test',
      password: 'long-enough-1',
      email_confirm: true,
      user_metadata: { team: 'north' },
      app_metadata: { role: 'staff' },
    })
    expect(sent[0].body).toEqual({
      email: 'ana@example.test',
      password: 'long-enough-1',
      emailVerified: true,
      metadata: { team: 'north' },
      role: 'staff',
    })
    expect(created.data.user).toMatchObject({
      id: USER_ID,
      user_metadata: { team: 'north' },
      app_metadata: { provider: 'email', role: 'staff' },
      email_confirmed_at: ADMIN_USER.updatedAt,
      created_at: ADMIN_USER.createdAt,
    })

    await admin.updateUserById(USER_ID, { ban_duration: '876000h' })
    expect(sent[1].body).toEqual({ blocked: true })
    // On create too, which the API takes.
    await admin.createUser({ email: 'ben@example.test', ban_duration: '24h' })
    expect(sent[2].body).toEqual({ email: 'ben@example.test', blocked: true })
    sent.splice(2, 1)

    expect((await admin.listUsers({ page: 1, perPage: 1 })).data).toMatchObject({ total: 2, nextPage: 2, lastPage: 2 })

    const refused = await admin.deleteUser(USER_ID)
    expect(refused).toMatchObject({ data: { user: null }, error: { code: 'USER_REFERENCED' } })
  })

  it('storage signs by file id, and upload({ upsert: false }) stores under the exact name', async () => {
    serve({
      [`GET /storage/files/${FILE_ID}`]: { body: { data: { id: FILE_ID, path: 'x', name: 'a.jpg', url: 'https://s3.test/a', expiresAt: 'z' } } },
      'POST /storage/sign': { body: { data: [{ fileId: FILE_ID, path: 'a.jpg', signedUrl: 'https://s3.test/a', expiresAt: 'z' }] } },
      'POST /storage/upload': { status: 201, body: { data: { id: FILE_ID, path: 'a.jpg', url: 'https://s3.test/a', size: 3 } } },
    })
    const bucket = compat().storage.from('receipts')
    expect(await bucket.createSignedUrl(FILE_ID, 60)).toEqual({ data: { signedUrl: 'https://s3.test/a' }, error: null })
    expect(await bucket.createSignedUrls([FILE_ID], 60)).toEqual({
      data: [{ path: FILE_ID, signedUrl: 'https://s3.test/a', error: null }],
      error: null,
    })
    expect(sent[1].body).toEqual({ fileIds: [FILE_ID], expiresIn: 60 })

    await bucket.upload('r1/a.jpg', new Blob(['abc']), { upsert: false })
    expect((sent[2].body as FormData).get('exact')).toBe('true')

    // A path the server does not keep exactly as given is stored as without
    // upsert, as before, rather than refused.
    for (const path of ['r1/my receipt.jpg', 'r1/reçu.jpg']) {
      await bucket.upload(path, new Blob(['abc']), { upsert: false })
      expect((sent[sent.length - 1].body as FormData).get('exact')).toBeNull()
      expect((sent[sent.length - 1].body as FormData).get('path')).toBe(path)
    }
  })

  it('signOut takes supabase-js scope, and answers an error when the others were not signed out', async () => {
    serve({ 'POST /auth/logout': { status: 503, body: { error: { code: 'SIGN_OUT_FAILED', message: 'Try again.' } } } })
    const sb = compat()
    expect((await sb.auth.signOut({ scope: 'global' })).error).toMatchObject({ code: 'SIGN_OUT_FAILED' })
    expect((sent[0].body as any).scope).toBe('global')
    expect((await sb.auth.signOut()).error).toBeNull()
    expect((sent[1].body as any).scope).toBeUndefined()
  })
})

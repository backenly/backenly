/**
 * A sign-up that needs the address verified first creates no session, and the
 * SDK says so instead of reporting one.
 *
 * Production audit, 2026-12-05 (A2): while a project requires a verified
 * email, /auth/signup answers `{ user, token: null, emailVerificationRequired:
 * true }`. The SDK keeps whatever session it held and returns the answer as it
 * is. The supabase-compat client returns `session: null`, as supabase-js does
 * while email confirmation is on; it used to fall back to the token the client
 * already held, so it reported the previous user's session for the new one.
 *
 * Runs the SDK itself against a stand-in fetch.
 */

import '@/tests/helpers/real-web-standard'

import { BackenlyClient } from '@backenly/sdk'
import { BackenlySupabaseCompat } from '@backenly/sdk/supabase'

const PROJECT = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const API = 'https://backenly.test'
const KEY = 'proj_live_' + 'sign_up_test_' + 'x'.repeat(12)
const EARLIER_SESSION = 'earlier.session.token'
const ANSWER = {
  data: {
    user: { id: 'u-new', email: 'new@example.test' },
    token: null,
    emailVerificationRequired: true,
    message: 'Account created. Check your inbox for a link to verify your email, then sign in.',
  },
}

const realFetch = globalThis.fetch

beforeEach(() => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(ANSWER), { status: 201, headers: { 'content-type': 'application/json' } })) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = realFetch
})

function client(): BackenlyClient {
  const c = new BackenlyClient({ projectId: PROJECT, apiKey: KEY, apiUrl: API })
  c.setUserToken(EARLIER_SESSION)
  return c
}

describe('a sign-up that needs the address verified first', () => {
  it('returns the answer as it is and keeps the session the client held', async () => {
    const c = client()

    const res = await c.auth.signUp({ email: 'new@example.test', password: 'Correct-Horse-9' })

    expect(res).toEqual(ANSWER.data)
    expect(c.getUserToken()).toBe(EARLIER_SESSION)
  })

  it('is no session in the supabase-compat client, whatever token the client held', async () => {
    const supabase = new BackenlySupabaseCompat(client())

    const { data, error } = await supabase.auth.signUp({ email: 'new@example.test', password: 'Correct-Horse-9' })

    expect(error).toBeNull()
    expect(data.user).toMatchObject({ id: 'u-new', email: 'new@example.test' })
    expect(data.session).toBeNull()
  })
})

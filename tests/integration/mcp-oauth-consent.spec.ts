/**
 * MCP OAuth consent — the step a person takes in the browser, against a real
 * database and with the runtime's real Request and Response.
 *
 * On production (2026-11-09) Approve did nothing in Chromium. The consent form
 * posted to /api/mcp/oauth/authorize, which answered 303 to the MCP client's
 * redirect_uri, and the console's CSP (`form-action 'self'`, which Chromium
 * also applies to a form submission's redirects) blocked it. The server side
 * was fine: the same form sent outside a browser got its code.
 *
 * The consent page now asks for JSON and navigates itself
 * (app/mcp/authorize/ConsentForm.tsx). This pins the server half of that, and
 * that a plain form post still gets the 303.
 *
 * It also pins the access the person chose (Hack Hour rehearsal, 2026-12-10):
 * write only when they picked Read and write and the client asked to write;
 * read-only otherwise, and recorded so on the connection as on its token.
 */

import '../helpers/real-web-standard'
import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { POST as authorizeRoute } from '@/app/api/mcp/oauth/authorize/route'
import { CONFIRM_TYP, signAuthzToken } from '@/lib/mcp/oauth-authz'
import { generateToken } from '@/lib/auth/jwt'
import { hashToken, SCOPE_READ, SCOPE_WRITE } from '@/lib/mcp/oauth'
import { prisma } from '@/lib/db/prisma'

const REDIRECT = 'http://127.0.0.1:53682/callback'
const ORIGIN = 'https://backenly.test'

let userId: string
let projectId: string
let clientId: string
let session: string

function confirmFor(uid: string, state = 'st-123', scope: string = SCOPE_READ): string {
  const verifier = crypto.randomBytes(32).toString('base64url')
  return signAuthzToken(
    {
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      scope,
      state,
      uid,
    },
    CONFIRM_TYP,
  )
}

function consentPost(fields: Record<string, string>, opts: { json: boolean; cookie?: string }): NextRequest {
  const body = new FormData()
  for (const [k, v] of Object.entries(fields)) body.set(k, v)
  const headers: Record<string, string> = { cookie: `auth-token=${opts.cookie ?? session}` }
  if (opts.json) headers.accept = 'application/json'
  return new NextRequest(`${ORIGIN}/api/mcp/oauth/authorize`, { method: 'POST', body, headers })
}

beforeAll(async () => {
  const user = await prisma.user.create({
    data: { email: `oauth-consent-${Date.now()}@probe.local`, name: 'consent probe', updatedAt: new Date() },
  })
  userId = user.id
  projectId = (await prisma.project.create({ data: { name: 'consent probe', userId, updatedAt: new Date() } })).id
  clientId = `client_${crypto.randomBytes(8).toString('hex')}`
  await prisma.mcpOAuthClient.create({
    data: { clientId, clientName: 'Consent probe', redirectUris: [REDIRECT] },
  })
  session = generateToken({ userId, email: user.email })
})

afterAll(async () => {
  await prisma.mcpOAuthCode.deleteMany({ where: { clientId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { userId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { userId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
  await prisma.mcpOAuthClient.deleteMany({ where: { clientId } }).catch(() => {})
})

describe('the consent page, asking for JSON', () => {
  it('gets the callback to navigate to, with a working code and the state, instead of a redirect the CSP blocks', async () => {
    const res = await authorizeRoute(
      consentPost({ confirm: confirmFor(userId), project_id: projectId, access: 'read', decision: 'approve' }, { json: true }),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('location')).toBeNull()
    const { redirectTo } = (await res.json()) as { redirectTo: string }
    const to = new URL(redirectTo)
    expect(`${to.origin}${to.pathname}`).toBe(REDIRECT)
    expect(to.searchParams.get('state')).toBe('st-123')
    const code = to.searchParams.get('code')!
    const row = await prisma.mcpOAuthCode.findUnique({ where: { codeHash: hashToken(code) } })
    expect(row?.clientId).toBe(clientId)
    expect(row?.scope).toBe(SCOPE_READ)
  })

  it('a decline is a navigation back to the client with access_denied', async () => {
    const res = await authorizeRoute(
      consentPost({ confirm: confirmFor(userId, 'st-deny'), project_id: projectId, decision: 'deny' }, { json: true }),
    )
    expect(res.status).toBe(200)
    const to = new URL(((await res.json()) as { redirectTo: string }).redirectTo)
    expect(to.searchParams.get('error')).toBe('access_denied')
    expect(to.searchParams.get('state')).toBe('st-deny')
  })

  it('an error that must not go to the client stays on the page, as JSON it can show', async () => {
    const stranger = generateToken({ userId: crypto.randomUUID(), email: 'stranger@probe.local' })
    const res = await authorizeRoute(
      consentPost({ confirm: confirmFor(userId), project_id: projectId, decision: 'approve' }, { json: true, cookie: stranger }),
    )
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
    expect(await res.json()).toEqual({ error: 'Session mismatch', detail: 'Sign in again and retry the connection.' })
  })
})

describe('a plain form post (no JavaScript)', () => {
  it('still gets the 303 to the callback', async () => {
    const res = await authorizeRoute(
      consentPost({ confirm: confirmFor(userId, 'st-form'), project_id: projectId, access: 'read', decision: 'approve' }, { json: false }),
    )
    expect(res.status).toBe(303)
    const to = new URL(res.headers.get('location')!)
    expect(`${to.origin}${to.pathname}`).toBe(REDIRECT)
    expect(to.searchParams.get('state')).toBe('st-form')
  })
})

const READ_WRITE = `${SCOPE_READ} ${SCOPE_WRITE}`

/** Approve with these fields; the code's scope and the connection it names. */
async function approveWith(fields: Record<string, string>, scope: string, state: string) {
  const res = await authorizeRoute(
    consentPost({ confirm: confirmFor(userId, state, scope), project_id: projectId, decision: 'approve', ...fields }, { json: true }),
  )
  expect(res.status).toBe(200)
  const code = new URL(((await res.json()) as { redirectTo: string }).redirectTo).searchParams.get('code')!
  const row = await prisma.mcpOAuthCode.findUnique({ where: { codeHash: hashToken(code) } })
  const connection = await prisma.apiKey.findUnique({ where: { id: row!.apiKeyId } })
  return { scope: row!.scope, readOnly: connection!.mcpReadOnly, permissions: connection!.permissions }
}

describe('the access the person chose', () => {
  it('Read and write, for a client that asked to write, grants mcp:write and a read-write connection', async () => {
    const got = await approveWith({ access: 'write' }, READ_WRITE, 'st-rw')
    expect(got.scope).toBe(READ_WRITE)
    expect(got.readOnly).toBe(false)
  })

  it('Read only grants mcp:read and a read-only connection, though the client asked to write', async () => {
    const got = await approveWith({ access: 'read' }, READ_WRITE, 'st-ro')
    expect(got.scope).toBe(SCOPE_READ)
    expect(got.readOnly).toBe(true)
    expect(got.permissions).toEqual(['read'])
  })

  it('a form that sends no choice gets read-only', async () => {
    const got = await approveWith({}, READ_WRITE, 'st-none')
    expect(got.scope).toBe(SCOPE_READ)
    expect(got.readOnly).toBe(true)
  })

  it('Read and write cannot widen a client that asked only to read, and its connection says read-only', async () => {
    const got = await approveWith({ access: 'write' }, SCOPE_READ, 'st-widen')
    expect(got.scope).toBe(SCOPE_READ)
    expect(got.readOnly).toBe(true)
    expect(got.permissions).toEqual(['read'])
  })
})

describe("the console's CSP", () => {
  it("keeps form-action 'self': the fix navigates, it does not widen where forms may go", async () => {
    const config = require('../../next.config.js')
    const rules = await config.headers()
    const csp = rules
      .flatMap((r: { headers: Array<{ key: string; value: string }> }) => r.headers)
      .find((h: { key: string }) => h.key === 'Content-Security-Policy')
    expect(csp.value).toContain("form-action 'self'")
  })
})

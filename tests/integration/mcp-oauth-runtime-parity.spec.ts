/**
 * MCP auth.add_oauth_provider -> GET /api/v1/{projectId}/auth/{provider} (#1117).
 *
 * When MCP `auth { action: "add_oauth_provider" }` persists a provider config:
 *  - `read_backend_state` / `getProjectAuthStatus` lists the provider.
 *  - `WorkspaceOAuthConfig` stores the same fields (including `redirectUri`,
 *    `enabled: true`, `clientId`, encrypted `clientSecret`) as the dashboard UI.
 *  - `GET /api/v1/{projectId}/auth/{provider}?redirect_to=<connected-origin>`
 *    redirects (`302`) to the provider's OAuth consent URL instead of 404,
 *    even when the runtime process does not hold `OAUTH_ENCRYPTION_KEY` (the
 *    initiate flow does not decrypt `clientSecret`).
 *  - `GET /api/v1/{projectId}/auth/{provider}/callback` distinguishes a server
 *    decryption/key configuration failure (`503`) from an unconfigured provider (`404`).
 */

import '../helpers/next-request-polyfill'
import http from 'http'
import crypto from 'crypto'
import type { AddressInfo } from 'net'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { POST as mcpToolPost } from '@/app/api/mcp/tool/route'
import { getProjectAuthStatus } from '@/lib/services/auth-status'
import app from '@/server/app'
import { signState } from '@/server/routes/oauth'

const ORIGIN = 'https://app.example.test'
const PROJECT_SECRET = crypto.randomBytes(32).toString('hex')

let ownerId = ''
let projectId = ''
let rawMcpKey = ''
let server: http.Server
let baseUrl = ''
let savedOauthKey: string | undefined

beforeAll(async () => {
  savedOauthKey = process.env.OAUTH_ENCRYPTION_KEY
  process.env.OAUTH_ENCRYPTION_KEY = savedOauthKey || crypto.randomBytes(32).toString('hex')

  ownerId = (
    await prisma.user.create({
      data: {
        email: `mcp-oauth-parity-${crypto.randomBytes(6).toString('hex')}@example.test`,
        name: 'MCP OAuth Test',
      },
      select: { id: true },
    })
  ).id

  projectId = (
    await prisma.project.create({
      data: {
        name: `mcp-oauth-parity-${crypto.randomBytes(4).toString('hex')}`,
        userId: ownerId,
        jwtSecret: PROJECT_SECRET,
      },
      select: { id: true },
    })
  ).id

  await prisma.connectedApp.create({
    data: {
      projectId,
      origin: ORIGIN,
      isActive: true,
      connectedBy: ownerId,
      backendVersion: 1,
    },
  })

  rawMcpKey = `bkn_mcp_${crypto.randomBytes(16).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      projectId,
      userId: ownerId,
      name: 'mcp-oauth-parity-key',
      keyHash: hashApiKey(rawMcpKey),
      keyPrefix: rawMcpKey.slice(0, 16),
      permissions: ['read', 'write', 'admin'],
      keyType: 'mcp',
      scope: 'mcp',
    },
  })

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)

afterAll(async () => {
  if (savedOauthKey === undefined) delete process.env.OAUTH_ENCRYPTION_KEY
  else process.env.OAUTH_ENCRYPTION_KEY = savedOauthKey

  if (server?.listening) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.connectedApp.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.workspaceOAuthConfig.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.projectIntegrationKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.backendChange.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('MCP add_oauth_provider enables runtime OAuth initiate', () => {
  const clientId = 'google-client-1117.apps.googleusercontent.com'
  const clientSecret = 'google-secret-1117'

  it('persists provider config via MCP tool and enables 302 redirect on GET /auth/google', async () => {
    const req = new NextRequest('http://localhost:3000/api/mcp/tool', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': rawMcpKey,
      },
      body: JSON.stringify({
        tool: 'auth',
        args: {
          action: 'add_oauth_provider',
          provider: 'google',
          clientId,
          clientSecret,
        },
      }),
    })

    const mcpRes = await mcpToolPost(req)
    expect(mcpRes.status).toBe(200)
    const mcpBody = await mcpRes.json()
    expect(mcpBody.ok).toBe(true)

    const authStatus = await getProjectAuthStatus(projectId)
    expect(authStatus.oauthProviders).toContain('google')

    const stored = await prisma.workspaceOAuthConfig.findUnique({
      where: { projectId_provider: { projectId, provider: 'google' } },
    })
    expect(stored).not.toBeNull()
    expect(stored?.enabled).toBe(true)
    expect(stored?.clientId).toBe(clientId)
    expect(stored?.redirectUri).toContain(`/api/v1/${projectId}/auth/google/callback`)

    const redirectTo = `${ORIGIN}/login`
    const res = await fetch(
      `${baseUrl}/api/v1/${projectId}/auth/google?redirect_to=${encodeURIComponent(redirectTo)}`,
      { redirect: 'manual' },
    )
    expect(res.status).toBe(302)
    const location = res.headers.get('location')
    expect(location).toBeTruthy()
    const target = new URL(location!)
    expect(target.origin + target.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(target.searchParams.get('client_id')).toBe(clientId)
  }, 60_000)

  it('still redirects 302 on initiate when OAUTH_ENCRYPTION_KEY is absent on runtime, and surfaces 503 on callback instead of lying 404', async () => {
    const keyDuringTest = process.env.OAUTH_ENCRYPTION_KEY
    delete process.env.OAUTH_ENCRYPTION_KEY
    try {
      const initRes = await fetch(
        `${baseUrl}/api/v1/${projectId}/auth/google?redirect_to=${encodeURIComponent(`${ORIGIN}/login`)}`,
        { redirect: 'manual' },
      )
      expect(initRes.status).toBe(302)
      const location = new URL(initRes.headers.get('location')!)
      expect(location.hostname).toBe('accounts.google.com')

      const state = signState(
        { projectId, nonce: 'test-nonce', redirect_to: `${ORIGIN}/login`, iat: Date.now() },
        PROJECT_SECRET,
      )
      const cbRes = await fetch(
        `${baseUrl}/api/v1/${projectId}/auth/google/callback?code=fake-code&state=${encodeURIComponent(state)}`,
        { redirect: 'manual' },
      )
      expect(cbRes.status).toBe(503)
      const cbBody = await cbRes.json()
      expect(cbBody.code).toBe('INTERNAL_ERROR')
    } finally {
      process.env.OAUTH_ENCRYPTION_KEY = keyDuringTest
    }
  }, 60_000)
})

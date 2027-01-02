/**
 * Express end-user OAuth callback role preservation (#1156):
 *
 * handleOAuthCallback in server/routes/oauth.ts must select `role` from
 * `workspace_{projectId}.users` (when schema.hasRole is true) and forward the
 * stored role to startSessionFor(), rather than hardcoding `role: 'user'`.
 */

import express from 'express'
import http from 'http'

const mockStartSessionFor = jest.fn(async () => ({ token: 'signed-jwt-token', sessionId: 'sess-1' }))
const mockExecuteWithUserContext = jest.fn()
const mockIntrospectAuthUsersTable = jest.fn()
const mockEnsureAuthUsersTable = jest.fn()
const mockGetConfig = jest.fn()
const mockProjectFindUnique = jest.fn()

jest.mock('@/lib/db', () => ({
  prisma: {
    project: { findUnique: (...args: any[]) => mockProjectFindUnique(...args) },
    workspaceOAuthConfig: { update: jest.fn(async () => ({})) },
    connectedApp: { findMany: jest.fn(async () => []) },
  },
}))

jest.mock('@/lib/services/workspaceOAuth', () => ({
  WorkspaceOAuthService: {
    getConfig: (...args: any[]) => mockGetConfig(...args),
  },
}))

jest.mock('@/lib/services/jwtSecretManager', () => ({
  resolveJwtSecret: (s: string) => s,
}))

jest.mock('@/lib/auth/end-user-session', () => ({
  startSessionFor: (...args: any[]) => mockStartSessionFor(...args),
}))

jest.mock('@/lib/auth/end-user-sessions', () => ({
  revokeUserSessions: jest.fn(async () => {}),
}))

jest.mock('@/lib/services/workspace-rls', () => ({
  executeWithUserContext: (...args: any[]) => mockExecuteWithUserContext(...args),
}))

jest.mock('@/lib/services/end-user-auth-table', () => ({
  ensureAuthUsersTable: (...args: any[]) => mockEnsureAuthUsersTable(...args),
  introspectAuthUsersTable: (...args: any[]) => mockIntrospectAuthUsersTable(...args),
  buildUserInsert: jest.fn(),
  stampLastLogin: jest.fn(async () => {}),
  userIdCast: () => '',
}))

jest.mock('@/lib/data-plane/regional', () => ({
  workspaceRawClient: jest.fn(async () => ({ $executeRawUnsafe: jest.fn(async () => 0) })),
  projectApiOrigin: jest.fn(async () => 'https://api.backenly.test'),
}))

jest.mock('@/lib/services/end-user-signup-policy', () => ({
  signUpsAllowed: jest.fn(async () => true),
  SIGNUP_CLOSED_CODE: 'SIGNUP_CLOSED',
  SIGNUP_CLOSED_MESSAGE: 'Signups closed',
}))

jest.mock('@/lib/services/end-user-auth-flows', () => ({
  requiresVerifiedEmail: jest.fn(async () => false),
  changeUsersTable: jest.fn(async (_pid: string, _schema: string, _label: string, fn: () => Promise<void>) => fn()),
}))

jest.mock('@/lib/quota/kernel', () => ({
  canAcceptNewEndUser: jest.fn(async () => ({ allowed: true })),
  trackEndUserActive: jest.fn(async () => {}),
}))

jest.mock('@/lib/projects/activity', () => ({
  touchProjectActivity: jest.fn(async () => {}),
}))

jest.mock('@/lib/services/end-user-auth-events', () => ({
  emitEndUserCreated: jest.fn(async () => {}),
}))

import oauthRouter, { signState } from '@/server/routes/oauth'

const PROJECT_ID = '7e65d1a8-38d1-4130-9cef-48bdf5a5d370'
const SECRET = 'a'.repeat(48)

async function dispatchCallback(state: string): Promise<{ status: number; body: any }> {
  const app = express()
  app.use('/api/v1', oauthRouter)

  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as any).port

  try {
    const res = await fetch(
      `http://127.0.0.1:${port}/api/v1/${PROJECT_ID}/auth/google/callback?code=auth-code&state=${encodeURIComponent(state)}`,
    )
    const body = await res.json().catch(() => null)
    return { status: res.status, body }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('Express OAuth callback preserves stored end-user role (#1156)', () => {
  const originalFetch = global.fetch

  beforeEach(() => {
    jest.clearAllMocks()
    mockProjectFindUnique.mockResolvedValue({ id: PROJECT_ID, jwtSecret: SECRET })
    mockGetConfig.mockResolvedValue({
      enabled: true,
      clientId: 'client-id',
      clientSecret: 'client-secret',
      scopes: ['openid', 'email', 'profile'],
    })
    const schemaInfo = {
      schemaName: `workspace_${PROJECT_ID}`,
      columns: new Set(['id', 'email', 'name', 'role', 'oauth_provider', 'oauth_id', 'avatar_url', 'email_verified']),
      columnMeta: [
        { column_name: 'email_verified', data_type: 'boolean', is_generated: 'NEVER', is_nullable: 'YES' },
      ],
      hasRole: true,
      hasIsBlocked: false,
      passwordColumn: 'password_hash',
      updatedAtColumn: null,
    }
    mockEnsureAuthUsersTable.mockResolvedValue(schemaInfo)
    mockIntrospectAuthUsersTable.mockResolvedValue(schemaInfo)

    // Mock Google token exchange + userinfo fetch, while letting localhost requests pass through
    global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('http://127.0.0.1:')) {
        return originalFetch(input, init)
      }
      if (url.includes('oauth2.googleapis.com/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'tok-123' }),
        } as any
      }
      if (url.includes('googleapis.com/oauth2/v3/userinfo')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ sub: 'google-sub-1', email: 'admin@example.com', email_verified: true, name: 'Admin' }),
        } as any
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }) as typeof fetch
  })

  afterEach(() => {
    global.fetch = originalFetch
  })

  it('passes stored role from users table to startSessionFor instead of hardcoding user', async () => {
    mockExecuteWithUserContext
      .mockResolvedValueOnce([
        {
          id: 'user-admin-1',
          email: 'admin@example.com',
          name: 'Admin',
          role: 'admin',
          same_identity: true,
          proven: true,
          email_verified: true,
        },
      ])
      .mockResolvedValueOnce([])

    const state = signState({ projectId: PROJECT_ID, nonce: 'n1', iat: Date.now() }, SECRET)
    const result = await dispatchCallback(state)

    expect(result.status).toBe(200)
    expect(mockExecuteWithUserContext.mock.calls[0][3]).toContain(', role')
    expect(mockStartSessionFor).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        user: { id: 'user-admin-1', email: 'admin@example.com', role: 'admin' },
      }),
    )
  })
})

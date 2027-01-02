import '../helpers/next-request-polyfill'

const mockCookieStore = {
  get: jest.fn(),
  set: jest.fn(),
  delete: jest.fn(),
}

const mockAuthenticateRequest = jest.fn()
const mockCanWriteProject = jest.fn()
const mockDelegatedUpdateMany = jest.fn()
const mockDelegatedCreate = jest.fn()

jest.mock('next/headers', () => ({
  cookies: jest.fn(async () => mockCookieStore),
}))

jest.mock('@/lib/auth/middleware', () => ({
  authenticateRequest: (...args: any[]) => mockAuthenticateRequest(...args),
}))

jest.mock('@/lib/edition/guard', () => ({
  canWriteProject: (...args: any[]) => mockCanWriteProject(...args),
}))

jest.mock('@/lib/db', () => ({
  prisma: {
    delegatedConnection: {
      updateMany: (...args: any[]) => mockDelegatedUpdateMany(...args),
      create: (...args: any[]) => mockDelegatedCreate(...args),
    },
  },
}))

jest.mock('@/lib/security/client-ip', () => ({
  clientIpFromHeaders: jest.fn(() => '127.0.0.1'),
}))

import { NextRequest } from 'next/server'
import { GET as initiateReplitOAuth } from '@/app/api/auth/replit/route'
import { GET as handleReplitCallback } from '@/app/api/auth/replit/callback/route'

describe('Replit OAuth initiation and callback authorization (#1153)', () => {
  const savedEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...savedEnv,
      REPLIT_CLIENT_ID: 'replit-client-id',
      REPLIT_CLIENT_SECRET: 'replit-client-secret',
      NEXT_PUBLIC_APP_URL: 'https://app.backenly.test',
    }
    mockDelegatedUpdateMany.mockResolvedValue({ count: 0 })
    mockDelegatedCreate.mockResolvedValue({ id: 'conn-1' })
  })

  afterAll(() => {
    process.env = savedEnv
  })

  describe('GET /api/auth/replit', () => {
    it('returns 401 when unauthenticated', async () => {
      mockAuthenticateRequest.mockResolvedValue({ authenticated: false, error: 'Unauthorized' })

      const req = new NextRequest('https://app.backenly.test/api/auth/replit?projectId=proj-victim')
      const res = await initiateReplitOAuth(req)

      expect(res.status).toBe(401)
      expect(mockCanWriteProject).not.toHaveBeenCalled()
      expect(mockCookieStore.set).not.toHaveBeenCalled()
    })

    it('returns 403 when authenticated user lacks write access to projectId', async () => {
      mockAuthenticateRequest.mockResolvedValue({ authenticated: true, userId: 'attacker-1' })
      mockCanWriteProject.mockResolvedValue(false)

      const req = new NextRequest('https://app.backenly.test/api/auth/replit?projectId=proj-victim')
      const res = await initiateReplitOAuth(req)

      expect(res.status).toBe(403)
      expect(mockCanWriteProject).toHaveBeenCalledWith('attacker-1', 'proj-victim')
      expect(mockCookieStore.set).not.toHaveBeenCalled()
    })

    it('binds userId in OAuth state cookie and redirects for authorized writer', async () => {
      mockAuthenticateRequest.mockResolvedValue({ authenticated: true, userId: 'owner-1' })
      mockCanWriteProject.mockResolvedValue(true)

      const req = new NextRequest('https://app.backenly.test/api/auth/replit?projectId=proj-owned')
      const res = await initiateReplitOAuth(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toContain('https://replit.com/oauth/authorize')
      expect(mockCookieStore.set).toHaveBeenCalledTimes(1)
      const [cookieName, cookieVal] = mockCookieStore.set.mock.calls[0]
      expect(cookieName).toBe('replit_oauth_state')
      const decoded = JSON.parse(cookieVal)
      expect(decoded.state).toEqual(expect.any(String))
      expect(decoded.data).toMatchObject({
        projectId: 'proj-owned',
        userId: 'owner-1',
      })
    })
  })

  describe('GET /api/auth/replit/callback', () => {
    function makeCookie(state: string, data: Record<string, unknown>) {
      return JSON.stringify({
        state,
        data: { timestamp: Date.now(), ...data },
      })
    }

    it('rejects unauthenticated callback before redeeming code or writing DelegatedConnection', async () => {
      const state = 'nonce-1'
      mockCookieStore.get.mockReturnValue({ value: makeCookie(state, { projectId: 'proj-victim', userId: 'owner-1' }) })
      mockAuthenticateRequest.mockResolvedValue({ authenticated: false, error: 'Unauthorized' })
      const fetchSpy = jest.spyOn(global, 'fetch')

      const req = new NextRequest(`https://app.backenly.test/api/auth/replit/callback?code=auth-code&state=${state}`)
      const res = await handleReplitCallback(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.backenly.test/app?error=unauthorized')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(mockDelegatedCreate).not.toHaveBeenCalled()
      fetchSpy.mockRestore()
    })

    it('rejects callback when authenticated user differs from stateData.userId', async () => {
      const state = 'nonce-1'
      mockCookieStore.get.mockReturnValue({ value: makeCookie(state, { projectId: 'proj-victim', userId: 'owner-1' }) })
      mockAuthenticateRequest.mockResolvedValue({ authenticated: true, userId: 'attacker-1' })
      const fetchSpy = jest.spyOn(global, 'fetch')

      const req = new NextRequest(`https://app.backenly.test/api/auth/replit/callback?code=auth-code&state=${state}`)
      const res = await handleReplitCallback(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.backenly.test/app?error=security_check_failed')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(mockDelegatedCreate).not.toHaveBeenCalled()
      fetchSpy.mockRestore()
    })

    it('rejects callback when authenticated user lacks write access to projectId', async () => {
      const state = 'nonce-1'
      mockCookieStore.get.mockReturnValue({ value: makeCookie(state, { projectId: 'proj-victim', userId: 'attacker-1' }) })
      mockAuthenticateRequest.mockResolvedValue({ authenticated: true, userId: 'attacker-1' })
      mockCanWriteProject.mockResolvedValue(false)
      const fetchSpy = jest.spyOn(global, 'fetch')

      const req = new NextRequest(`https://app.backenly.test/api/auth/replit/callback?code=auth-code&state=${state}`)
      const res = await handleReplitCallback(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.backenly.test/app?error=forbidden')
      expect(mockCanWriteProject).toHaveBeenCalledWith('attacker-1', 'proj-victim')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(mockDelegatedCreate).not.toHaveBeenCalled()
      fetchSpy.mockRestore()
    })

    it('falls back to http://localhost:3000 when NEXT_PUBLIC_APP_URL is unset', async () => {
      delete process.env.NEXT_PUBLIC_APP_URL
      mockCookieStore.get.mockReturnValue(undefined)
      mockAuthenticateRequest.mockResolvedValue({ authenticated: true, userId: 'owner-1' })

      const req = new NextRequest('http://localhost:3000/api/auth/replit/callback?error=access_denied')
      const res = await handleReplitCallback(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('http://localhost:3000/app?error=connection_cancelled')
    })

    it('stores DelegatedConnection and redirects when user matches state and owns project', async () => {
      const state = 'nonce-ok'
      mockCookieStore.get.mockReturnValue({ value: makeCookie(state, { projectId: 'proj-owned', userId: 'owner-1' }) })
      mockAuthenticateRequest.mockResolvedValue({ authenticated: true, userId: 'owner-1' })
      mockCanWriteProject.mockResolvedValue(true)

      const mockJsonRes = (data: unknown, status = 200) =>
        ({
          ok: status >= 200 && status < 300,
          status,
          text: async () => JSON.stringify(data),
          json: async () => data,
        }) as unknown as Response

      const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
        const target = String(url)
        if (target === 'https://replit.com/oauth/token') {
          return mockJsonRes({ access_token: 'tok-1', refresh_token: 'ref-1', expires_in: 3600 })
        }
        if (target === 'https://replit.com/api/v1/user') {
          return mockJsonRes({ id: 99, username: 'alice', email: 'alice@example.com' })
        }
        if (target === 'https://replit.com/api/v1/user/repls') {
          return mockJsonRes([])
        }
        return mockJsonRes({}, 404)
      })

      const req = new NextRequest(`https://app.backenly.test/api/auth/replit/callback?code=auth-code&state=${state}`)
      const res = await handleReplitCallback(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.backenly.test/app/projects/proj-owned?connected=true')
      expect(mockDelegatedUpdateMany).toHaveBeenCalledTimes(1)
      expect(mockDelegatedCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            projectId: 'proj-owned',
            provider: 'replit',
          }),
        })
      )
      fetchSpy.mockRestore()
    })
  })
})

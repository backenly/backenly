import type { BackenlyClient } from './client.js'
import type { AuthResponse, SignUpResponse, User } from './types.js'
import { normalizeError, pathSegment } from './errors.js'
import { AdminAuthModule, type EndUserSession } from './auth-admin.js'

export class AuthModule {
  constructor(private client: BackenlyClient) {}

  /**
   * The admin users API (create, list, change, block, delete accounts). It
   * takes a service-role key, from your server; see AdminAuthModule.
   */
  get admin(): AdminAuthModule {
    return new AdminAuthModule(this.client)
  }

  private get baseUrl() {
    return `/api/v1/${this.client.getProjectId()}/auth`
  }

  /**
   * The key this client was configured with, for sign-up and sign-in.
   *
   * Those two send no end-user token and never fetch an anon key, but they do
   * send a key that is already set: a preview branch's key is what tells the
   * server to create and check the user on that branch. Without it, an app
   * pointed at a preview signed its test users up in production.
   */
  private keyHeaders(): Record<string, string> {
    const key = this.client.getApiKey()
    return key ? { 'x-api-key': key } : {}
  }

  /**
   * Register a new end-user, signed in at once.
   *
   * While the project requires a verified email, the account is created but
   * not signed in: `token` is null and `emailVerificationRequired` is true.
   * Tell the person to check their inbox; they sign in after verifying.
   *
   * @example
   * const { user, token, emailVerificationRequired } = await backend.auth.signUp({ email, password })
   * if (emailVerificationRequired) showCheckYourInbox()
   */
  async signUp(opts: { email: string; password: string; name?: string }): Promise<SignUpResponse>
  async signUp(email: string, password: string): Promise<SignUpResponse>
  async signUp(
    emailOrOpts: string | { email: string; password: string; name?: string },
    password?: string
  ): Promise<SignUpResponse> {
    try {
      const body =
        typeof emailOrOpts === 'string'
          ? { email: emailOrOpts, password }
          : emailOrOpts

      const response = await this.client.request(`${this.baseUrl}/signup`, {
        method: 'POST',
        body: JSON.stringify(body),
        skipAuth: true,
        headers: this.keyHeaders(),
      })

      if (response?.data?.token) {
        this.client.setUserToken(response.data.token)
      } else if (response?.token) {
        this.client.setUserToken(response.token)
      }

      return response?.data ?? response
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Sign in an existing end-user.
   *
   * @example
   * const { user, token } = await backend.auth.signIn({ email, password })
   */
  async signIn(opts: { email: string; password: string }): Promise<AuthResponse>
  async signIn(email: string, password: string): Promise<AuthResponse>
  async signIn(
    emailOrOpts: string | { email: string; password: string },
    password?: string
  ): Promise<AuthResponse> {
    try {
      const body =
        typeof emailOrOpts === 'string'
          ? { email: emailOrOpts, password }
          : emailOrOpts

      const response = await this.client.request(`${this.baseUrl}/signin`, {
        method: 'POST',
        body: JSON.stringify(body),
        skipAuth: true,
        headers: this.keyHeaders(),
      })

      if (response?.data?.token) {
        this.client.setUserToken(response.data.token)
      } else if (response?.token) {
        this.client.setUserToken(response.token)
      }

      return response?.data ?? response
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Silently renew an expiring (or recently expired) JWT without forcing the
   * user to sign in again.  Call this before the token expires — e.g. in a
   * background interval or whenever you receive a 401 from another endpoint.
   *
   * The refreshed token is automatically stored in localStorage so subsequent
   * SDK calls use it immediately.
   *
   * @example
   * const { token } = await backend.auth.refreshToken()
   */
  async refreshToken(opts?: { token?: string }): Promise<{ token: string; user: User }> {
    try {
      const currentToken = opts?.token ?? this.client.getUserToken()
      const response = await this.client.request(`${this.baseUrl}/refresh-token`, {
        method: 'POST',
        body: JSON.stringify(currentToken ? { token: currentToken } : {}),
      })

      const data = response?.data ?? response
      if (data?.token) {
        this.client.setUserToken(data.token)
      }

      return data
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Log out the current user and revoke their token server-side.
   * Revoked tokens are immediately rejected by all protected endpoints —
   * they cannot be reused even before their natural expiry.
   *
   * `scope`: 'local' (the default) ends this session, 'global' every session
   * of the user, and 'others' every session but this one, which stays signed in.
   * This session is cleared here whatever the server answers, except for
   * 'others'. Ending only this session never throws; 'others' and 'global'
   * throw when the server did not sign the other sessions out, since then
   * they are still signed in.
   *
   * @example
   * await backend.auth.logout()
   * await backend.auth.logout({ scope: 'others' }) // sign out every other device
   */
  async logout(opts?: { token?: string; scope?: 'local' | 'others' | 'global' }): Promise<void> {
    const keepsThisSession = opts?.scope === 'others'
    const endsOthers = opts?.scope === 'others' || opts?.scope === 'global'
    try {
      const currentToken = opts?.token ?? this.client.getUserToken()
      await this.client.request(`${this.baseUrl}/logout`, {
        method: 'POST',
        body: JSON.stringify({
          ...(currentToken ? { token: currentToken } : {}),
          ...(opts?.scope ? { scope: opts.scope } : {}),
        }),
      })
    } catch (error) {
      // Ending this session never throws: even if the server refuses, it is
      // cleared here. Signing the others out is a different promise: when the
      // server did not, they are still signed in, and the caller must know.
      if (endsOthers) throw normalizeError(error)
    } finally {
      if (!keepsThisSession) this.client.setUserToken(null)
    }
  }

  /**
   * The signed-in user's live sessions, newest first; the one this client
   * holds is marked `current`. For a "devices" list with a sign-out button.
   */
  async listSessions(): Promise<EndUserSession[]> {
    try {
      const response = await this.client.request(`${this.baseUrl}/sessions`, { method: 'GET' })
      return (response?.data ?? response)?.sessions ?? []
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Sign out one of the signed-in user's own sessions, by its id from
   * listSessions(). Every other session keeps working. Revoking the current
   * one also forgets its token here.
   */
  async revokeSession(sessionId: string): Promise<void> {
    try {
      await this.client.request(`${this.baseUrl}/sessions/${pathSegment(sessionId, 'A session id')}`, { method: 'DELETE' })
      // The token names its session (its session_id claim).
      if (this.tokenClaims()?.session_id === sessionId) this.client.setUserToken(null)
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * @deprecated Use logout() instead (server-side revocation).
   * This alias remains for backwards compatibility — it calls logout() now.
   */
  signOut(): void {
    this.logout().catch(() => {})
  }

  /**
   * Initiate the forgot-password flow: the person gets an email with a reset
   * link, sent with the project's email settings. The answer is the same
   * whether or not the address has an account, and never carries the reset
   * token: the link reaches only the inbox. The link opens your app with
   * `?backenly_reset_token=…` when the project has an App URL (pass it to
   * resetPassword()), and otherwise a reset page Backenly hosts.
   *
   * @example
   * await backend.auth.forgotPassword({ email: 'user@example.com' })
   */
  async forgotPassword(opts: { email: string }): Promise<{
    message: string
    /** @deprecated Never returned: the reset token is only emailed. */
    resetToken?: string
    /** @deprecated Never returned: the reset link is only emailed. */
    resetUrl?: string
  }> {
    try {
      const response = await this.client.request(`${this.baseUrl}/forgot-password`, {
        method: 'POST',
        body: JSON.stringify(opts),
      })
      return response?.data ?? response
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Complete the password-reset flow: pass the token from the reset link
   * (`backenly_reset_token` in your app's address) and the new password.
   * Returns a fresh JWT so the user is signed in at once.
   *
   * @example
   * const { token, user } = await backend.auth.resetPassword({ token, password: newPassword })
   */
  async resetPassword(opts: { token: string; password: string }): Promise<AuthResponse> {
    try {
      const response = await this.client.request(`${this.baseUrl}/reset-password`, {
        method: 'POST',
        body: JSON.stringify(opts),
      })

      const data = response?.data ?? response
      if (data?.token) {
        this.client.setUserToken(data.token)
      }

      return data
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Verify an email address with the token from the verification email.
   * (The emailed link also works on its own — this method is for apps that
   * capture the token and verify in-app.)
   */
  async verifyEmail(opts: { token: string }): Promise<{ verified: boolean; email: string }> {
    try {
      const response = await this.client.request(`${this.baseUrl}/verify-email`, {
        method: 'POST',
        body: JSON.stringify(opts),
      })
      return response?.data ?? response
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /** Re-send the verification email. Always resolves — never reveals whether the email exists. */
  async resendVerification(opts: { email: string }): Promise<{ message: string }> {
    try {
      const response = await this.client.request(`${this.baseUrl}/resend-verification`, {
        method: 'POST',
        body: JSON.stringify(opts),
      })
      return response?.data ?? response
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Passwordless sign-in: emails the user a single-use, 15-minute sign-in
   * link. New users are created automatically on their first link. The link
   * opens a page with a Sign in button (opening it uses nothing up, so a mail
   * scanner cannot spend it); pressing it brings the user back to your app
   * signed in. Call `handleMagicLinkCallback()` on page load to pick up the
   * session.
   *
   * `redirectTo` is where they land: an address on your App URL's origin or
   * on a connected frontend of the project. Any other is refused with
   * REDIRECT_NOT_ALLOWED. Without it, the App URL.
   *
   * @example
   * await backend.auth.signInWithMagicLink({ email })
   * // …user presses Sign in on the emailed link's page…
   * // on page load:
   * const user = await backend.auth.handleMagicLinkCallback()
   */
  async signInWithMagicLink(opts: { email: string; redirectTo?: string }): Promise<{ message: string }> {
    try {
      const response = await this.client.request(`${this.baseUrl}/magic-link`, {
        method: 'POST',
        body: JSON.stringify(opts),
      })
      return response?.data ?? response
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Sign-in by emailed code, step one: emails the user a six-digit code to
   * type into the app. It answers the same whether or not the address has an
   * account; a new address gets one when its code is verified, unless the
   * project's sign-ups are closed or `createUser` is false (codes then go
   * only to addresses that have an account). Email codes must be turned on
   * for the project (Auth, in the console), with a working sender.
   *
   * @example
   * await backend.auth.requestEmailCode({ email })
   * // …the user types the code from the email…
   * const { user } = await backend.auth.verifyEmailCode({ email, code })
   */
  async requestEmailCode(opts: { email: string; createUser?: boolean }): Promise<{ message: string }> {
    try {
      const response = await this.client.request(`${this.baseUrl}/otp`, {
        method: 'POST',
        body: JSON.stringify({ email: opts.email, ...(opts.createUser !== undefined ? { createUser: opts.createUser } : {}) }),
      })
      return response?.data ?? response
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Sign-in by emailed code, step two: the code the user typed, for the
   * address it was sent to. Signs the user in and stores the session. A wrong
   * or expired code throws; after five wrong tries the code stops working and
   * the user asks for a new one.
   */
  async verifyEmailCode(opts: { email: string; code: string }): Promise<AuthResponse> {
    try {
      const response = await this.client.request(`${this.baseUrl}/otp/verify`, {
        method: 'POST',
        body: JSON.stringify({ email: opts.email, code: opts.code }),
      })
      const data = response?.data ?? response
      if (data?.token) {
        this.client.setUserToken(data.token)
      }
      return data
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /** Exchange a magic-link token for a session (for apps that capture the token themselves). */
  async verifyMagicLink(opts: { token: string }): Promise<AuthResponse> {
    try {
      const response = await this.client.request(`${this.baseUrl}/magic-link/verify`, {
        method: 'POST',
        body: JSON.stringify(opts),
      })
      const data = response?.data ?? response
      if (data?.token) {
        this.client.setUserToken(data.token)
      }
      return data
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Finish a magic-link sign-in on page load. The emailed link redirects to
   * your app with the session in the URL fragment (#backenly_token=…) — this
   * reads it, stores the session, cleans the URL, and returns the user.
   * Returns null when the URL has no magic-link session.
   */
  async handleMagicLinkCallback(): Promise<User | null> {
    if (typeof window === 'undefined') return null
    const hash = window.location.hash
    const match = hash.match(/[#&]backenly_token=([^&]+)/)
    if (!match) return null
    this.client.setUserToken(decodeURIComponent(match[1]))
    try {
      const cleaned = hash.replace(/[#&]backenly_token=[^&]+/, '')
      window.history.replaceState(
        {}, '',
        window.location.pathname + window.location.search + (cleaned === '#' ? '' : cleaned),
      )
    } catch {
      // non-fatal — token is already stored
    }
    return this.getUser()
  }

  /**
   * Start an OAuth sign-in. The browser is redirected to the provider
   * (Google, GitHub, etc.). After authorization the user is sent back to
   * `redirectTo` (default: the current page) with `?token=...&user_id=...`.
   * Call `handleOAuthCallback()` on the destination page to finish sign-in.
   *
   * The redirect only happens when `redirectTo`'s origin is a CONNECTED
   * frontend of the project (connect `{ "action": "connect_frontend" }` over
   * MCP, or the Connect page). An unconnected origin never receives the
   * token: the start endpoint refuses up front with REDIRECT_NOT_ALLOWED,
   * because handing a credential to an origin the project never claimed is
   * how OAuth tokens leak.
   *
   * @example
   * <button onClick={() => backend.auth.signInWithProvider('github')}>
   *   Sign in with GitHub
   * </button>
   */
  signInWithProvider(
    provider: 'google' | 'github' | 'discord' | 'facebook',
    options?: { redirectTo?: string }
  ): void {
    if (typeof window === 'undefined') {
      throw new Error('signInWithProvider can only be called in a browser context')
    }
    const projectId = this.client.getProjectId()
    const apiUrl = this.client.getApiUrl()
    const redirectTo = options?.redirectTo ?? window.location.href
    window.location.href =
      `${apiUrl}/api/v1/${projectId}/auth/${provider}` +
      `?redirect_to=${encodeURIComponent(redirectTo)}`
  }

  /**
   * Finish an OAuth sign-in on the page the user lands on after
   * authorizing with the provider. Reads `?token=...&user_id=...` from the
   * URL, stores the JWT, cleans the query out of the address bar, and
   * returns the signed-in user. Returns null if no token is in the URL.
   *
   * @example
   * useEffect(() => {
   *   backend.auth.handleOAuthCallback().then((user) => {
   *     if (user) navigate('/dashboard')
   *   })
   * }, [])
   */
  async handleOAuthCallback(): Promise<User | null> {
    if (typeof window === 'undefined') return null
    const url = new URL(window.location.href)
    const token = url.searchParams.get('token')
    if (!token) return null
    this.client.setUserToken(token)
    url.searchParams.delete('token')
    url.searchParams.delete('user_id')
    try {
      window.history.replaceState({}, '', url.toString())
    } catch {
      // non-fatal — token is already stored
    }
    return this.getUser()
  }

  /**
   * Get the current user from a stored JWT.
   * Returns null if no token is set or the token is invalid.
   */
  async getUser(): Promise<User | null> {
    try {
      // Decode from the stored JWT payload without a server round-trip
      const payload = this.tokenClaims()
      if (!payload?.userId) return null

      return {
        id: payload.userId,
        email: payload.email,
        name: payload.name,
      } as User
    } catch {
      return null
    }
  }

  /** The stored token's claims, read without checking its signature (the server checks it). */
  private tokenClaims(): Record<string, any> | null {
    try {
      const token = this.client.getUserToken()
      const parts = token?.split('.') ?? []
      if (parts.length !== 3) return null
      return JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')))
    } catch {
      return null
    }
  }
}

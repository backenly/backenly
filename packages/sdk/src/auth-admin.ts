import type { BackenlyClient } from './client.js'
import { normalizeError, pathSegment } from './errors.js'

/** An account as the admin users API returns it. The password is never returned. */
export interface AdminUser {
  id: string
  email: string
  name: string | null
  role: string | null
  /** Null for a project that has never tracked verification. */
  emailVerified: boolean | null
  blocked: boolean
  /** 'email', or the OAuth provider the account signed up with. */
  provider: string
  /** Your own JSON object, at most 16 KB. */
  metadata: Record<string, unknown>
  createdAt: string | null
  updatedAt: string | null
  lastSignInAt: string | null
}

export interface AdminCreateUserInput {
  email: string
  /** 8 to 100 characters. Without one, the user signs in by emailed link or code, or sets one through forgotPassword(). */
  password?: string
  name?: string
  role?: string
  emailVerified?: boolean
  /** Created blocked: the user cannot sign in until unblocked. */
  blocked?: boolean
  metadata?: Record<string, unknown>
}

export interface AdminUpdateUserInput {
  email?: string
  password?: string
  name?: string
  role?: string
  emailVerified?: boolean
  /** true also ends all of the user's sessions. */
  blocked?: boolean
  /** Merged into what is kept; a key sent as null is removed. */
  metadata?: Record<string, unknown | null>
}

export interface AdminUserList {
  users: AdminUser[]
  page: number
  perPage: number
  total: number
}

/** One of a user's live sessions. */
export interface EndUserSession {
  id: string
  createdAt: string
  /** When the user last proved who they are (signed in), which a refresh does not change. */
  authTime: string
  amr: Array<{ method: string; timestamp: number }>
  refreshedAt: string | null
  /** The latest a refresh can carry this session to. */
  notAfter: string
  userAgent: string | null
  ip: string | null
  /** Only in the signed-in user's own list: whether it is the session of the token that asked. */
  current?: boolean
}

/**
 * The admin users API: create, list, change, block and delete the project's
 * end users, from your server.
 *
 * It takes a service-role key, and the server refuses that key from a
 * browser. Use it in a server route or a script:
 *
 * @example
 * const admin = createClient({ projectId, apiKey: process.env.BACKENLY_SERVICE_ROLE_KEY })
 * const user = await admin.auth.admin.createUser({ email, password, role: 'staff' })
 * await admin.auth.admin.updateUser(user.id, { blocked: true })
 *
 * A preview branch's service-role key manages the branch's users.
 */
export class AdminAuthModule {
  constructor(private client: BackenlyClient) {}

  private path(rest = ''): string {
    return `/api/v1/${this.client.getProjectId()}/auth/admin/users${rest}`
  }

  private async call(path: string, init?: RequestInit): Promise<any> {
    try {
      const response = await this.client.request(path, init)
      return response?.data ?? response
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Create an account. It runs the project's on-sign-up functions and
   * webhooks like a sign-up, and is refused (409) when the address has one.
   */
  async createUser(input: AdminCreateUserInput): Promise<AdminUser> {
    const data = await this.call(this.path(), { method: 'POST', body: JSON.stringify(input) })
    return data.user
  }

  /** A page of accounts, newest first; at most 200 a page. `email` finds one address. */
  async listUsers(opts?: { page?: number; perPage?: number; email?: string }): Promise<AdminUserList> {
    const qs = new URLSearchParams()
    if (opts?.page !== undefined) qs.set('page', String(opts.page))
    if (opts?.perPage !== undefined) qs.set('perPage', String(opts.perPage))
    if (opts?.email) qs.set('email', opts.email)
    const query = qs.toString()
    return this.call(this.path(query ? `?${query}` : ''), { method: 'GET' })
  }

  /** One account; throws a 404 BackenlyError when there is no such user. */
  async getUser(userId: string): Promise<AdminUser> {
    const data = await this.call(this.path(`/${pathSegment(userId, 'A user id')}`), { method: 'GET' })
    return data.user
  }

  /** Change an account. A new role reaches the user's token at its next refresh. */
  async updateUser(userId: string, input: AdminUpdateUserInput): Promise<AdminUser> {
    const data = await this.call(this.path(`/${pathSegment(userId, 'A user id')}`), {
      method: 'PATCH',
      body: JSON.stringify(input),
    })
    return data.user
  }

  /**
   * Delete an account and end its sessions. Refused (409) while rows of your
   * tables still reference the user: delete those first, or block the user.
   */
  async deleteUser(userId: string): Promise<{ id: string; deleted: true }> {
    return this.call(this.path(`/${pathSegment(userId, 'A user id')}`), { method: 'DELETE' })
  }

  /** The user's live sessions. */
  async listSessions(userId: string): Promise<EndUserSession[]> {
    const data = await this.call(this.path(`/${pathSegment(userId, 'A user id')}/sessions`), { method: 'GET' })
    return data.sessions
  }

  /** Sign the user out everywhere. Resolves to how many sessions ended. */
  async revokeSessions(userId: string): Promise<number> {
    const data = await this.call(this.path(`/${pathSegment(userId, 'A user id')}/sessions`), { method: 'DELETE' })
    return data.revoked
  }
}

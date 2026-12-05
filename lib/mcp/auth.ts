/**
 * MCP Auth — validates incoming `x-api-key` headers on /api/mcp/* surfaces.
 *
 * Why this is a separate layer (not just `extractProjectIdFromAuth`):
 *
 *   • MCP keys carry broader power — they can drive the brain, create tables,
 *     drop tables. The blast radius is the same as the dashboard. Runtime SDK
 *     keys, by contrast, are designed to live in browser JS. We split them at
 *     the auth layer so a leaked SDK key cannot be replayed into the MCP
 *     surface to wipe a project.
 *
 *   • Authoriation is by the `scope` column on `ApiKey`. `scope='mcp'` is the
 *     only acceptable value here. `scope='runtime'` is explicitly refused with
 *     a distinct error code so the caller can tell the user to mint an MCP
 *     key instead of trying to reuse their SDK key.
 *
 *   • lastUsed is updated fire-and-forget so we get fresh "active client" info
 *     in the dashboard without making every request wait on a write.
 *
 *   • A key or connection acts as the person who issued it, and only a project
 *     ADMIN may issue one. Every request checks that the issuer still is one
 *     (issuerStillAdministers), so the credential stops working when their
 *     role is lowered or they leave the organization.
 */

import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey, timingSafeCompare } from '@/lib/auth/apiKeyAuth'
import { protectedResourceMetadataUrl, scopeAllowsWrite, verifyAccessToken } from '@/lib/mcp/oauth'
import { isCloudEdition } from '@/lib/edition/cloud-only'
import { canAdministerProject } from '@/lib/edition/guard'

export interface McpAuthResult {
  success: boolean
  projectId?: string
  userId?: string
  keyId?: string
  scope?: string
  /** Key was issued read-only: every mutating surface must refuse it. */
  readOnly?: boolean
  /**
   * How the caller connected: an OAuth connection a person approved on the
   * consent screen, or an MCP key issued under Connect → Agents. Says how to
   * get write access when a read-only one is refused.
   */
  via?: 'oauth' | 'key'
  error?: string
  code?: string
  status?: number
}

export const ISSUER_NOT_ADMIN = 'ISSUER_NOT_ADMIN'

/**
 * Whether the person who issued an MCP key or approved an OAuth connection is
 * still an ADMIN of its project, the role issuing one takes
 * (app/api/projects/[id]/mcp/keys, app/api/mcp/oauth/authorize). Asked on every
 * request, so a credential follows its issuer's role as it is now: it stops
 * working when the role is lowered or they leave the organization, and works
 * again if the role comes back.
 *
 * Roles are Cloud's. On a self-hosted deployment every account operates its one
 * project (lib/edition/single-tenant), and an account's credentials are deleted
 * with the account.
 */
export async function issuerStillAdministers(userId: string, projectId: string): Promise<boolean> {
  if (!isCloudEdition()) return true
  return canAdministerProject(userId, projectId)
}

function issuerRefusal(credential: 'key' | 'connection'): McpAuthResult {
  return {
    success: false,
    status: 401,
    code: ISSUER_NOT_ADMIN,
    error:
      credential === 'key'
        ? 'This MCP key no longer works: the person who issued it is no longer an ADMIN of this project (their role ' +
          'changed, or they left the organization). A project ADMIN can issue a new key under Connect → Agents.'
        : 'This connection no longer works: the person who approved it is no longer an ADMIN of this project (their ' +
          'role changed, or they left the organization). Connect the MCP host again and have a project ADMIN approve it.',
  }
}

/** The characters of a key the dashboard lists it by (app/api/projects/[id]/mcp/keys, keyPrefix). */
const LISTED_PREFIX_LENGTH = 16

/**
 * What a key Backenly does not have is told. A revoked key's row is deleted
 * (revocation is the row's absence), so revoked, never issued, and belonging
 * to a project since deleted cannot be told apart here; the key's own first
 * characters, which the dashboard lists every key by, let its holder find
 * which it is. They are echoed only to the caller who sent them. An MCP host
 * keeps one entry per folder, and an old entry for another project was the
 * case in production (2026-12-01).
 */
export function unknownKeyMessage(rawKey: string): string {
  const shown = /^[A-Za-z0-9_]+$/.test(rawKey.slice(0, LISTED_PREFIX_LENGTH)) ? rawKey.slice(0, LISTED_PREFIX_LENGTH) : null
  return (
    `This MCP key${shown ? ` (${shown}…)` : ''} is not one Backenly has: it was never issued, it was revoked, or its ` +
    'project was deleted. Compare it with the keys listed under your project → Connect → Agents. An MCP host can keep ' +
    'one Backenly entry per folder, so it may be another project\'s. Connect again from Connect → Agents; connecting ' +
    'through the browser keeps a key off the command line.'
  )
}

/**
 * Validate an `x-api-key` header on an MCP endpoint.
 *
 *   - 401 NO_AUTH          — header missing
 *   - 401 INVALID_KEY      — key not found (never issued, revoked, or its project deleted)
 *   - 401 KEY_EXPIRED      — key past its expiry
 *   - 403 WRONG_SCOPE      — scope is "runtime", not "mcp". User pasted their
 *                            SDK key into the MCP server.
 *   - 401 ISSUER_NOT_ADMIN — whoever issued the key is no longer a project ADMIN
 *   - 200                  — projectId, userId, keyId returned
 */
export async function authenticateMcp(request: NextRequest): Promise<McpAuthResult> {
  // OAuth first. A host that completed the browser flow sends a Bearer token
  // and has no x-api-key at all.
  const authHeader = request.headers.get('authorization')
  if (authHeader?.startsWith('Bearer ')) {
    const result = await authenticateBearer(authHeader.slice(7).trim())
    return result.success ? { ...result, via: 'oauth' } : result
  }

  const rawKey = request.headers.get('x-api-key')
  if (!rawKey || rawKey.length < 16) {
    return {
      success: false,
      status: 401,
      code: 'NO_AUTH',
      error:
        'No credential. Either sign in through OAuth (your MCP host will prompt you) ' +
        'or send an x-api-key header — run `npx @backenly/mcp-server init` to set one up.',
    }
  }

  const keyHash = hashApiKey(rawKey)

  const record = await prisma.apiKey.findFirst({
    where: { keyHash },
    select: {
      id: true,
      keyHash: true,
      projectId: true,
      userId: true,
      scope: true,
      mcpReadOnly: true,
      expiresAt: true,
    },
  })

  if (!record) {
    return {
      success: false,
      status: 401,
      code: 'INVALID_KEY',
      error: unknownKeyMessage(rawKey),
    }
  }

  if (!timingSafeCompare(record.keyHash, keyHash)) {
    return { success: false, status: 401, code: 'INVALID_KEY', error: 'Invalid MCP key.' }
  }

  if (record.expiresAt && record.expiresAt < new Date()) {
    return {
      success: false,
      status: 401,
      code: 'KEY_EXPIRED',
      error: 'This MCP key has expired. Generate a new one from the dashboard.',
    }
  }

  if (!record.projectId) {
    return {
      success: false,
      status: 400,
      code: 'NO_PROJECT',
      error: 'This MCP key is not bound to a project.',
    }
  }

  if (record.scope !== 'mcp') {
    return {
      success: false,
      status: 403,
      code: 'WRONG_SCOPE',
      error:
        'This key has scope="runtime" — that is an SDK key for browser clients, not an MCP key. ' +
        'Generate an MCP key in the Backenly dashboard under your project → Connect → Agents, and use that one.',
    }
  }

  if (!(await issuerStillAdministers(record.userId, record.projectId))) return issuerRefusal('key')

  prisma.apiKey
    .update({ where: { id: record.id }, data: { lastUsed: new Date() } })
    .catch(() => {})

  return {
    success: true,
    projectId: record.projectId,
    userId: record.userId,
    keyId: record.id,
    scope: record.scope,
    readOnly: record.mcpReadOnly,
    via: 'key',
  }
}

/**
 * Validate an OAuth access token.
 *
 * The token names its connection in `sub` — an ApiKey row created at consent
 * time. Loading it here rather than trusting the token's own claims is what
 * makes revocation instant: deleting the row kills every outstanding token
 * without a blocklist, because there is nothing left to point at.
 *
 * Scope narrows but never widens. A token granted only `mcp:read` is treated as
 * read-only even if the underlying row is read-write, so a future bug that
 * mints an over-broad token still cannot mutate.
 */
async function authenticateBearer(token: string): Promise<McpAuthResult> {
  const claims = verifyAccessToken(token)
  if (!claims) {
    return {
      success: false,
      status: 401,
      code: 'INVALID_TOKEN',
      error:
        'This OAuth access token is invalid or expired. Refresh it, or re-authorize the MCP host.',
    }
  }

  const record = await prisma.apiKey.findUnique({
    where: { id: claims.sub },
    select: { id: true, projectId: true, userId: true, scope: true, mcpReadOnly: true, expiresAt: true },
  })

  // The connection was revoked from the dashboard, so the token names nothing.
  if (!record || !record.projectId) {
    return {
      success: false,
      status: 401,
      code: 'CONNECTION_REVOKED',
      error: 'This connection was revoked. Re-authorize the MCP host to reconnect.',
    }
  }
  if (record.expiresAt && record.expiresAt < new Date()) {
    return { success: false, status: 401, code: 'KEY_EXPIRED', error: 'This connection expired.' }
  }
  if (record.scope !== 'mcp') {
    return { success: false, status: 403, code: 'WRONG_SCOPE', error: 'Not an MCP connection.' }
  }
  if (!(await issuerStillAdministers(record.userId, record.projectId))) return issuerRefusal('connection')

  // history: usage bookkeeping (last used, rate-limit window), not configuration
  prisma.apiKey.update({ where: { id: record.id }, data: { lastUsed: new Date() } }).catch(() => {})

  return {
    success: true,
    projectId: record.projectId,
    userId: record.userId,
    keyId: record.id,
    scope: record.scope,
    readOnly: record.mcpReadOnly || !scopeAllowsWrite(claims.scope),
  }
}

/**
 * Helper: short-circuit handler when auth fails. Returns the matching NextResponse,
 * or null when the caller may proceed. Stamps the standard MCP error envelope.
 */
export function mcpAuthFailureResponse(result: McpAuthResult): NextResponse | null {
  if (result.success) return null
  const status = result.status ?? 401
  return NextResponse.json(
    {
      ok: false,
      error: result.error,
      code: result.code,
    },
    { status, headers: status === 401 ? { 'www-authenticate': wwwAuthenticate(result) } : undefined },
  )
}

/**
 * The RFC 9728 challenge that turns a 401 into a browser login.
 *
 * An MCP host reads `resource_metadata`, fetches the protected-resource
 * document, finds the authorization server, registers itself and opens a
 * browser. Without this header none of that can start — which is precisely why
 * pasting an API key by hand was the only install path we had.
 */
export function wwwAuthenticate(result?: McpAuthResult): string {
  const parts = [`Bearer realm="backenly"`, `resource_metadata="${protectedResourceMetadataUrl()}"`]
  if (result?.code === 'INVALID_TOKEN') {
    parts.splice(1, 0, `error="invalid_token"`, `error_description="The access token is invalid or expired"`)
  }
  return parts.join(', ')
}

/**
 * A read-only connection is told what it can read and how a person gives it
 * write access; it is never told to build.
 *
 * Read-only is the consent screen's default, but every connection got the
 * read-write brief, which tells the agent to use apply_migration, set_rls and
 * db_*, tools a read-only connection does not have. And a refused write told
 * an OAuth connection to have a read-write MCP key issued, where what widens
 * it is signing in again and choosing Read and write (production audit,
 * 2026-12-05). The steps name what to click: Claude Code's /mcp item, the
 * consent screen's option and the agents list's Disconnect (Hack Hour
 * rehearsal, 2026-12-10).
 */
import '../helpers/next-request-polyfill'
import { NextRequest } from 'next/server'

let mockAuth: Record<string, unknown> = {}
jest.mock('@/lib/mcp/guard', () => {
  const actual = jest.requireActual('@/lib/mcp/guard')
  return {
    ...actual,
    mcpGuard: jest.fn(async () => ({ response: null, auth: { keyId: 'k1', projectId: 'p1', userId: 'u1', scope: 'mcp', ...mockAuth } })),
    recordMcpCall: jest.fn(),
  }
})

import { buildMcpInstructions } from '@/lib/mcp/protocol/shared'
import { refuseIfReadOnly, type McpGuardAuth } from '@/lib/mcp/guard'
import { readOnlyView, getDomainTool } from '@/lib/mcp/domains'
import { GET as manifest } from '@/app/api/mcp/manifest/route'

const BUILD = /apply_migration|set_rls|db_insert|db_update|db_delete|backend_chat|create_api_key/

describe('the instructions a connection gets', () => {
  it('tell a read-only OAuth connection what it can read and how to get write access', () => {
    const text = buildMcpInstructions('Shop', 16, { readOnly: true, via: 'oauth' })
    expect(text).toContain('read-only')
    expect(text).not.toMatch(BUILD)
    expect(text).toContain('signs in from the agent again and chooses "Read and write" on the Backenly approval screen')
    expect(text).toContain('run /mcp, pick backenly, choose Re-authenticate')
    expect(text).toContain('Connect → Agents (⋯ → Disconnect)')
  })

  it('tell a read-only key that a person issues a read-write key', () => {
    const text = buildMcpInstructions('Shop', 16, { readOnly: true, via: 'key' })
    expect(text).not.toMatch(BUILD)
    expect(text).toContain('a person issues a read-write MCP key under the project → Connect → Agents')
  })

  it('still tell a read-write connection how to build', () => {
    expect(buildMcpInstructions('Shop', 23)).toMatch(/apply_migration/)
    expect(buildMcpInstructions('Shop', 23, { readOnly: false, via: 'oauth' })).toMatch(/apply_migration/)
  })

  it('are served read-only by the manifest to a read-only connection', async () => {
    mockAuth = { readOnly: true, via: 'oauth' }
    const res = await manifest(new NextRequest('https://backenly.test/api/mcp/manifest'))
    const body = await res.json() as any
    expect(body.instructions).not.toMatch(BUILD)
    expect(body.instructions).toContain('chooses "Read and write"')
  })
})

describe('a write refused to a read-only connection', () => {
  const auth = (via: 'oauth' | 'key'): McpGuardAuth => ({ keyId: 'k1', projectId: 'p1', userId: 'u1', scope: 'mcp', readOnly: true, via })

  it('tells an OAuth connection to sign in again and choose "Read and write"', async () => {
    const body = await refuseIfReadOnly(auth('oauth'), 'apply_migration')!.json() as any
    expect(body.code).toBe('READ_ONLY_KEY')
    expect(body.error).toContain('This connection was approved with read-only access')
    expect(body.hint).toContain('chooses "Read and write" on the Backenly approval screen')
    expect(body.hint).toContain('run /mcp, pick backenly, choose Re-authenticate')
    expect(body.hint).not.toMatch(/untick/i)
    expect(body.hint).not.toContain('issue a read-write MCP key')
  })

  it('tells a key that a person issues a read-write key', async () => {
    const body = await refuseIfReadOnly(auth('key'), 'apply_migration')!.json() as any
    expect(body.error).toContain('This MCP key is read-only')
    expect(body.hint).toContain('issue a read-write MCP key')
  })

  it('narrows a section tool without naming a key', () => {
    expect(readOnlyView(getDomainTool('deploy')!)!.summary).toContain('A change needs read-write access, which only a person grants.')
  })
})

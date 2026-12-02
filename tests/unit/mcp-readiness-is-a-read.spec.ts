/**
 * Readiness over MCP is a read.
 *
 * The readiness executor applies fixes (JWT generation, default RLS policies)
 * unless it is passed `autoFix: false`, and it defaults to fixing. MCP serves it
 * as `read_backend_state {section:"readiness"}` — side-effect free by contract,
 * and offered to read-only keys — so a plain read could install RLS policies,
 * including from a key whose owner chose read-only.
 *
 * The guard and the brain's dispatcher are replaced with recorders; nothing
 * here reaches a database.
 */

import '../helpers/next-request-polyfill'
import { NextRequest, NextResponse } from 'next/server'

let mockReadOnly = false
const mockDispatched: { name: string; args: Record<string, unknown>; keyReadOnly?: boolean }[] = []

jest.mock('@/lib/mcp/guard', () => ({
  mcpGuard: jest.fn(async () => ({
    auth: { success: true, projectId: 'p1', userId: 'u1', keyId: 'k1', readOnly: mockReadOnly },
  })),
  recordMcpCall: jest.fn(),
  refuseIfReadOnly: jest.fn(() =>
    NextResponse.json({ ok: false, code: 'READ_ONLY_KEY' }, { status: 403 }),
  ),
}))

jest.mock('@/lib/ai/brain/tools', () => {
  const actual = jest.requireActual('@/lib/ai/brain/tools')
  return {
    ...actual,
    dispatchTool: jest.fn(async (name: string, args: Record<string, unknown>, ctx?: { keyReadOnly?: boolean }) => {
      mockDispatched.push({ name, args: { ...args }, keyReadOnly: ctx?.keyReadOnly })
      return { ok: true, summary: 'ok' }
    }),
  }
})

import { POST } from '@/app/api/mcp/tool/route'

function call(tool: string, args: Record<string, unknown>) {
  return POST(
    new NextRequest('https://backenly.test/api/mcp/tool', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'mcp_live_test_key' },
      body: JSON.stringify({ tool, args }),
    }),
  )
}

beforeEach(() => {
  mockReadOnly = false
  mockDispatched.length = 0
})

describe('readiness over MCP', () => {
  it('fixes nothing when read through read_backend_state', async () => {
    const res = await call('read_backend_state', { section: 'readiness' })
    expect(res.status).toBe(200)
    expect(mockDispatched).toEqual([
      { name: 'get_readiness', args: { autoFix: false, rerun: false }, keyReadOnly: false },
    ])
  })

  it('fixes nothing from a read-only key, even when asked to', async () => {
    mockReadOnly = true
    await call('read_backend_state', { section: 'readiness' })
    await call('get_readiness', { autoFix: true })
    expect(mockDispatched.map((d) => d.args.autoFix)).toEqual([false, false])
  })

  it('applies fixes only when a read-write key asks for them explicitly', async () => {
    await call('get_readiness', { autoFix: true })
    await call('get_readiness', {})
    expect(mockDispatched.map((d) => d.args.autoFix)).toEqual([true, false])
  })

  // Production, 2026-12-01: a readiness read re-ran the behavioral checks,
  // which write test rows (rolled back) and sign a test user up through the
  // project's own /auth/signup, while the docs promised a read-only key's read
  // never changes anything.
  it('never starts a run of the behavioral checks from a read-only key, even when asked to', async () => {
    mockReadOnly = true
    await call('read_backend_state', { section: 'readiness' })
    await call('get_readiness', { rerun: true })
    // The executor learns the key is read-only from the dispatch context
    // (runExecutor sets recentOnly from it), never from an argument.
    expect(mockDispatched.map((d) => ({ rerun: d.args.rerun, keyReadOnly: d.keyReadOnly }))).toEqual([
      { rerun: false, keyReadOnly: true },
      { rerun: false, keyReadOnly: true },
    ])
  })

  it('runs the checks again only when a read-write key asks', async () => {
    await call('get_readiness', { rerun: true })
    await call('get_readiness', {})
    expect(mockDispatched.map((d) => ({ rerun: d.args.rerun, keyReadOnly: d.keyReadOnly }))).toEqual([
      { rerun: true, keyReadOnly: false },
      { rerun: false, keyReadOnly: false },
    ])
  })

  it("leaves recentOnly to the key: an agent that sends it is refused, whichever key it holds", async () => {
    for (const readOnly of [false, true]) {
      mockReadOnly = readOnly
      const res = await call('get_readiness', { recentOnly: !readOnly })
      expect({ readOnly, status: res.status }).toEqual({ readOnly, status: 400 })
    }
    expect(mockDispatched).toEqual([])
  })
})

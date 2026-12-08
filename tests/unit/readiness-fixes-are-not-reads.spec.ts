/**
 * A read changes nothing, and a change is recorded as one.
 *
 * read_backend_state is advertised as side-effect free and annotated
 * read-only, but `{ section: "readiness", autoFix: true }` ran readiness's
 * fixes (rules installed, the JWT secret generated, functions switched off),
 * and the MCP audit recorded the call as a read (production audit,
 * 2026-12-05). The read tool now refuses autoFix and points to deploy's
 * readiness action, and a call is recorded as a mutation by what it does.
 *
 * The guard and the brain's dispatcher are recorders; nothing here reaches a
 * database.
 */
import '../helpers/next-request-polyfill'
import { NextRequest } from 'next/server'

const mockDispatched: Array<{ name: string; args: Record<string, unknown> }> = []

jest.mock('@/lib/mcp/guard', () => ({
  mcpGuard: jest.fn(async () => ({ auth: { keyId: 'k1', projectId: 'p1', userId: 'u1', scope: 'mcp', readOnly: false } })),
  recordMcpCall: jest.fn(),
  refuseIfReadOnly: jest.fn(),
}))

jest.mock('@/lib/ai/brain/tools', () => {
  const actual = jest.requireActual('@/lib/ai/brain/tools')
  return {
    ...actual,
    dispatchTool: jest.fn(async (name: string, args: Record<string, unknown>) => {
      mockDispatched.push({ name, args: { ...args } })
      return { ok: true, summary: 'Deploy readiness: 90/100' }
    }),
  }
})

import { recordMcpCall } from '@/lib/mcp/guard'
import { refuseUnknownArguments } from '@/lib/mcp/tool-arguments'
import { POST } from '@/app/api/mcp/tool/route'

async function call(tool: string, args: Record<string, unknown>) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'mcp_live_test' },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

const recorded = () => (recordMcpCall as jest.Mock).mock.calls.map(([, outcome]) => outcome)

beforeEach(() => {
  mockDispatched.length = 0
  ;(recordMcpCall as jest.Mock).mockClear()
})

it('refuses autoFix on read_backend_state and says where fixes are asked for', () => {
  const refusal = refuseUnknownArguments('read_backend_state', { section: 'readiness', autoFix: true })
  expect(refusal).toMatchObject({ ok: false, code: 'UNKNOWN_PARAMS', unsupported: ['autoFix'] })
  expect(refusal!.hint).toContain('deploy { action: "readiness", autoFix: true }')
  // A re-run of the checks is still a read, and deploy's readiness still fixes.
  expect(refuseUnknownArguments('read_backend_state', { section: 'readiness', rerun: true })).toBeNull()
  expect(refuseUnknownArguments('deploy', { action: 'readiness', autoFix: true })).toBeNull()
})

it('runs nothing for read_backend_state with autoFix', async () => {
  const r = await call('read_backend_state', { section: 'readiness', autoFix: true })
  expect(r.status).toBe(400)
  expect(r.body.code).toBe('UNKNOWN_PARAMS')
  expect(mockDispatched).toEqual([])
})

it('records readiness with its fixes as a mutation, and a plain readiness read as a read', async () => {
  await call('deploy', { action: 'readiness', autoFix: true })
  expect(mockDispatched).toEqual([expect.objectContaining({ name: 'get_readiness', args: expect.objectContaining({ autoFix: true }) })])
  expect(recorded().at(-1)).toMatchObject({ tool: 'deploy.readiness', mutation: true })

  await call('read_backend_state', { section: 'readiness' })
  expect(recorded().at(-1)).toMatchObject({ mutation: false })
})

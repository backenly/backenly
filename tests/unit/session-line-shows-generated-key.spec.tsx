/**
 * @jest-environment jsdom
 */

/**
 * AFTER GENERATE KEY, THE SESSION LINE CARRIES THE KEY
 * ====================================================
 * Beside every install command the Connect page says what a session that is
 * already open does until its tools load: link the CLI with the key, then call
 * the tools from its shell (midSessionCommands). After Generate key, or Create
 * key in the Add agent dialog, the install command above it carried the new
 * key while that line still read `--key <SCOPED_KEY>` (4 Dec report), so the
 * one command a person copies as it stands could not run.
 *
 * The line then showed the key whole, right under the install command that
 * masks it (Hack Hour rehearsal, 2026-12-10): on a shared or projected screen
 * the key was in plain sight. It is masked there too, as the agents list shows
 * it, and a copy of the line carries the whole key.
 */

import { act, fireEvent, render, screen } from '@testing-library/react'
import { AgentKeysPanel } from '@/components/connect/AgentKeysPanel'
import { KEY_PLACEHOLDER } from '@/components/connect/AgentInstallGuide'
import { forgetProjectReads } from '@/lib/api/projects'
import { clearProjectRoleCache } from '@/lib/hooks/useProjectRole'
import { clearAgentConnectionCache } from '@/lib/hooks/useAgentConnection'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), back: jest.fn(), refresh: jest.fn() }),
  useParams: () => ({ id: 'p1' }),
  usePathname: () => '/app/projects/p1/connect',
  useSearchParams: () => new URLSearchParams(),
}))

const RAW_KEY = 'mcp_live_' + 'k'.repeat(24)
const MASKED = `${RAW_KEY.slice(0, 16)}…`
let listedKeys: Array<Record<string, unknown>> = []

function json(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body), json: async () => body } as Response
}

beforeEach(() => {
  forgetProjectReads()
  clearProjectRoleCache()
  clearAgentConnectionCache()
  listedKeys = []
  global.fetch = jest.fn(async (url: any, init?: any) => {
    const path = String(url).split('?')[0]
    if (path.endsWith('/mcp/keys') && init?.method === 'POST') {
      const body = JSON.parse(init.body)
      return json(200, { rawKey: RAW_KEY, key: { id: 'k9', label: body.label, readOnly: body.readOnly === true } })
    }
    if (path.endsWith('/mcp/keys')) return json(200, { keys: listedKeys })
    if (path.endsWith('/mcp/usage')) return json(200, { calls24h: 0, calls7d: 0, errorRate: 0, byKey: [], recent: [] })
    if (path.endsWith('/mcp/status')) return json(200, { connected: false, lastSeenAt: null, client: null })
    if (path === '/api/projects/p1') return json(200, { success: true, data: { id: 'p1', name: 'shop', role: 'OWNER', canWrite: true, canAdminister: true } })
    return json(404, {})
  }) as any
})

/** The "Already in a session?" line's text. */
function sessionLine(): string {
  const line = screen.getByText(/Already in a session\?/)
  return line.textContent ?? ''
}

/** Select the whole line and copy it, as a person would; what reaches the clipboard. */
function copySessionLine(): string | null {
  const line = screen.getByText(/Already in a session\?/)
  const range = document.createRange()
  range.selectNodeContents(line)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  const setData = jest.fn()
  fireEvent.copy(line, { clipboardData: { setData } })
  return setData.mock.calls.length ? (setData.mock.calls[0][1] as string) : null
}

it('the setup shown before any agent carries the generated key', async () => {
  render(<AgentKeysPanel projectId="p1" />)
  await act(async () => {})
  fireEvent.click(screen.getByRole('radio', { name: 'Local' }))
  expect(sessionLine()).toContain(`--key ${KEY_PLACEHOLDER}`)

  fireEvent.click(screen.getByRole('button', { name: 'Generate key' }))
  await act(async () => {})
  expect(sessionLine()).toContain(`--key ${MASKED}`)
  expect(sessionLine()).not.toContain(RAW_KEY)
  expect(sessionLine()).not.toContain(KEY_PLACEHOLDER)
  const copied = copySessionLine()
  expect(copied).toContain(`--key ${RAW_KEY}`)
  expect(copied).not.toContain('…')
})

it('the Add agent dialog carries the key it created', async () => {
  listedKeys = [{ id: 'k0', name: 'MCP key', label: 'laptop', readOnly: false, masked: 'mcp_live_cccc…', createdAt: new Date().toISOString(), lastUsed: null, expiresAt: null }]
  render(<AgentKeysPanel projectId="p1" />)
  await act(async () => {})
  fireEvent.click(screen.getByRole('button', { name: 'Add agent' }))
  await act(async () => {})
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'ci server' } })
  fireEvent.click(screen.getByText('Create key'))
  await act(async () => {})
  expect(sessionLine()).toContain(`--key ${MASKED}`)
  expect(sessionLine()).not.toContain(RAW_KEY)
  expect(sessionLine()).not.toContain(KEY_PLACEHOLDER)
  const copied = copySessionLine()
  expect(copied).toContain(`--key ${RAW_KEY}`)
  expect(copied).not.toContain('…')
})

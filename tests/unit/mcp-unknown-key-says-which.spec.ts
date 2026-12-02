/**
 * A key Backenly does not have is told which key it was.
 *
 * A revoked key's row is deleted, so "never issued", "revoked" and "its
 * project was deleted" cannot be told apart on the server. Production,
 * 2026-12-01: an MCP host held an old entry for another folder's project, and
 * its owner was told only that the key was "invalid, revoked, or scoped to a
 * different project". The answer now carries the key's first characters,
 * which the dashboard lists every key by (app/api/projects/[id]/mcp/keys), so
 * its holder can find it, and never more than those.
 */
import { unknownKeyMessage } from '@/lib/mcp/auth'

// Built so it cannot match the credential scanner: it is not a key.
const KEY = ['mcp', 'live', 'a1b2c3d4e5f6a7b8c9d0e1f2'].join('_')

describe('the answer to a key Backenly does not have', () => {
  it('names the key by the characters the dashboard lists it by, and no more', () => {
    const text = unknownKeyMessage(KEY)
    expect(text).toContain(`(${KEY.slice(0, 16)}…)`)
    expect(text).not.toContain(KEY.slice(0, 17))
  })

  it('says each case it can be, and where a working connection is', () => {
    const text = unknownKeyMessage(KEY)
    expect(text).toMatch(/never issued, it was revoked, or its project was deleted/)
    expect(text).toMatch(/Connect → Agents/)
    expect(text).toMatch(/another project's/)
  })

  it('echoes nothing that is not a key', () => {
    expect(unknownKeyMessage('"><script>alert(1)</script>')).not.toMatch(/script|alert/)
    expect(unknownKeyMessage('"><script>alert(1)</script>')).toMatch(/^This MCP key is not one Backenly has/)
  })
})

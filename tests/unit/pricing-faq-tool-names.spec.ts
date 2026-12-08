/**
 * The Pricing questions name MCP tools as examples. An agent connected today is
 * offered the advertised catalog (lib/mcp/catalog.ts), and older names stay
 * callable only for clients pinned to an old package. A tool an answer names
 * must therefore be one an agent is offered, or the reader looks for a tool
 * their agent does not have (production audit 2026-12-05, item W9).
 *
 * Words that are not tools at all (pg_dump) are left alone: only a name the
 * catalog can still dispatch is checked.
 */
import { catalogByName, isAdvertised } from '@/lib/mcp/catalog'
import { PRICING_FAQ, USAGE_FAQ } from '@/app/pricing/data'

const SNAKE_CASE = /\b[a-z]+(?:_[a-z]+)+\b/g

describe('the Pricing questions name only tools agents are offered', () => {
  const dispatchable = catalogByName()

  it.each([...PRICING_FAQ, USAGE_FAQ].map((f) => [f.q, f.a] as const))('%s', (_q, answer) => {
    const named = Array.from(new Set(answer.match(SNAKE_CASE) ?? []))
    const notOffered = named.filter((name) => dispatchable.has(name) && !isAdvertised(name))
    expect(notOffered).toEqual([])
  })
})

/**
 * Custom domains are not served yet. Domain routing resolves no hostname to a
 * project (lib/middleware/domainRouting.ts, resolveProjectFromHost), nothing
 * calls lib/domains getDomainByHostname, no console page sets a domain, and the
 * agent docs say so ("Custom domains have no console setting yet"). Until they
 * work, no page may sell them (production audit 2026-12-05, item W2).
 */
import { comparisonGroups, plansFor } from '@/app/pricing/data'
import { ATLAS, FEATURES } from '@/app/features/data'

const CUSTOM_DOMAIN = /custom domain/i

describe('no page sells custom domains while nothing serves one', () => {
  it.each([true, false])('Pricing plans and comparison (usage pricing published: %s)', (published) => {
    const items = plansFor(published).flatMap((p) => p.items.map((i) => i.text))
    const rows = comparisonGroups(published).flatMap((g) => g.rows.map((r) => r.label))
    expect([...items, ...rows].filter((t) => CUSTOM_DOMAIN.test(t))).toEqual([])
  })

  it('the features overview lists no custom domain capability', () => {
    const named = ATLAS.flatMap((g) => [g.lede, ...g.items.map((i) => i.name)])
    expect(named.filter((t) => CUSTOM_DOMAIN.test(t))).toEqual([])
  })

  it('no feature page answers that custom domains are available', () => {
    expect(JSON.stringify(FEATURES)).not.toMatch(/custom domains are available/i)
  })
})

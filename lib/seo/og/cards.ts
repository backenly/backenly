/**
 * What each page's share card says: a kicker naming the kind of page, the
 * page's own title, and one line under it. Every word comes from the data the
 * page itself renders, so a card cannot drift from its page.
 *
 * The card is drawn by lib/seo/og/card.tsx and served by the `opengraph-image`
 * route in each page's segment. tests/unit/share-cards.spec.ts checks that
 * every page lib/seo/og/paths.ts gives a card has one here, with its page's
 * title.
 */

import { AGENTS, AGENT_SLUGS, type AgentSlug } from '@/app/agents/data'
import { COMPARISONS } from '@/app/comparisons/data'
import { DOCS_BY_SLUG, DOC_SLUGS, type DocSlug } from '@/app/docs/content'
import { FEATURES } from '@/app/features/data'
import * as bestBackend from '@/app/guides/best-backend-for-claude-code/content'
import * as rollback from '@/app/guides/roll-back-ai-agent-database-changes/content'
import * as safeChanges from '@/app/guides/safe-ai-database-changes/content'

export type OgCard = {
  /** The kind of page, in sentence case: Guide, Comparison, Agent setup, Feature, Docs. */
  kicker: string
  title: string
  /** One sentence under the title, clipped on the card if it runs long. */
  line?: string
}

const GUIDES: Record<string, OgCard> = Object.fromEntries(
  [bestBackend, rollback, safeChanges].map((g) => [g.GUIDE_PATH, { kicker: 'Guide', title: g.TITLE, line: g.DESCRIPTION }]),
)

/** The card for `path`, or null for a page that shares the site card. */
export function ogCardFor(path: string): OgCard | null {
  if (path in GUIDES) return GUIDES[path]

  const [, section, slug, ...rest] = path.split('/')
  if (!slug || rest.length > 0) return null

  if (section === 'comparisons') {
    const c = COMPARISONS[slug]
    return c ? { kicker: 'Comparison', title: c.headline, line: c.positioning } : null
  }
  if (section === 'agents') {
    if (!(AGENT_SLUGS as readonly string[]).includes(slug)) return null
    const a = AGENTS[slug as AgentSlug]
    return { kicker: 'Agent setup', title: a.title, line: a.lede }
  }
  if (section === 'features') {
    const f = FEATURES[slug]
    return f ? { kicker: 'Feature', title: f.headline, line: f.subheadline } : null
  }
  if (section === 'docs') {
    if (!(DOC_SLUGS as readonly string[]).includes(slug)) return null
    const d = DOCS_BY_SLUG[slug as DocSlug]
    return { kicker: 'Docs', title: d.title, line: d.purpose }
  }
  return null
}

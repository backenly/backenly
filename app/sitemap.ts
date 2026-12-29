import { MetadataRoute } from 'next'
import { COMPARISON_SLUGS } from './comparisons/data'
import { DOC_SLUGS, DOCS_UPDATED } from './docs/content'
import { EFFECTIVE_DATE as PRIVACY_EFFECTIVE_DATE } from './privacy/data'
import { absoluteUrl } from '@/lib/seo/metadata'
import { FEATURE_SLUGS } from './features/data'
import * as safeChangesGuide from './guides/safe-ai-database-changes/content'
import * as bestBackendGuide from './guides/best-backend-for-claude-code/content'
import * as rollbackGuide from './guides/roll-back-ai-agent-database-changes/content'
import { AGENT_SLUGS, AGENTS_UPDATED } from './agents/data'
import { CHANGELOG_UPDATED } from './changelog/entries'
import * as migrationGuide from './migrate/content'
import { migrationPublished } from '@/components/migrate/flag'

/**
 * Every indexable page, and when its content last changed where that is known.
 *
 * `lastModified` is set only from a date the content itself records. It used
 * to be the build time on every URL, which says every page changed on every
 * deploy; search engines learn to ignore a lastmod that is always "now", and
 * then ignore it for the pages that really did change. `changeFrequency` and
 * `priority` are gone: Google and Bing both ignore them.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  const page = (path: string, lastModified?: string | Date) => ({
    url: absoluteUrl(path),
    ...(lastModified ? { lastModified } : {}),
  })

  // ── Core marketing pages ───────────────────────────────────────────────────
  const core: MetadataRoute.Sitemap = [
    page('/'),
    page('/pricing'),
    page('/mcp'),
    // Served by the Backenly Cloud overlay, like the site this sitemap describes.
    page('/startups'),
    page('/alternatives'),
    page('/contact'),
    page('/terms'),
    page('/privacy', new Date(`${PRIVACY_EFFECTIVE_DATE} UTC`)),
    page('/refund-policy'),
    page('/changelog', CHANGELOG_UPDATED),
  ]

  // ── Features ───────────────────────────────────────────────────────────────
  const features: MetadataRoute.Sitemap = [page('/features'), ...FEATURE_SLUGS.map((slug) => page(`/features/${slug}`))]

  // ── Comparisons ───────────────────────────────────────────────────────────
  //
  // Derived from the comparison data rather than hand-listed. The two used to be
  // separate lists of the same four slugs with nothing tying them together,
  // which is how a live page goes missing from the sitemap, or a retired one
  // stays in it. verify-content-integrity.ts asserts the parity that this
  // derivation makes true by construction.
  const comparisons: MetadataRoute.Sitemap = [
    page('/comparisons'),
    ...COMPARISON_SLUGS.map((slug) => page(`/comparisons/${slug}`)),
  ]

  // ── Docs ──────────────────────────────────────────────────────────────────
  //
  // Derived from the docs content, like comparisons above, so a section page
  // can never be live and missing from here, or retired and still listed.
  // /docs itself is not listed: it has no page since 2026-10-15 and redirects
  // to the first section (next.config.js).
  const docs: MetadataRoute.Sitemap = DOC_SLUGS.map((slug) => page(`/docs/${slug}`, DOCS_UPDATED.iso))

  // ── Guides ────────────────────────────────────────────────────────────────
  //
  // Each guide is dated from the last real edit its own content records. The
  // migration guide is listed only where the build publishes it, like its link
  // in the menu: anywhere else /migrate answers 404.
  const guides: MetadataRoute.Sitemap = [
    safeChangesGuide,
    bestBackendGuide,
    rollbackGuide,
    ...(migrationPublished() ? [migrationGuide] : []),
  ].map((guide) => page(guide.GUIDE_PATH, guide.GUIDE_UPDATED))

  // ── Agents ────────────────────────────────────────────────────────────────
  //
  // One page per coding agent (app/agents). There is no /agents index.
  const agents: MetadataRoute.Sitemap = AGENT_SLUGS.map((slug) => page(`/agents/${slug}`, AGENTS_UPDATED))

  return [...core, ...features, ...comparisons, ...docs, ...guides, ...agents]
}

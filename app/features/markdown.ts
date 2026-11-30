import { absolute, blocks, bullets, faq, heading, link, type CopyMeta } from '@/lib/seo/markdown/format'
import { ATLAS, FEATURE_FIGURES, FEATURE_PAGE_LABELS, FEATURES, FEATURES_INDEX } from './data'

/**
 * The Markdown copies of /features and /features/<slug>, from ./data.ts.
 *
 * Only what the pages render. The long-form fields (what / how / why /
 * inPractice) were taken off the pages on 2026-11-15 and are left out here
 * too, so an agent reads the copy a visitor reads.
 */

export function featuresIndexMarkdown(meta: CopyMeta): { meta: CopyMeta; body: string } {
  const body = blocks(
    heading(1, FEATURES_INDEX.title),
    FEATURES_INDEX.lede,
    ...ATLAS.map((group) =>
      blocks(
        heading(2, group.title),
        absolute(group.lede),
        bullets(group.items.map((item) => (item.plan ? `${item.name} (${item.plan} plan)` : item.name))),
        group.deepDive && link(group.deepDive.label, `/features/${group.deepDive.slug}.md`),
      ),
    ),
  )
  return { meta, body }
}

export function featureMarkdown(slug: string): { meta: CopyMeta; body: string } | null {
  const f = FEATURES[slug]
  if (!f) return null
  const figure = FEATURE_FIGURES[f.slug]
  const related = f.relatedFeatures.map((s) => FEATURES[s]).filter(Boolean)

  const body = blocks(
    heading(1, f.headline),
    absolute(f.subheadline),
    heading(2, figure?.title ?? FEATURE_PAGE_LABELS.whatYouGet),
    figure && absolute(figure.body),
    ...f.details.map((detail) => blocks(heading(3, detail.title), absolute(detail.body))),
    faq(f.faq, FEATURE_PAGE_LABELS.faq),
    related.length > 0 &&
      blocks(heading(2, FEATURE_PAGE_LABELS.related), bullets(related.map((r) => link(r.name, `/features/${r.slug}.md`)))),
  )

  // The page's <title>: its metaTitle under the layout's " | Backenly" template.
  return { meta: { title: `${f.metaTitle} | Backenly`, description: f.metaDescription, path: `/features/${f.slug}` }, body }
}

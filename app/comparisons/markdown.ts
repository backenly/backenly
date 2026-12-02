import { absolute, blocks, bullets, faq, heading, link, table, type CopyMeta } from '@/lib/seo/markdown/format'
import { COMPARISON_LABELS as L, COMPARISON_LIST, COMPARISONS, COMPARISONS_INDEX } from './data'

/** The Markdown copies of /comparisons and /comparisons/<slug>, from ./data.ts. */

export function comparisonsIndexMarkdown(meta: CopyMeta): { meta: CopyMeta; body: string } {
  const body = blocks(
    heading(1, COMPARISONS_INDEX.title),
    COMPARISONS_INDEX.lede,
    heading(2, COMPARISONS_INDEX.pickTitle),
    COMPARISONS_INDEX.pickBody,
    ...COMPARISON_LIST.map((c) =>
      blocks(heading(3, link(c.headline, `/comparisons/${c.slug}.md`)), absolute(c.positioning), c.category),
    ),
    blocks(
      heading(3, link(COMPARISONS_INDEX.guide.title, `${COMPARISONS_INDEX.guide.href}.md`)),
      COMPARISONS_INDEX.guide.body,
      COMPARISONS_INDEX.guide.note,
    ),
  )
  return { meta, body }
}

export function comparisonMarkdown(slug: string): { meta: CopyMeta; body: string } | null {
  const c = COMPARISONS[slug]
  if (!c) return null
  const name = c.nameInSentence ?? c.competitor

  const body = blocks(
    heading(1, c.headline),
    absolute(c.intro),
    ...c.architecture.map((point) => blocks(heading(3, point.heading), absolute(point.body))),
    heading(2, L.sideBySide),
    L.sideBySideLede,
    table(
      ['', c.competitor, 'Backenly', 'In practice'],
      c.table.map((row) => [row.aspect, row.competitor, row.backenly, row.practical]),
    ),
    c.facts.length > 0 &&
      blocks(
        `${L.sources(c.competitor)}:`,
        bullets(c.facts.map((fact) => `${fact.claim} ${fact.source} (read ${fact.verifiedOn})`)),
      ),
    heading(2, L.pick),
    absolute(c.summary),
    heading(3, L.chooseCompetitor(name)),
    bullets(c.chooseCompetitorWhen),
    heading(3, L.chooseBackenly),
    bullets(c.chooseBackenlyWhen),
    c.migration &&
      blocks(
        heading(2, c.migration.heading),
        absolute(c.migration.body),
        c.migration.carries && blocks(heading(3, L.carries), bullets(c.migration.carries)),
        heading(3, L.limits),
        bullets(c.migration.limits),
        c.migration.link && link(c.migration.link.label, c.migration.link.href),
      ),
    faq(c.faq, L.faq),
  )

  return {
    meta: { title: c.metaTitle, description: c.metaDescription, path: `/comparisons/${c.slug}` },
    body,
  }
}

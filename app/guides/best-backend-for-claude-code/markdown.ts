import { absolute, blocks, heading, link, runIn, table, type CopyMeta } from '@/lib/seo/markdown/format'
import { guideDate } from '@/components/site/guide'
import {
  ACCESSED,
  ALTERNATIVES,
  CLIENT_PROMPT_AFTER,
  COMPARISON,
  CRITERIA,
  DESCRIPTION,
  GUIDE_PATH,
  GUIDE_UPDATED,
  HEADINGS,
  INTROS,
  META_NOTES,
  NOTES,
  OPTIONS,
  PRICES_NOTE,
  PRODUCTION_ADVICE_LEAD,
  READ_NEXT,
  SUMMARY,
  TITLE,
  TOC,
  isBackenlySource,
  method,
  sourceLabel,
  type Claim,
  type CriterionId,
  type GroupId,
  type SectionId,
} from './content'

/**
 * The Markdown copy of the guide, from ./content.ts, in the page's order: each
 * criterion as a table of what every backend documents and the pages its row
 * restates, the vendors' own advice, and when to pick something else.
 */

const title = (id: SectionId) => HEADINGS[id] ?? TOC.find((t) => t.id === id)!.label

/** Claims as prose, as the page sets them: a claim about another product is followed by the page it restates. */
function cited(claims: readonly Claim[]): string {
  return claims
    .map((c) => {
      if (isBackenlySource(c.source)) return c.text
      const ends = c.text.endsWith('.')
      return `${ends ? c.text.slice(0, -1) : c.text} (${link(sourceLabel(c.source), c.source)})${ends ? '.' : ''}`
    })
    .join(' ')
}

/** One criterion: its question, and a row per backend with what it documents and the pages that row restates. */
function criterion(id: CriterionId): string {
  const c = CRITERIA.find((x) => x.id === id)!
  return blocks(
    heading(3, c.title),
    table(
      ['Backend', 'What it documents', 'Sources'],
      OPTIONS.map((option) => {
        const claims = COMPARISON[option.id][id]
        const sources = [...new Set(claims.map((x) => x.source))].map((url) => link(sourceLabel(url), url)).join(', ')
        return [option.name, claims.map((x) => x.text).join(' '), sources]
      }),
    ),
  )
}

const criteriaIn = (group: GroupId) => CRITERIA.filter((c) => c.group === group).map((c) => c.id)

export function bestBackendGuideMarkdown(): { meta: CopyMeta; body: string } {
  const body = blocks(
    heading(1, TITLE),
    absolute(SUMMARY),
    [`Updated ${guideDate(GUIDE_UPDATED)}`, ...META_NOTES].join(' · '),
    heading(2, title('criteria')),
    absolute(INTROS.criteria),
    CRITERIA.map((c) => `- ${runIn(c.title)} ${c.why}`).join('\n'),
    heading(2, title('agent')),
    absolute(INTROS.agent),
    ...criteriaIn('agent').map(criterion),
    `${PRODUCTION_ADVICE_LEAD} ${cited(NOTES.readOnly!)}`,
    heading(2, title('changes')),
    absolute(INTROS.changes),
    ...criteriaIn('changes').flatMap((id) =>
      id === 'destructive' ? [criterion(id), `${cited(NOTES.destructive!)} ${CLIENT_PROMPT_AFTER}`] : [criterion(id)],
    ),
    heading(2, title('running')),
    absolute(INTROS.running),
    ...criteriaIn('running').map(criterion),
    heading(2, title('platform')),
    absolute(INTROS.platform),
    ...criteriaIn('platform').map(criterion),
    PRICES_NOTE,
    heading(2, title('other')),
    absolute(INTROS.other),
    ALTERNATIVES.map((a) => `- ${runIn(a.when)} ${cited(a.claims)}`).join('\n'),
    heading(2, title('method')),
    ...method(guideDate(ACCESSED)).map(absolute),
    heading(2, title('next')),
    READ_NEXT.map((item) => `- ${link(item.title, item.href)}: ${item.body}`).join('\n'),
  )

  return {
    // The page's <title>: TITLE under the layout's " | Backenly" template.
    meta: { title: `${TITLE} | Backenly`, description: DESCRIPTION, path: GUIDE_PATH, updated: GUIDE_UPDATED },
    body,
  }
}

import { absolute, blocks, bullets, heading, link, steps, table, type CopyMeta } from '@/lib/seo/markdown/format'
import { guideDate } from '@/components/site/guide'
import {
  AUTHORITIES,
  CASE,
  CHANGE_STEPS,
  CHECKPOINTS,
  CHECKPOINTS_INTRO,
  DESCRIPTION,
  GUIDE_PATH,
  GUIDE_UPDATED,
  HEADINGS,
  IMPACT_CASES,
  LADDER_RUN,
  META_NOTE,
  NOT_AUTOMATED,
  PATH_INTRO,
  READER_HASHES,
  READ_NEXT,
  RECOVERY_SAFETY,
  SAFE_TO_REVERSE,
  SUMMARY,
  TITLE,
  TOC,
  WHO_INTRO,
  WHO_SOURCE,
  type SectionId,
} from './content'

/** The Markdown copy of the guide, from ./content.ts, in the page's order and with its sources. */

const title = (id: SectionId) => HEADINGS[id] ?? TOC.find((t) => t.id === id)!.label

const ticked = (text: string) => `\`${text}\``

export function safeChangesGuideMarkdown(): { meta: CopyMeta; body: string } {
  const body = blocks(
    heading(1, TITLE),
    absolute(SUMMARY),
    `Updated ${guideDate(GUIDE_UPDATED)} · ${META_NOTE}`,
    heading(2, title('who')),
    absolute(WHO_INTRO),
    table(['Who', 'May', 'May not'], AUTHORITIES.map((a) => [a.who, a.may, a.mayNot || '—'])),
    absolute(WHO_SOURCE),
    heading(2, title('path')),
    absolute(PATH_INTRO),
    steps(CHANGE_STEPS),
    heading(2, title('checkpoints')),
    absolute(CHECKPOINTS_INTRO),
    table(['Risk', 'For example', 'What is kept'], CHECKPOINTS.map((c) => [c.risk, c.example, c.protection])),
    heading(2, title('undo')),
    absolute(SAFE_TO_REVERSE.before),
    bullets(IMPACT_CASES),
    absolute(SAFE_TO_REVERSE.after),
    table(['Plan', 'Meaning', 'Who may run it'], RECOVERY_SAFETY.map((r) => [ticked(r.safety), r.meaning, r.who])),
    absolute(SAFE_TO_REVERSE.automatic),
    heading(2, title('case')),
    absolute(CASE.intro),
    table(['Step', 'Recorded outcome'], LADDER_RUN.map((r) => [ticked(r.rung), r.outcome])),
    heading(3, CASE.hashesHeading),
    absolute(CASE.hashesIntro),
    table(['Point', 'Code hash', 'Reads'], READER_HASHES.map((r) => [r.point, ticked(r.hash), ticked(r.reads)])),
    heading(3, CASE.provedHeading),
    ...CASE.proved.map(absolute),
    absolute(CASE.record),
    heading(3, CASE.todayHeading),
    ...CASE.today.map(absolute),
    heading(2, title('limits')),
    bullets(NOT_AUTOMATED),
    heading(2, title('next')),
    READ_NEXT.map((item) => `- ${link(item.title, item.href)}: ${item.body}`).join('\n'),
  )

  return {
    // The page's <title>: TITLE under the layout's " | Backenly" template.
    meta: { title: `${TITLE} | Backenly`, description: DESCRIPTION, path: GUIDE_PATH, updated: GUIDE_UPDATED },
    body,
  }
}

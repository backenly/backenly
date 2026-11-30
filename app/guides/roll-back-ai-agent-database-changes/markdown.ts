import { absolute, blocks, heading, link, runIn, steps, table, type CopyMeta } from '@/lib/seo/markdown/format'
import { guideDate } from '@/components/site/guide'
import {
  BEFORE,
  DATA_BACKENLY,
  DATA_GENERAL,
  DATA_METHODS,
  DESCRIPTION,
  FIRST_INTRO,
  GUIDE_PATH,
  GUIDE_UPDATED,
  HEADINGS,
  KINDS,
  LIMITS,
  META_NOTE,
  READ_NEXT,
  SCHEMA_GENERAL,
  SCHEMA_NOTES,
  SCHEMA_STEPS,
  SELECTIVE_HEADING,
  SELECTIVE_INTRO,
  SELECTIVE_STEPS,
  SNAPSHOT_FACTS,
  SOURCES,
  SUMMARY,
  TITLE,
  TOC,
  type SectionId,
} from './content'

/** The Markdown copy of the guide, from ./content.ts, in the page's order and with its sources. */

const title = (id: SectionId) => HEADINGS[id] ?? TOC.find((t) => t.id === id)!.label

const titled = (items: readonly { title: string; body: string }[]) =>
  items.map((item) => `- ${runIn(item.title)} ${absolute(item.body)}`).join('\n')

const list = (items: readonly string[]) => items.map((item) => `- ${absolute(item)}`).join('\n')

const sources = (...entries: [label: string, url: string][]) =>
  `Source: ${entries.map(([label, url]) => link(label, url)).join(', ')}`

export function rollbackGuideMarkdown(): { meta: CopyMeta; body: string } {
  const body = blocks(
    heading(1, TITLE),
    absolute(SUMMARY),
    `Updated ${guideDate(GUIDE_UPDATED)} · ${META_NOTE}`,
    heading(2, title('first')),
    absolute(FIRST_INTRO),
    table(KINDS.columns, KINDS.rows),
    sources(['lib/changes/resources/core.ts', SOURCES.history], ['lib/mcp/runtime-db.ts', SOURCES.rowTools]),
    heading(2, title('schema')),
    ...SCHEMA_GENERAL.map(absolute),
    steps(SCHEMA_STEPS),
    list(SCHEMA_NOTES),
    sources(['the agent docs for deploy', SOURCES.restoreDocs], ['docs/CHANGE_RECOVERY.md', SOURCES.recoveryDesign]),
    heading(2, title('data')),
    absolute(DATA_GENERAL),
    titled(DATA_METHODS),
    absolute(DATA_BACKENLY),
    list(SNAPSHOT_FACTS),
    heading(3, SELECTIVE_HEADING),
    absolute(SELECTIVE_INTRO),
    steps(SELECTIVE_STEPS),
    sources(
      ['lib/mcp/runtime-db.ts', SOURCES.rowTools],
      ['lib/services/workspace-backup.ts', SOURCES.snapshots],
      ['components/database/DatabaseSnapshots.tsx', SOURCES.snapshotPanel],
    ),
    heading(2, title('before')),
    titled(BEFORE),
    heading(2, title('limits')),
    list(LIMITS),
    heading(2, title('next')),
    READ_NEXT.map((item) => `- ${link(item.title, item.href)}: ${item.body}`).join('\n'),
  )

  return {
    // The page's <title>: TITLE under the layout's " | Backenly" template.
    meta: { title: `${TITLE} | Backenly`, description: DESCRIPTION, path: GUIDE_PATH, updated: GUIDE_UPDATED },
    body,
  }
}

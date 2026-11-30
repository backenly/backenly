import { blocks, bullets, heading, type CopyMeta } from '@/lib/seo/markdown/format'
import { CHANGELOG, CHANGELOG_PAGE, monthName, type ChangelogEntry } from './entries'

/** The Markdown copy of /changelog, from ./entries.ts, newest first like the page. */

const REPO = 'https://github.com/backenly/backenly'

function entryMarkdown(entry: ChangelogEntry): string {
  const prs = entry.prs?.length ? ` (${entry.prs.map((n) => `[#${n}](${REPO}/pull/${n})`).join(', ')})` : ''
  const title = /[.!?]$/.test(entry.title) ? entry.title : `${entry.title}.`
  return `- **${entry.date} · ${entry.kind} · ${entry.area}: ${title}** ${entry.body}${prs}`
}

export function changelogMarkdown(meta: CopyMeta): { meta: CopyMeta; body: string } {
  const body = blocks(
    heading(1, CHANGELOG_PAGE.title),
    CHANGELOG_PAGE.lede,
    `RSS: https://backenly.com/changelog/rss.xml`,
    ...CHANGELOG.map(({ month, entries, also }) =>
      blocks(
        heading(2, monthName(month)),
        entries.map(entryMarkdown).join('\n'),
        also && also.length > 0 && blocks(heading(3, CHANGELOG_PAGE.also), bullets(also)),
      ),
    ),
  )
  return { meta, body }
}

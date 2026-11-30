import { absolute, blocks, bullets, code, heading, link, steps, type CopyMeta } from '@/lib/seo/markdown/format'
import { consolePath, DOC_GROUPS, DOC_HEADINGS, DOC_SECTIONS, DOCS_BY_SLUG, DOCS_UPDATED, type DocSection } from './content'

/**
 * The Markdown copy of a docs page (/docs/<slug>.md): the page's own content,
 * in the page's order, from ./content.ts.
 */

const label = (id: (typeof DOC_HEADINGS)[number]['id']) => DOC_HEADINGS.find((h) => h.id === id)!.label

export function docMarkdown(slug: string): { meta: CopyMeta; body: string } | null {
  const doc = (DOCS_BY_SLUG as Record<string, DocSection | undefined>)[slug]
  if (!doc) return null
  const index = DOC_SECTIONS.indexOf(doc)
  const previous = DOC_SECTIONS[index - 1]
  const next = DOC_SECTIONS[index + 1]
  const group = DOC_GROUPS.find((g) => g.id === doc.group)

  const body = blocks(
    heading(1, doc.title),
    absolute(doc.summary),
    `In the console: ${consolePath(doc)}${doc.tag ? ` (${doc.tag})` : ''} · ${group?.label ?? 'Docs'} · Updated ${DOCS_UPDATED.display}`,
    heading(2, label('why')),
    absolute(doc.why),
    doc.examples.length > 0 && blocks('For example:', bullets(doc.examples)),
    heading(2, label('how')),
    steps(doc.how),
    (doc.prompts.length > 0 || doc.code) &&
      blocks(
        heading(2, label('try')),
        doc.prompts.length > 0 && blocks('Ask your agent:', ...doc.prompts.map((p) => code('text', p))),
        doc.code && blocks(`${doc.code.label}:`, code(doc.code.language, doc.code.code)),
      ),
    heading(2, label('notes')),
    bullets(doc.notes),
    [
      previous && `Previous: ${link(previous.title, `/docs/${previous.slug}.md`)}`,
      next && `Next: ${link(next.title, `/docs/${next.slug}.md`)}`,
    ]
      .filter(Boolean)
      .join(' · '),
  )

  return {
    meta: { title: `${doc.metaTitle} | Backenly Docs`, description: doc.metaDescription, path: `/docs/${doc.slug}`, updated: DOCS_UPDATED.iso },
    body,
  }
}

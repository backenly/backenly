import { absolute, blocks, code, faq, heading, link, type CopyMeta } from '@/lib/seo/markdown/format'
import { CLAUDE_CODE, CONFIG_AGENTS, CURSOR, type AgentPageBase, type Cell, type ConfigAgentPage } from './data'

/** The Markdown copies of /agents/<slug>, from ./data.ts, in each page's order. */

function cellMarkdown(cell: Cell, language = ''): string {
  return blocks(heading(3, cell.title), absolute(cell.body), cell.code && code(language, cell.code))
}

/** What every agent page ends with: its questions, where to read next, and the close. */
function tail(page: AgentPageBase, faqTitle: string): string {
  return blocks(
    faq(page.faq, faqTitle),
    heading(2, 'Read next'),
    page.next.map((item) => `- ${link(item.title, item.href)}: ${absolute(item.body)}`).join('\n'),
    heading(2, page.close.title),
    absolute(page.close.lede),
  )
}

function claudeCode(): string {
  const p = CLAUDE_CODE
  return blocks(
    heading(1, p.title),
    absolute(p.lede),
    heading(2, p.headings.install),
    ...p.installs.map((install) => cellMarkdown(install, 'bash')),
    absolute(p.keyFree),
    heading(2, p.headings.conversation),
    blocks(heading(3, p.session.now.title), absolute(p.session.now.body), code('bash', p.session.now.code), absolute(p.session.now.note)),
    blocks(heading(3, p.session.next.title), absolute(p.session.next.body), 'Ask Claude Code:', code('text', p.session.next.prompt)),
    heading(2, p.headings.context),
    ...p.context.map((cell) => cellMarkdown(cell, 'bash')),
    heading(2, p.headings.access),
    ...p.access.map((cell) => cellMarkdown(cell)),
    tail(p, p.headings.faq),
  )
}

function cursor(): string {
  const p = CURSOR
  return blocks(
    heading(1, p.title),
    absolute(p.lede),
    heading(2, p.headings.config),
    ...p.configs.map((config) => blocks(heading(3, config.title), absolute(config.body), '`~/.cursor/mcp.json`:', code('json', config.code))),
    absolute(p.configNote),
    heading(2, p.headings.placement),
    ...p.placement.map((cell) => cellMarkdown(cell, 'json')),
    heading(2, p.headings.context),
    cellMarkdown(p.rules),
    blocks(heading(3, p.fallback.title), absolute(p.fallback.body), code('bash', p.fallback.code), absolute(p.fallback.note)),
    tail(p, p.headings.faq),
  )
}

/** Codex, Cline and Antigravity: the order app/agents/config-agent.tsx renders. */
function configAgent(p: ConfigAgentPage): string {
  return blocks(
    heading(1, p.title),
    absolute(p.lede),
    heading(2, p.headings.config),
    ...p.configs.map((config) =>
      blocks(heading(3, config.title), absolute(config.body), config.file && `\`${config.file}\`:`, code(config.language, config.code)),
    ),
    absolute(p.configNote),
    heading(2, p.headings.context),
    ...p.teach.map((cell) => cellMarkdown(cell)),
    blocks(heading(3, p.fallback.title), absolute(p.fallback.body), code('bash', p.fallback.code), absolute(p.fallback.note)),
    tail(p, p.headings.faq),
  )
}

const RENDER: Record<string, { page: AgentPageBase; body: () => string }> = {
  'claude-code': { page: CLAUDE_CODE, body: claudeCode },
  cursor: { page: CURSOR, body: cursor },
  ...Object.fromEntries(Object.values(CONFIG_AGENTS).map((p) => [p.slug, { page: p, body: () => configAgent(p) }])),
}

export function agentMarkdown(slug: string, updated: string): { meta: CopyMeta; body: string } | null {
  const entry = RENDER[slug]
  if (!entry) return null
  const { page } = entry
  return {
    // The page's <title>: its metaTitle under the layout's " | Backenly" template.
    meta: { title: `${page.metaTitle} | Backenly`, description: page.metaDescription, path: `/agents/${page.slug}`, updated },
    body: entry.body(),
  }
}

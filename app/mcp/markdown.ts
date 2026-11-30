import { absolute, blocks, code, faq, heading, link, steps, table, type CopyMeta } from '@/lib/seo/markdown/format'
import { APPROVAL_STEPS, FAQ, GATED_ACTIONS, INSTALLS, MCP_PAGE as P, TOOL_GROUPS } from './data'

/** The Markdown copy of /mcp, from ./data.ts, in the page's order. */

const names = (list: readonly string[]) => list.map((n) => `\`${n}\``).join(', ')

export function mcpMarkdown(meta: CopyMeta): { meta: CopyMeta; body: string } {
  const body = blocks(
    heading(1, P.title),
    P.lede,
    heading(2, P.install.title),
    P.install.lede,
    ...INSTALLS.map((install) =>
      blocks(heading(3, `${install.client}: ${install.title}`), absolute(install.note), code(install.language, install.code)),
    ),
    `${P.install.fallback}\`${P.install.fallbackCommand}\`.`,
    heading(2, P.tools.title),
    P.tools.lede,
    table(P.tools.columns, TOOL_GROUPS.map((group) => [group.title, names(group.tools), group.body])),
    heading(2, P.approvals.title),
    absolute(P.approvals.lede),
    heading(3, P.approvals.gated),
    GATED_ACTIONS.map((section) => `- **${section.tool}**: ${names(section.actions)}`).join('\n'),
    heading(3, P.approvals.steps),
    steps(APPROVAL_STEPS),
    heading(2, P.boundaries.title),
    ...P.boundaries.items.map((item) => blocks(heading(3, item.title), absolute(item.body))),
    faq(FAQ, P.faq.title),
    heading(2, 'Read next'),
    P.next.map((item) => `- ${link(item.title, item.href)}: ${item.body}`).join('\n'),
    heading(2, P.close.title),
    P.close.lede,
  )
  return { meta, body }
}

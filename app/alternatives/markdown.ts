import { absolute, blocks, faq, heading, link, runIn, type CopyMeta } from '@/lib/seo/markdown/format'
import { COMPARISON_LIST } from '../comparisons/data'
import { ALTERNATIVES_PAGE as P, CRITERIA, DO_NOT_SWITCH, FAQ, NOT_FOR, SWITCHING_COSTS } from './data'

/** The Markdown copy of /alternatives, from ./data.ts, in the page's order. */

const titled = (items: readonly { title: string; body: string }[]) =>
  items.map((item) => `- ${runIn(item.title)} ${absolute(item.body)}`).join('\n')

export function alternativesMarkdown(meta: CopyMeta): { meta: CopyMeta; body: string } {
  const body = blocks(
    heading(1, P.title),
    P.lede,
    heading(2, P.criteria.title),
    P.criteria.body,
    ...CRITERIA.map((c) => blocks(heading(3, c.question), absolute(c.why), `Backenly: ${absolute(c.backenly)}`)),
    heading(2, P.notFit.title),
    P.notFit.body,
    heading(3, P.notFit.notFor),
    titled(NOT_FOR),
    heading(3, P.notFit.doNotSwitch),
    titled(DO_NOT_SWITCH),
    heading(2, P.switching.title),
    P.switching.body,
    // ✓ for the one cheap part, as the page marks it; the rest stay your work.
    SWITCHING_COSTS.map((cost) => `- ${cost.cheap ? '✓ ' : ''}${runIn(cost.item)} ${absolute(cost.detail)}`).join('\n'),
    link(P.switching.link.label, `${P.switching.link.href}.md`),
    faq(FAQ, P.faq.title),
    heading(2, P.compare),
    COMPARISON_LIST.map((c) => `- ${link(c.headline, `/comparisons/${c.slug}.md`)} (${c.category})`).join('\n'),
  )
  return { meta, body }
}

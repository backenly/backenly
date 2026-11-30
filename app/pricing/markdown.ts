import { usagePricingPublished } from '@/lib/pricing/catalog'
import { absolute, blocks, faq, heading, runIn, table, type CopyMeta } from '@/lib/seo/markdown/format'
import { comparisonGroups, PRICING_PAGE, planPrice, plansFor, pricingFaq, type Cell } from './data'

/**
 * The Markdown copy of /pricing, from ./data.ts: the same plans, limits and
 * questions the page renders, under the same build's usage-pricing switch.
 */

function cellText(cell: Cell): string {
  if (cell === true) return 'Included'
  if (cell === false) return 'Not included'
  if (typeof cell === 'string') return cell
  return cell.then ? `${cell.value} (${cell.then})` : cell.value
}

export function pricingMarkdown(meta: CopyMeta): { meta: CopyMeta; body: string } {
  const published = usagePricingPublished()
  const plans = plansFor(published)
  const b = PRICING_PAGE.billing

  const body = blocks(
    heading(1, PRICING_PAGE.title),
    PRICING_PAGE.lede,
    heading(2, 'Plans'),
    ...plans.map((plan) => {
      const monthly = planPrice(plan.name, 'monthly')
      const yearly = planPrice(plan.name, 'yearly')
      const price = `${monthly.price}${monthly.unit ?? ''}`
      return blocks(
        heading(3, `${plan.name}: ${price}`),
        plan.name === 'Pro' ? `${monthly.note}. ${yearly.note}.` : `${monthly.note}.`.replace(/\.\.$/, '.'),
        plan.summary,
        `${plan.listTitle}:`,
        plan.items.map((item) => `- ${item.text}${item.note ? ` (${item.note})` : ''}`).join('\n'),
      )
    }),
    heading(2, b.title),
    b.body,
    [b.selfHealing, b.noSurprise(published), b.tools, b.selfHost].map((f) => `- ${runIn(f.title)} ${f.body}`).join('\n'),
    heading(2, PRICING_PAGE.compare.title),
    PRICING_PAGE.compare.lede(published),
    ...comparisonGroups(published).map((group) =>
      blocks(
        heading(3, group.title),
        table(
          ['', ...plans.map((p) => p.name)],
          group.rows.map((row) => [row.hint ? `${row.label} (${row.hint})` : row.label, ...row.cells.map(cellText)]),
        ),
      ),
    ),
    faq(pricingFaq(published).map((item) => ({ q: item.q, a: absolute(item.a) })), PRICING_PAGE.faq.title),
  )
  return { meta, body }
}

import { SITE_URL } from '@/lib/seo/metadata'
import { graph, softwareNode } from '@/lib/seo/schema'
import { pricingFaq } from './data'

/**
 * Structured data for /pricing: the product and its two priced plans (the home
 * page's node, same @id), the questions exactly as the page shows them, and the
 * page's place in the site. Rendered by ./layout.tsx; the page itself is a
 * client component and cannot.
 *
 * `published` must be the page's own switch (usagePricingPublished), so the
 * FAQPage never names a question the page does not show.
 */
export function pricingStructuredData(published: boolean) {
  const url = `${SITE_URL}/pricing`
  return graph(
    softwareNode,
    {
      '@type': 'FAQPage',
      '@id': `${url}#faq`,
      url,
      mainEntity: pricingFaq(published).map((item) => ({
        '@type': 'Question',
        name: item.q,
        acceptedAnswer: { '@type': 'Answer', text: item.a },
      })),
    },
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: SITE_URL },
        { '@type': 'ListItem', position: 2, name: 'Pricing', item: url },
      ],
    },
  )
}

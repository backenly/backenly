import { Metadata } from 'next'
import { JsonLd } from '@/components/site/kit'
import { usagePricingPublished } from '@/lib/pricing/catalog'
import { safeJsonLd } from '@/lib/security/safe-jsonld'
import { pageMetadata } from '@/lib/seo/metadata'
import { pricingStructuredData } from './structured-data'

export const metadata: Metadata = pageMetadata({
  title: 'Pricing: Free, Pro and Enterprise plans',
  description:
    'Start free with no credit card, upgrade to Pro at $25 a month, or ask about Enterprise. Every plan includes monitoring every minute. Self-hosting is free.',
  path: '/pricing',
  social: {
    title: 'Backenly Pricing: start free, scale when ready',
    description:
      'No credit card required. One permanent free project. Pro at $25/month when your product grows, and Enterprise for custom limits, SSO and an SLA.',
  },
})

/** The page is a client component, so its structured data is rendered here. */
export default function PricingLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <JsonLd json={safeJsonLd(pricingStructuredData(usagePricingPublished()))} />
      {children}
    </>
  )
}

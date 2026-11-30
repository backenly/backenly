import { OG_CONTENT_TYPE, OG_SIZE, renderOgCard } from '@/lib/seo/og/card'
import { COMPARISON_SLUGS } from '../data'

/** Each page’s share card (lib/seo/og/card.tsx). */
export const alt = 'A Backenly comparison card, titled with the two products it compares'
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

/** Every card is drawn at build, like the pages, so none is drawn at request time. */
export function generateStaticParams() {
  return COMPARISON_SLUGS.map((slug) => ({ slug }))
}

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  return renderOgCard(`/comparisons/${slug}`)
}

import { OG_CONTENT_TYPE, OG_SIZE, renderOgCard } from '@/lib/seo/og/card'
import { FEATURE_SLUGS } from '../data'

/** Each page’s share card (lib/seo/og/card.tsx). */
export const alt = 'A Backenly feature card, titled with what the feature does'
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

/** Every card is drawn at build, like the pages, so none is drawn at request time. */
export function generateStaticParams() {
  return FEATURE_SLUGS.map((slug) => ({ slug }))
}

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  return renderOgCard(`/features/${slug}`)
}

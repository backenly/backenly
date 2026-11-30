import { OG_CONTENT_TYPE, OG_SIZE, renderOgCard } from '@/lib/seo/og/card'
import { DOC_SLUGS } from '../content'

/** Each page’s share card (lib/seo/og/card.tsx). */
export const alt = 'A Backenly docs card, titled with the section it covers'
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

/** Every card is drawn at build, like the pages, so none is drawn at request time. */
export function generateStaticParams() {
  return DOC_SLUGS.map((slug) => ({ slug }))
}

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  return renderOgCard(`/docs/${slug}`)
}

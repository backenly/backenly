import { OG_CONTENT_TYPE, OG_SIZE, renderOgCard } from '@/lib/seo/og/card'
import { GUIDE_PATH, TITLE } from './content'

/** The guide’s share card (lib/seo/og/card.tsx), drawn from its own title and description. */
export const alt = TITLE
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

export default function Image() {
  return renderOgCard(GUIDE_PATH)
}

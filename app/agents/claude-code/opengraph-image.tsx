import { OG_CONTENT_TYPE, OG_SIZE, renderOgCard } from '@/lib/seo/og/card'
import { AGENTS } from '../data'

/** The page’s share card (lib/seo/og/card.tsx), drawn from its own title and lede. */
export const alt = AGENTS['claude-code'].title
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

export default function Image() {
  return renderOgCard('/agents/claude-code')
}

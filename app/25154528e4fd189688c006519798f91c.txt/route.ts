import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import { INDEXNOW_KEY } from '@/lib/seo/indexnow'

/**
 * The IndexNow key file (lib/seo/indexnow.ts): the key, alone, as plain text.
 * A search engine fetches it to confirm a submission came from backenly.com.
 *
 * Backenly Cloud only. A self-hosted install is someone else's host, and
 * serving Backenly's key there would let submissions name it.
 */
export const dynamic = 'force-static'

export function GET() {
  if (!CLOUD_CONTROL_PLANE) return new Response('Not found\n', { status: 404 })
  return new Response(INDEXNOW_KEY, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}

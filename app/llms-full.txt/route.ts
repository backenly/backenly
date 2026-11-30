import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import { DOC_SECTIONS } from '@/app/docs/content'
import { docMarkdown } from '@/app/docs/markdown'
import { AGENT_DOC_TOPICS, agentDocPublicPath } from '@/lib/mcp/agent-docs'
import { readPublicDoc } from '@/lib/mcp/public-docs'

/**
 * /llms-full.txt: llms.txt and every document it indexes, in one file.
 *
 * llms.txt is an index an agent follows topic by topic. Some readers cannot
 * follow links (a model given one URL, a crawler building a corpus), and the
 * llms.txt convention names this file for them; Supabase and Appwrite both
 * publish one. Built from the same files fetch_docs serves, so nothing here
 * can disagree with them. On Backenly Cloud the console docs (/docs) follow,
 * from the data their pages render.
 *
 * Static: rebuilt with the site, which is when its sources change.
 */
export const dynamic = 'force-static'

const RULE = '\n\n---\n\n'

export async function GET() {
  const index = await readPublicDoc('llms.txt')
  const topics = await Promise.all(AGENT_DOC_TOPICS.map((t) => readPublicDoc(agentDocPublicPath(t.id))))
  const consoleDocs = CLOUD_CONTROL_PLANE
    ? DOC_SECTIONS.map((d) => docMarkdown(d.slug)?.body).filter((b): b is string => Boolean(b))
    : []

  const header = [
    '# Backenly: the full agent docs',
    '',
    `> llms.txt, then each of its ${AGENT_DOC_TOPICS.length} topics${consoleDocs.length ? `, then the ${consoleDocs.length} console docs` : ''}, in one file. The index alone: https://backenly.com/llms.txt`,
  ].join('\n')

  const body = [header, index.trim(), ...topics.map((t) => t.trim()).filter(Boolean), ...consoleDocs].join(RULE) + '\n'
  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  })
}

import type { Metadata } from 'next'
import { CODEX as page } from '../data'
import { ConfigAgentView } from '../config-agent'
import { agentMetadata } from '../shared'

/** /agents/codex: the content is app/agents/data.ts, the layout app/agents/config-agent.tsx. */
export const metadata: Metadata = agentMetadata(page)

export default function AgentSetupPage() {
  return <ConfigAgentView page={page} />
}

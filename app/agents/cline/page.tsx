import type { Metadata } from 'next'
import { CLINE as page } from '../data'
import { ConfigAgentView } from '../config-agent'
import { agentMetadata } from '../shared'

/** /agents/cline: the content is app/agents/data.ts, the layout app/agents/config-agent.tsx. */
export const metadata: Metadata = agentMetadata(page)

export default function AgentSetupPage() {
  return <ConfigAgentView page={page} />
}

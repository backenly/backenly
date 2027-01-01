/**
 * Where a person goes once their first project exists: into it, or back to
 * the agent that was signing in when it turned out there was no project to
 * connect it to (app/mcp/authorize sends them here with `?next=`).
 *
 * Only that one screen is followed. `next` is in the address, so anything
 * else in it is ignored rather than trusted.
 */

import { returnPathFrom } from '@/lib/auth/return-path'

/** The consent screen's own path. */
const CONSENT = '/mcp/authorize?req='

export function agentSignInPath(raw: string | null | undefined): string | null {
  const path = returnPathFrom(raw, '')
  return path.startsWith(CONSENT) ? path : null
}

export function afterCreatePath(projectId: string, search: string): string {
  return agentSignInPath(new URLSearchParams(search).get('next')) ?? `/app/projects/${projectId}`
}

/** The link from the consent screen to making the project it needs. */
export function createProjectFirstPath(req: string): string {
  return `/app?${new URLSearchParams({ intro: 'create', next: `${CONSENT}${req}` })}`
}

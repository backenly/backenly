export const dynamic = 'force-dynamic'

/**
 * MCP OAuth consent screen.
 *
 * The one place a human decides which project an agent may reach and whether it
 * may change anything. Everything else in the flow is plumbing; this is the
 * grant.
 *
 * Server component on purpose. The `confirm` token it mints carries the signed
 * authorization request plus the signed-in user's id, and it must never be
 * reachable by client JavaScript on another origin — rendering it server-side
 * into this page's form is what makes the POST CSRF-resistant. See the header
 * comment in app/api/mcp/oauth/authorize/route.ts. The form itself is a client
 * component (./ConsentForm) only so it can submit with fetch and navigate to the
 * MCP client's callback, which a form-redirect cannot do under the CSP.
 *
 * Nothing is selected to start: the person says which access, in two options
 * side by side (ConsentForm), and Approve waits for that answer. Read only used
 * to be selected, so a person setting up an agent to build clicked Approve and
 * got one that could change nothing; selecting Read and write instead would
 * hand out write access nobody chose.
 *
 * With no project to connect, it links to making one and that page comes back
 * here (lib/onboarding/after-create.ts), so an agent's sign-in started first
 * is not a dead end.
 */

import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { prisma } from '@/lib/db/prisma'
import { verifyToken } from '@/lib/auth/jwt'
import { getProjectResolver } from '@/lib/edition'
import { CONFIRM_TYP, REQ_TYP, signAuthzToken, verifyAuthzToken } from '@/lib/mcp/oauth-authz'
import { SCOPE_WRITE } from '@/lib/mcp/oauth'
import { recordProductEvent } from '@/lib/platform-signals'
import { createProjectFirstPath } from '@/lib/onboarding/after-create'
import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import ConsentForm from './ConsentForm'

export const metadata: Metadata = {
  title: 'Authorize an agent',
  robots: { index: false, follow: false },
}

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ minHeight: '100vh', background: '#101116', color: '#e6e6e6', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '2rem 1.25rem', font: '15px/1.6 ui-sans-serif, system-ui, sans-serif' }}>
      <div style={{ width: '100%', maxWidth: '30rem', background: '#16171d', border: '1px solid #26272e', borderRadius: 12, padding: '1.75rem' }}>
        <h1 style={{ fontSize: '1.05rem', fontWeight: 600, margin: '0 0 1.1rem' }}>{title}</h1>
        {children}
      </div>
    </div>
  )
}

export default async function McpAuthorizePage(
  props: {
    searchParams: Promise<{ req?: string }>
  }
) {
  const searchParams = await props.searchParams;
  const reqToken = searchParams.req
  if (!reqToken) {
    return (
      <Shell title="Nothing to authorize">
        <p style={{ color: '#9a9aa2', margin: 0 }}>
          Start the connection from your MCP host.
        </p>
      </Shell>
    )
  }

  const req = verifyAuthzToken(reqToken, REQ_TYP)
  if (!req) {
    return (
      <Shell title="This request expired">
        <p style={{ color: '#9a9aa2', margin: 0 }}>
          Authorization requests are valid for 10 minutes. Start the connection again from your MCP host.
        </p>
      </Shell>
    )
  }

  const token = (await cookies()).get('auth-token')?.value
  const uid = token ? verifyToken(token)?.userId : null
  if (!uid) {
    redirect(`/auth/login?redirect=${encodeURIComponent(`/mcp/authorize?req=${reqToken}`)}`)
  }

  // The edition resolver, not a raw userId filter: a self-host bootstrap
  // project has Project.userId = NULL, so the owner filter showed the operator
  // "No projects yet" on the one page that mints the authorization code.
  const [client, projects] = await Promise.all([
    prisma.mcpOAuthClient.findUnique({ where: { clientId: req.client_id } }),
    getProjectResolver()
      .accessibleProjectsWhere(uid!)
      .then(where =>
        prisma.project.findMany({
          // A project asked to be deleted is not offered (lib/projects/deletion.ts).
          where: { AND: [where, { deletedAt: null }] },
          select: { id: true, name: true },
          orderBy: { createdAt: 'desc' },
        }),
      ),
  ])

  if (!client) {
    return (
      <Shell title="Unknown client">
        <p style={{ color: '#9a9aa2', margin: 0 }}>This client registration no longer exists.</p>
      </Shell>
    )
  }

  recordProductEvent({ type: 'agent_consent_opened', userId: uid!, metadata: { client: client.clientName, projects: projects.length } })

  if (projects.length === 0) {
    return (
      <Shell title="No projects yet">
        <p style={{ color: '#9a9aa2', margin: 0 }}>
          {CLOUD_CONTROL_PLANE
            ? `${client.clientName} connects to a project, and you have none yet. Create one and you come back here to approve the connection.`
            : 'Create a project in Backenly first, then connect your MCP host to it.'}
        </p>
        {CLOUD_CONTROL_PLANE && (
          <a
            href={createProjectFirstPath(reqToken)}
            style={{ display: 'block', marginTop: '1.25rem', background: '#e6e6e6', color: '#101116', borderRadius: 8, padding: '.65rem', fontWeight: 600, textAlign: 'center', textDecoration: 'none' }}
          >
            Create a project
          </a>
        )}
      </Shell>
    )
  }

  const confirm = signAuthzToken(
    {
      client_id: req.client_id,
      redirect_uri: req.redirect_uri,
      code_challenge: req.code_challenge,
      scope: req.scope,
      state: req.state,
      resource: req.resource,
      uid: uid!,
    },
    CONFIRM_TYP,
  )

  const wantsWrite = req.scope.split(/\s+/).includes(SCOPE_WRITE)

  return (
    <Shell title={`Connect ${client.clientName} to Backenly`}>
      <p style={{ color: '#9a9aa2', margin: '0 0 1.25rem', fontSize: '.9rem' }}>
        This will let {client.clientName} operate one of your backends over MCP.
      </p>
      <ConsentForm confirm={confirm} projects={projects} clientName={client.clientName} wantsWrite={wantsWrite} />
    </Shell>
  )
}

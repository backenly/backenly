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
 * Read only is selected to start. An agent that only needs to read should not
 * be the one that has to ask for less, and the safer default is the one a user
 * clicking through without reading ends up with. Read and write sits beside it
 * as an option of its own (ConsentForm), so choosing it is never a matter of
 * parsing a double negative.
 */

import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { prisma } from '@/lib/db/prisma'
import { verifyToken } from '@/lib/auth/jwt'
import { getProjectResolver } from '@/lib/edition'
import { CONFIRM_TYP, REQ_TYP, signAuthzToken, verifyAuthzToken } from '@/lib/mcp/oauth-authz'
import { SCOPE_WRITE } from '@/lib/mcp/oauth'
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

  if (projects.length === 0) {
    return (
      <Shell title="No projects yet">
        <p style={{ color: '#9a9aa2', margin: 0 }}>
          Create a project in Backenly first, then connect your MCP host to it.
        </p>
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

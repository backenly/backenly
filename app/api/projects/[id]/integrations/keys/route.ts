export const dynamic = 'force-dynamic'

/**
 * Integration Key Vault — Platform API
 *
 * POST   /api/projects/[id]/integrations/keys
 *   Body: { integrationId: string, key: string }
 *   Encrypts and stores an integration API key (e.g. stripe_webhook_secret).
 *   Returns the masked key — the raw value never leaves the server.
 *
 * DELETE /api/projects/[id]/integrations/keys?integrationId=<id>
 *   Removes a stored key from the vault.
 *
 * GET    /api/projects/[id]/integrations/keys
 *   Returns all masked keys for the project (safe to display in UI).
 *
 * The floors are the project env vars' (../../env-vars): any member reads the
 * masked list, storing or replacing a key needs DEVELOPER, removing one needs
 * ADMIN.
 */

import { NextRequest, NextResponse } from 'next/server'
import { withProjectAccess } from '@/lib/auth/route-protection'
import { governedChange } from '@/lib/changes/ledger'
import { prisma } from '@/lib/db/prisma'
import { canAdministerProject, canWriteProject } from '@/lib/edition/guard'
import {
  storeIntegrationKey,
  listKeyVaultStatuses,
  removeIntegrationKey,
  canonicalVaultId,
} from '@/lib/services/integrationKeyStore'

/** The answer withProjectValidation gives a member below a route's floor. */
function belowFloor() {
  return NextResponse.json(
    { success: false, error: 'Project not found or access denied', code: 'PROJECT_ROLE_INSUFFICIENT' },
    { status: 403 },
  )
}

// ── GET — list all stored keys (masked) ───────────────────────────────────────

export const GET = withProjectAccess(async (_req: NextRequest, { projectId }) => {
  const keys = await listKeyVaultStatuses(projectId)
  return NextResponse.json({ success: true, data: keys })
})

// ── POST — store or update a key ──────────────────────────────────────────────

export const POST = withProjectAccess(async (req: NextRequest, { user, projectId }) => {
  if (!(await canWriteProject(user.userId, projectId))) return belowFloor()

  let body: { integrationId?: string; key?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 })
  }

  const { integrationId, key } = body

  if (!integrationId || typeof integrationId !== 'string') {
    return NextResponse.json(
      { success: false, error: 'integrationId is required' },
      { status: 400 },
    )
  }

  if (!key || typeof key !== 'string' || key.trim().length === 0) {
    return NextResponse.json(
      { success: false, error: 'key is required' },
      { status: 400 },
    )
  }

  try {
    const status = await storeIntegrationKey(projectId, integrationId, key.trim())

    // Dismiss any open broken_webhook HealthFindings for this integration so
    // they don't re-appear before the next observer cycle re-evaluates them.
    // Strategy: try the precise JSONB path filter first; fall back to clearing
    // ALL broken_webhook findings for this project if JSONB filtering fails.
    // The fallback is safe — the observer will re-raise findings still broken.
    // Withdrawn, never dismissed: a dismissal is a person's decision, which
    // later scans keep (lib/core/finding-decisions.ts), and these must come
    // back while the webhook is still broken.
    const { withdrawFindings } = await import('@/lib/core/finding-reaper')
    try {
      await withdrawFindings(
        await prisma.healthFinding.findMany({
          where: {
            projectId,
            type: 'broken_webhook',
            status: { in: ['open', 'pending_approval'] },
            details: { path: ['integrationId'], equals: integrationId },
          },
          select: { id: true, details: true },
        }),
        'integration_reconnected',
      )
    } catch {
      await withdrawFindings(
        await prisma.healthFinding.findMany({
          where: { projectId, type: 'broken_webhook', status: { in: ['open', 'pending_approval'] } },
          select: { id: true, details: true },
        }),
        'integration_reconnected',
      ).catch(() => 0)
    }

    // Audit the key storage action
    await prisma.auditLog.create({
      data: {
        projectId,
        action: 'INTEGRATION_KEY_STORED',
        type: 'integration',
        details: JSON.stringify({ integrationId, maskedKey: status.maskedKey }),
        timestamp: new Date(),
      },
    }).catch(() => {})

    const response: Record<string, unknown> = { success: true, data: status }
    if (status.formatWarning) response.warning = status.formatWarning

    return NextResponse.json(response)
  } catch (err: any) {
    const isDangerousSecret = err?.message?.includes('Refused to store')
    const isFormatError = err?.isFormatError === true
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Failed to store key' },
      { status: isDangerousSecret || isFormatError ? 422 : 500 },
    )
  }
})

// ── DELETE — remove a key ─────────────────────────────────────────────────────

export const DELETE = withProjectAccess(async (req: NextRequest, { user, projectId }) => {
  if (!(await canAdministerProject(user.userId, projectId))) return belowFloor()

  const { searchParams } = new URL(req.url)
  const integrationId = searchParams.get('integrationId')

  if (!integrationId) {
    return NextResponse.json(
      { success: false, error: 'integrationId query param is required' },
      { status: 400 },
    )
  }

  // The key and any legacy alias row beside it. Deleting the exact id alone
  // left `stripe_secret_key`, which the runtime still read as Stripe's key.
  const vaultId = canonicalVaultId(integrationId)
  // The key and the switch are one change in the project's history.
  await governedChange(projectId, `Disconnect ${vaultId}`, async () => {
    await removeIntegrationKey(projectId, vaultId)

    // The dashboard derives "Connected" from activeIntegrations[id].enabled,
    // which only the connect paths wrote — without this, a removed key kept
    // rendering as connected and counting toward "N of 5 connected".
    try {
      const proj = await prisma.project.findUnique({
        where: { id: projectId },
        select: { activeIntegrations: true },
      })
      const active = (proj?.activeIntegrations as Record<string, any>) ?? {}
      if (active[vaultId]) {
        await prisma.project.update({
          where: { id: projectId },
          data: {
            activeIntegrations: {
              ...active,
              [vaultId]: {
                ...active[vaultId],
                enabled: false,
                disconnectedAt: new Date().toISOString(),
              },
            },
          },
        })
      }
    } catch {
      // non-fatal — the vault row is already gone
    }
  })

  await prisma.auditLog.create({
    data: {
      projectId,
      action: 'INTEGRATION_KEY_REMOVED',
      type: 'integration',
      details: JSON.stringify({ integrationId: vaultId }),
      timestamp: new Date(),
    },
  }).catch(() => {})

  return NextResponse.json({ success: true })
})

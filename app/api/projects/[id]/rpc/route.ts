/**
 * Whether a project's own PostgreSQL functions may be called over HTTP
 * (lib/postgrest/rpc.ts).
 *
 *   GET /api/projects/[id]/rpc   { enabled, customerManaged, effective }
 *   PUT /api/projects/[id]/rpc   { enabled: boolean }
 *
 * `effective` is what the runtime does: on when switched on, and always for a
 * project whose security its own migrations manage, where functions and their
 * EXECUTE grants are the project's design.
 *
 * ADMIN to change: turning it on lets anyone the functions' EXECUTE grants
 * admit call them, the publishable key included, as on Supabase. Any member
 * may read it.
 */

import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { withProjectValidation } from '@/lib/middleware/projectValidation'
import { clearRpcAllowedCache } from '@/lib/postgrest/rpc'

async function readSetting(projectId: string) {
  const row = await prisma.project.findUnique({ where: { id: projectId }, select: { rpcEnabled: true, securityMode: true } })
  const enabled = row?.rpcEnabled === true
  const customerManaged = row?.securityMode === 'customer'
  return { enabled, customerManaged, effective: enabled || customerManaged }
}

export async function GET(request: NextRequest) {
  return withProjectValidation<any>(request, async (validated) => NextResponse.json(await readSetting(validated.projectId)))
}

export async function PUT(request: NextRequest) {
  return withProjectValidation<any>(
    request,
    async (validated) => {
      const body = await request.json().catch(() => ({}))
      if (typeof body?.enabled !== 'boolean') {
        return NextResponse.json({ error: 'enabled must be true or false' }, { status: 400 })
      }
      const before = await readSetting(validated.projectId)
      await prisma.project.update({ where: { id: validated.projectId }, data: { rpcEnabled: body.enabled } })
      clearRpcAllowedCache(validated.projectId)
      if (before.enabled !== body.enabled) {
        await prisma.auditLog
          .create({
            data: {
              projectId: validated.projectId,
              userId: validated.userId ?? undefined,
              action: 'RPC_SETTING_CHANGED',
              type: 'security',
              details: JSON.stringify({ from: before.enabled, to: body.enabled }),
              timestamp: new Date(),
            },
          })
          .catch((err: any) => console.warn('[rpc] audit entry not written:', err?.message ?? err))
      }
      return NextResponse.json(await readSetting(validated.projectId))
    },
    { floor: 'administer' },
  )
}

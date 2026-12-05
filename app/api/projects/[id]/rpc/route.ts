/**
 * Whether a project's own PostgreSQL functions may be called over HTTP
 * (lib/postgrest/rpc.ts).
 *
 *   GET /api/projects/[id]/rpc   { enabled, customerManaged, effective, available, unavailableReason? }
 *   PUT /api/projects/[id]/rpc   { enabled: boolean }
 *
 * `effective` is what the runtime does: the switch. Turning on customer-managed
 * security turns it on, since there functions and their EXECUTE grants are the
 * project's design (lib/security/security-mode.ts), and the owner may turn it
 * off again. `customerManaged` says which kind of project it is.
 *
 * ADMIN to change: turning it on lets whoever each function's EXECUTE grants
 * admit call it: signed-in users and server keys by default, signed-out
 * callers once a GRANT names anon. Any member may read it. `available` says
 * whether this database can hold functions at all; where it cannot, turning
 * it on is refused with 409 SQL_FUNCTIONS_UNAVAILABLE.
 */

import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { withProjectValidation } from '@/lib/middleware/projectValidation'
import { clearRpcAllowedCache } from '@/lib/postgrest/rpc'

/**
 * Whether there can be anything to call: the project's database holds the
 * helpers that let apply_migration create functions (lib/sql-functions/role.ts),
 * or the project's own migrations make them (customer-managed security, over
 * the project's read-write connection). Where neither holds, the switch is
 * off and says why, and turning it on is refused; turning it off always works.
 */
async function readSetting(projectId: string) {
  const row = await prisma.project.findUnique({ where: { id: projectId }, select: { rpcEnabled: true, securityMode: true } })
  const enabled = row?.rpcEnabled === true
  const customerManaged = row?.securityMode === 'customer'
  const { sqlFunctionsAvailable } = await import('@/lib/sql-functions/role')
  const available = customerManaged || (await sqlFunctionsAvailable(projectId))
  return {
    enabled,
    customerManaged,
    effective: enabled,
    available,
    ...(available ? {} : { unavailableReason: SQL_FUNCTIONS_UNAVAILABLE_REASON }),
  }
}

const SQL_FUNCTIONS_UNAVAILABLE_REASON =
  "SQL functions are not available on this project's database yet, so there is nothing to call."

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
      if (body.enabled && !before.enabled && !before.available) {
        return NextResponse.json(
          { error: `${SQL_FUNCTIONS_UNAVAILABLE_REASON} The setting stays off.`, code: 'SQL_FUNCTIONS_UNAVAILABLE' },
          { status: 409 },
        )
      }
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

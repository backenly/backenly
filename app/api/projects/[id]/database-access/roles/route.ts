/**
 * DELETE /api/projects/[id]/database-access/roles?role=bkn_role_… — remove a
 * role the project made itself (lib/services/own-roles.ts).
 *
 * Its sessions end and it can no longer log in. One that owns something stays
 * listed, stopped, as the owner of it ({ removed: false, stopped: true }).
 * There is no POST: a project makes its roles in SQL, over its
 * read-write login (backenly.create_role), and the console's status lists them
 * (GET .../database-access). This is for an admin who sees one that should not
 * be there, whether or not that login still exists.
 */

import { NextRequest, NextResponse } from 'next/server'
import { withProjectValidation } from '@/lib/middleware/projectValidation'
import { OWN_ROLE, removeOwnRole } from '@/lib/services/own-roles'

/** PostgreSQL's lock_not_available, which Prisma quotes in its message. */
const LOCK_NOT_AVAILABLE = /55P03|lock timeout/i

// ADMIN, as every other verb of database-access: it ends a credential.
export async function DELETE(request: NextRequest) {
  return withProjectValidation<any>(request, async (validated) => {
    const role = new URL(request.url).searchParams.get('role') ?? ''
    if (!OWN_ROLE.test(role)) {
      return NextResponse.json({ error: 'role must be the name in Postgres of a role this project made.' }, { status: 400 })
    }
    try {
      const outcome = await removeOwnRole(validated.projectId, role)
      if (!outcome) {
        return NextResponse.json({ error: 'This project has no such role. It may have been removed already.' }, { status: 404 })
      }
      return NextResponse.json({ removed: outcome === 'removed', stopped: outcome === 'stopped' })
    } catch (err: any) {
      const message: string = err?.message ?? ''
      // A transaction of the project's that is making or removing a role waits to commit.
      if (LOCK_NOT_AVAILABLE.test(message)) {
        return NextResponse.json(
          { error: 'A database session is still making or removing a role. Try again when it has finished.', code: 'ROLES_BUSY' },
          { status: 409 },
        )
      }
      console.error('[database-access] role not removed:', message)
      return NextResponse.json({ error: 'Could not remove the role. Try again.' }, { status: 500 })
    }
  }, { floor: 'administer' })
}

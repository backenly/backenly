/**
 * The end-user account an agent's delete_end_user call names.
 *
 * One resolution for the card a person approves (lib/mcp/approval-describe.ts)
 * and for the delete that runs once they do (lib/ai/minimal-executor.ts
 * executeDeleteUser). They resolved it apart: the card named the call's email
 * whenever it had one, the delete took its userId first, so a call naming one
 * account by email and another by id was approved as the first and deleted
 * the second, which cannot be put back.
 *
 * By id when the call gives one, by the address otherwise, whatever its
 * capitals (resolveEndUserByEmail). A call that names an account both ways must
 * name one account, and a value that is not text names none: either refuses,
 * on the card and in the delete alike.
 */

export type EndUserDeleteTarget =
  | { ok: true; id: string; email: string | null }
  | { ok: false; reason: string }

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const absent = (v: unknown): boolean => v === undefined || v === null || v === ''

export async function resolveEndUserDeleteTarget(
  projectId: string,
  args: { userId?: unknown; email?: unknown },
): Promise<EndUserDeleteTarget> {
  const userId = text(args.userId)
  const email = text(args.email)
  if ((!absent(args.userId) && !userId) || (!absent(args.email) && !email)) {
    return { ok: false, reason: 'userId and email must each be text, as list_end_users gives them' }
  }
  if (!userId && !email) return { ok: false, reason: 'userId or email is required' }

  const schemaName = `workspace_${projectId}`
  let byId: { id: string; email: string | null } | null = null
  if (userId) {
    const { executeWithUserContext } = await import('./workspace-rls')
    const rows = await executeWithUserContext<{ id: string; email: string | null }>(
      projectId,
      '',
      true,
      `SELECT "id"::text AS "id", "email" FROM "${schemaName}"."users" WHERE "id"::text = $1 LIMIT 1`,
      [userId],
    )
    byId = rows[0] ?? null
    if (!byId) return { ok: false, reason: `No user with id ${userId} in this project` }
  }

  let byEmail: { id: string; email: string | null } | null = null
  if (email) {
    const { resolveEndUserByEmail } = await import('./end-user-auth-table')
    const { user, ambiguous } = await resolveEndUserByEmail<{ id: unknown; email: string | null }>(
      projectId,
      schemaName,
      email,
      '"id", "email"',
    )
    if (!user) {
      return {
        ok: false,
        reason: ambiguous
          ? `More than one user has the address ${email} in different capitals; name the account by its id`
          : `No user with the address ${email} in this project`,
      }
    }
    byEmail = { id: String(user.id), email: user.email ?? null }
  }

  if (byId && byEmail && byId.id !== byEmail.id) {
    return { ok: false, reason: `userId ${userId} and email ${email} name two different users; name the account one way` }
  }
  const found = (byId ?? byEmail)!
  return { ok: true, id: found.id, email: found.email }
}

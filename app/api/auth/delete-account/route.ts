import { NextRequest, NextResponse } from 'next/server'
import { withAuth } from '@/lib/auth/route-protection'
import { deleteAccountCompletely, TooManyProjectsError } from '@/lib/projects/delete'
import { clearSessionCookies } from '@/lib/auth/session'
import { accountDeletionBlocker } from '@/lib/entitlements'
import { CONFIRMATION_REQUIRED, confirmationOf, reauthRefusal, signedInRecently } from '@/lib/auth/recent-sign-in'

export const DELETE = withAuth(async (request: NextRequest, { user }) => {
  try {
    // A plan one of the person's accounts pays for, or money they paid in
    // advance, is not deleted with the account: the subscription would keep
    // charging an account that no longer exists. Said first, before the
    // confirmation and the fresh sign-in, so nobody does both for nothing.
    const blocker = await accountDeletionBlocker(user.userId)
    if (blocker) {
      return NextResponse.json({ error: blocker.message, code: blocker.code }, { status: 409 })
    }

    // Nothing here can be undone, so the caller confirms with the account's
    // email and has signed in within the last ten minutes
    // (lib/auth/recent-sign-in.ts).
    const confirm = (await confirmationOf(request))?.trim().toLowerCase() ?? null
    if (!confirm || confirm !== user.email.trim().toLowerCase()) {
      return NextResponse.json(
        {
          error: `Deleting your account needs its email as confirmation. Send {"confirm": ${JSON.stringify(user.email)}} in the request body.`,
          code: CONFIRMATION_REQUIRED,
        },
        { status: 400 },
      )
    }
    if (!signedInRecently(user.signedInAt)) {
      return reauthRefusal('your account', user.user)
    }

    // Deletes every owned project's schemas and rows, then the user, in one
    // transaction — then removes each project's backups and storage objects.
    //
    // This used to be `project.deleteMany` followed by `user.delete`, which
    // removed the Prisma rows and left every workspace_<projectId> schema
    // resident in PostgreSQL, holding the account's tables and its end-users'
    // records, with nothing left pointing at them.
    await deleteAccountCompletely(user.userId)

    // Sign this browser out. The account's sessions went with the user row
    // (Session cascades), but the browser still held both cookies: this used
    // to clear one named `token`, which nothing ever sets.
    return clearSessionCookies(NextResponse.json({ success: true }))
  } catch (error) {
    if (error instanceof TooManyProjectsError) {
      // Refused rather than attempted: an account this size would hold locks on
      // dozens of schemas for the length of an HTTP request.
      console.error('Delete account refused:', error.message)
      return NextResponse.json(
        { error: 'Account has too many projects to delete automatically. Contact support.' },
        { status: 409 },
      )
    }
    // Category only — the message can name a schema or a path.
    console.error('Delete account error:', (error as any)?.name || 'Error')
    return NextResponse.json({ error: 'Failed to delete account' }, { status: 500 })
  }
})

/**
 * WHO MAY CREATE AN END-USER ACCOUNT
 * ==================================
 *
 * 'open' (every project until this setting existed, and the default): anyone
 * may sign up, and an email link, a code or an OAuth sign-in for an address
 * with no account creates one.
 *
 * 'closed': accounts are created only by the project's own server, through
 * the admin users API with a service-role key (lib/services/end-user-admin.ts),
 * and by nothing a stranger can reach. Then:
 *
 *   - sign-up answers 403 SIGNUP_CLOSED, the same answer for every address,
 *     whether or not it has an account, so it says nothing about who does;
 *   - an email link or code request for an address with no account answers the
 *     usual neutral 200, sends nothing and creates nothing, and the work that
 *     depends on the account runs after the answer, so the time says nothing
 *     either;
 *   - verifying a link or code never creates an account;
 *   - an OAuth sign-in for an identity with no account ends on a neutral
 *     refusal and creates nothing.
 *
 * Stored as ProjectAuthConfig.signUpMode and changed with the project's other
 * sign-in settings (lib/services/auth-email-policy.ts, allowSignUps).
 */

import { prisma } from '@/lib/db/prisma'

export type SignUpMode = 'open' | 'closed'

export const SIGNUP_CLOSED_CODE = 'SIGNUP_CLOSED'
export const SIGNUP_CLOSED_MESSAGE = "Sign-up is closed for this app: its team creates accounts. Ask them for one."

/**
 * The project's sign-up mode. A project with no settings row is open, as every
 * project was. A value this code does not know, or a read that fails, is
 * closed: an account nobody meant to allow cannot be taken back, while a
 * refused sign-up can simply be tried again.
 */
export async function signUpMode(projectId: string): Promise<SignUpMode> {
  try {
    const row = await prisma.projectAuthConfig.findUnique({ where: { projectId }, select: { signUpMode: true } })
    if (!row) return 'open'
    const mode = (row as { signUpMode?: string | null }).signUpMode
    // No value is the column's default; only a stand-in for the database says nothing.
    if (mode == null || mode === 'open') return 'open'
    return 'closed'
  } catch {
    return 'closed'
  }
}

/** Whether a stranger may create an account in this project. */
export async function signUpsAllowed(projectId: string): Promise<boolean> {
  return (await signUpMode(projectId)) === 'open'
}

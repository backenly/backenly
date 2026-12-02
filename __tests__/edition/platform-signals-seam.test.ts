/**
 * The PlatformSignals seam: what the product reports, and what it must not do
 * with the answer.
 *
 * Three signup flows used to call applyReferralOnSignup from lib/billing/referral
 * directly, so public product code carried Backenly's growth machinery. They now
 * report the signup and stop caring what happens next.
 *
 * Two properties matter and neither is "referral works":
 *
 *   1. single-tenant reacts to nothing, and does not consult the Cloud provider
 *      to find that out. A self-hosted install has no referral programme, no
 *      growth metrics and nobody to attribute anything to.
 *   2. the seam absorbs its own failures. Every caller is past the point where
 *      the account exists, so a business reaction that throws must not turn a
 *      successful registration into a 500.
 */
const mockOnSignupCompleted = jest.fn()
const mockRunBackOfficeMaintenance = jest.fn()
const mockRunFrequentBackOfficeMaintenance = jest.fn()
jest.mock('@cloud/platform-signals', () => ({
  onSignupCompleted: (...a: unknown[]) => mockOnSignupCompleted(...a),
  runScheduledBackOfficeMaintenance: (...a: unknown[]) => mockRunBackOfficeMaintenance(...a),
  runFrequentBackOfficeMaintenance: (...a: unknown[]) => mockRunFrequentBackOfficeMaintenance(...a),
}))

import {
  onSignupCompleted,
  runFrequentBackOfficeMaintenance,
  runScheduledBackOfficeMaintenance,
} from '@/lib/platform-signals'
import type { SignupCompleted } from '@/lib/platform-signals'

const SIGNUP: SignupCompleted = {
  userId: 'user-1',
  email: 'someone@example.com',
  provider: 'email',
  referralCode: 'ABC123',
}

const ORIGINAL_EDITION = process.env.BACKENLY_EDITION

afterEach(() => {
  process.env.BACKENLY_EDITION = ORIGINAL_EDITION
  jest.clearAllMocks()
})

describe('single-tenant', () => {
  beforeEach(() => {
    process.env.BACKENLY_EDITION = 'single-tenant'
  })

  it('reacts to nothing and never consults the Cloud provider', async () => {
    await onSignupCompleted(SIGNUP)
    expect(mockOnSignupCompleted).not.toHaveBeenCalled()
  })

  it('does not react even when a referral code is present', async () => {
    // A self-hoster pasting a Backenly referral link into their own install
    // must not cause their install to try to attribute anything.
    await onSignupCompleted({ ...SIGNUP, referralCode: 'REALCODE' })
    expect(mockOnSignupCompleted).not.toHaveBeenCalled()
  })
})

describe('cloud', () => {
  beforeEach(() => {
    process.env.BACKENLY_EDITION = 'cloud'
  })

  it('hands the signal to the Cloud provider unchanged', async () => {
    mockOnSignupCompleted.mockResolvedValue(undefined)

    await onSignupCompleted(SIGNUP)

    // The raw code is passed through. What counts as a valid referral code is
    // a business rule, so the product must not normalise or pre-filter it.
    expect(mockOnSignupCompleted).toHaveBeenCalledWith(SIGNUP)
  })

  it('swallows a provider failure rather than failing the signup', async () => {
    mockOnSignupCompleted.mockRejectedValue(new Error('referral service down'))

    // The account already exists by the time this is called. If this rejects,
    // the caller's signup handler returns 500 for an account it just created.
    await expect(onSignupCompleted(SIGNUP)).resolves.toBeUndefined()
  })
})

describe('the signup flows report rather than implement', () => {
  const fs = require('fs') as typeof import('fs')
  const path = require('path') as typeof import('path')
  const ROOT = process.cwd()

  const FLOWS = [
    // Email signup's account creation, shared by POST /api/auth/register (the
    // self-hosted first operator) and POST /api/auth/register/verify.
    'lib/auth/signup/complete-email-signup.ts',
    'app/api/auth/platform-github/callback/route.ts',
    // The platform's Google sign-in, shared by the redirect callback and One Tap.
    'lib/auth/oauth/google-sign-in.ts',
  ]

  it.each(FLOWS)('%s calls the seam and not the referral implementation', (file) => {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8')

    // This is the mutation guard. Restoring the direct import still compiles
    // and still works in Cloud, and would silently put growth machinery back
    // into a public signup handler.
    expect(src).not.toMatch(/lib\/billing\/referral/)
    expect(src).toMatch(/onSignupCompleted\(/)
  })
})

describe('scheduled back-office maintenance', () => {
  it('runs nothing in single-tenant', async () => {
    // Dunning is not a self-host job. A single-tenant install has no
    // subscriptions to dun, so the scheduler must find nothing to do rather
    // than call a stub that does nothing.
    process.env.BACKENLY_EDITION = 'single-tenant'

    await runScheduledBackOfficeMaintenance()

    expect(mockRunBackOfficeMaintenance).not.toHaveBeenCalled()
  })

  it('delegates to the Cloud provider', async () => {
    process.env.BACKENLY_EDITION = 'cloud'
    mockRunBackOfficeMaintenance.mockResolvedValue(undefined)

    await runScheduledBackOfficeMaintenance()

    expect(mockRunBackOfficeMaintenance).toHaveBeenCalled()
  })

  it('survives a failing maintenance pass', async () => {
    // This runs on the same node-cron scheduler as autonomy, backups and
    // workspace observation. An unhandled rejection here would take down the
    // tick that keeps a self-hoster's backend healed.
    process.env.BACKENLY_EDITION = 'cloud'
    mockRunBackOfficeMaintenance.mockRejectedValue(new Error('dunning exploded'))

    await expect(runScheduledBackOfficeMaintenance()).resolves.toBeUndefined()
  })
})

describe('frequent back-office maintenance', () => {
  it('runs nothing in single-tenant', async () => {
    // A self-hosted install has no back office, so every ten minutes it must
    // find nothing to do, without consulting the Cloud provider.
    process.env.BACKENLY_EDITION = 'single-tenant'

    await runFrequentBackOfficeMaintenance()

    expect(mockRunFrequentBackOfficeMaintenance).not.toHaveBeenCalled()
  })

  it('delegates to the Cloud provider, and not to the daily pass', async () => {
    process.env.BACKENLY_EDITION = 'cloud'
    mockRunFrequentBackOfficeMaintenance.mockResolvedValue(undefined)

    await runFrequentBackOfficeMaintenance()

    expect(mockRunFrequentBackOfficeMaintenance).toHaveBeenCalledTimes(1)
    // Dunning and the other daily sweeps must not start running every ten
    // minutes because the frequent pass was wired to the wrong half.
    expect(mockRunBackOfficeMaintenance).not.toHaveBeenCalled()
  })

  it('survives a failing pass', async () => {
    // Same scheduler as autonomy, backups and workspace observation.
    process.env.BACKENLY_EDITION = 'cloud'
    mockRunFrequentBackOfficeMaintenance.mockRejectedValue(new Error('mail provider down'))

    await expect(runFrequentBackOfficeMaintenance()).resolves.toBeUndefined()
  })
})

describe('the public scheduler does not import billing', () => {
  it('instrumentation.ts schedules through the seam', () => {
    const fs = require('fs') as typeof import('fs')
    const path = require('path') as typeof import('path')
    const src = fs.readFileSync(path.join(process.cwd(), 'instrumentation.ts'), 'utf8')

    // The grace edge is the one that mattered: a public scheduler importing a
    // module that is about to move private.
    expect(src).not.toContain('lib/billing/grace')
    expect(src).toMatch(/runScheduledBackOfficeMaintenance/)
  })

  it('schedules the frequent pass every ten minutes, through the seam', () => {
    const fs = require('fs') as typeof import('fs')
    const path = require('path') as typeof import('path')
    const src = fs.readFileSync(path.join(process.cwd(), 'instrumentation.ts'), 'utf8')

    // Whatever the overlay sends on this tick is promised within minutes of
    // its due time: a daily expression here would send it up to a day late.
    expect(src).toMatch(
      /cron\.platform\('1-59\/10 \* \* \* \*', async \(\) => \{\s+const \{ runFrequentBackOfficeMaintenance \} = await import\('\.\/lib\/platform-signals'\)/,
    )
  })
})
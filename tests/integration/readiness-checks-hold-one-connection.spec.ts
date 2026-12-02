/**
 * Backenly's database checks hold one connection of the project's pool at a
 * time (lib/ai/behavioral-verifier.ts).
 *
 * Production, 2026-12-01: a project on its own database (a pool of two
 * connections) could not publish. The four database checks started together;
 * each held a connection for its rolled-back transaction, and a test row whose
 * foreign keys reach parent tables went back to the pool for the parents'
 * catalog while holding it. Two checks held both connections and waited for a
 * third until the pool timed out; the others could not start a transaction.
 * The Deploy page said "4 of 4 behavioral checks failed — backend does not
 * behave correctly" on a backend that had served its traffic without one error.
 *
 * Here the project's pool is ONE connection, which a check that holds one and
 * asks for another can never get, so this pins the invariant itself rather
 * than the odds of a race: on the schema that starved production (bookings
 * referencing items, which reference categories), every database check runs
 * and passes. And a check that cannot get a connection at all is reported as
 * not run, never as failed, and does not stop a publish.
 *
 * Real provisioned project, real catalog, real pool, real Prisma errors.
 */
import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { isDatabaseBusy, runBehavioralVerification, type BehavioralVerificationResult } from '@/lib/ai/behavioral-verifier'
import { behavioralReadiness } from '@/lib/deployment/readiness-scorer'
import {
  forgetBehavioralVerifications,
  freshBehavioralVerification,
  keptBehavioralVerification,
} from '@/lib/deployment/verification-reuse'
import { stopsPublish } from '@/components/deploy/readiness-headline'
import { disconnectRegionalClients, workspaceRawClient } from '@/lib/data-plane/regional'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { jwtClaimFunctionSql } from '@/lib/postgrest/rls-translation'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'
import { syncWebhookCapture } from '@/lib/webhooks/capture'

jest.setTimeout(180_000)

let ownerId: string
let projectId: string
let schema: string
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE
const originalAppUrl = process.env.NEXT_PUBLIC_APP_URL

const q = (name: string) => `"${schema}"."${name}"`
const claim = () => `(${q('backenly_jwt_claim')}('sub'))::uuid`

/**
 * Open the project's region client afresh with these pool settings. The
 * client reads DATABASE_URL once, as it is created; the variable is put back
 * at once, so nothing else opened later sees the change.
 */
async function reopenPool(settings: Record<string, string>): Promise<void> {
  await disconnectRegionalClients()
  const original = process.env.DATABASE_URL as string
  const url = new URL(original)
  for (const [key, value] of Object.entries(settings)) url.searchParams.set(key, value)
  process.env.DATABASE_URL = url.toString()
  try {
    await workspaceRawClient(projectId)
  } finally {
    process.env.DATABASE_URL = original
  }
}

/** Hold the pool's only connection for `seconds`, in a transaction. */
async function holdTheConnection(seconds: number): Promise<{ held: Promise<unknown> }> {
  const db = await workspaceRawClient(projectId)
  let started!: () => void
  const running = new Promise<void>((resolve) => { started = resolve })
  const held = db.$transaction(
    async (tx) => {
      started()
      await tx.$executeRawUnsafe(`SELECT pg_sleep(${seconds})`)
    },
    { maxWait: 10_000, timeout: (seconds + 30) * 1_000 },
  )
  await running
  return { held }
}

const check = (result: BehavioralVerificationResult, id: string) => result.checks.find((c) => c.id === id)!
const DATABASE_CHECKS = ['crud_lifecycle', 'auth_flow', 'rls_isolation', 'trigger_execution']

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  // Nothing listens here, so the live HTTP check skips rather than signing anyone up.
  process.env.NEXT_PUBLIC_APP_URL = 'http://127.0.0.1:9'

  const email = `one-connection-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'One connection' } })).id
  const project = await createProvisionedProject({ name: 'readiness-one-connection', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema

  await prisma.$executeRawUnsafe(jwtClaimFunctionSql(schema))
  await ensureAuthUsersTable(projectId, { email })

  // The rental app's shape: a booking references the item and the renter's
  // profile, and an item references its category, so a test row for a
  // booking needs three parent rows, two levels deep.
  await prisma.$executeRawUnsafe(`CREATE TABLE ${q('categories')} (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL
  )`)
  await prisma.$executeRawUnsafe(`CREATE TABLE ${q('profiles')} (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL DEFAULT ${claim()},
    display_name text NOT NULL
  )`)
  await prisma.$executeRawUnsafe(`CREATE TABLE ${q('items')} (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    category_id uuid NOT NULL REFERENCES ${q('categories')}(id),
    owner_id uuid NOT NULL DEFAULT ${claim()},
    title text NOT NULL,
    daily_price_cents integer NOT NULL CHECK (daily_price_cents > 0)
  )`)
  await prisma.$executeRawUnsafe(`CREATE TABLE ${q('bookings')} (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    item_id uuid NOT NULL REFERENCES ${q('items')}(id),
    renter_id uuid NOT NULL REFERENCES ${q('profiles')}(id),
    user_id uuid NOT NULL DEFAULT ${claim()},
    start_date date NOT NULL,
    status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'accepted', 'declined', 'cancelled'))
  )`)
  await prisma.$executeRawUnsafe(`CREATE TABLE ${q('item_blackout_dates')} (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    item_id uuid NOT NULL REFERENCES ${q('items')}(id) ON DELETE CASCADE,
    owner_id uuid NOT NULL DEFAULT ${claim()},
    blackout_date date NOT NULL
  )`)
  const owned: Array<[string, string]> = [
    ['profiles', 'user_id'],
    ['items', 'owner_id'],
    ['bookings', 'user_id'],
    ['item_blackout_dates', 'owner_id'],
  ]
  for (const [table, column] of owned) {
    await prisma.$executeRawUnsafe(`ALTER TABLE ${q(table)} ENABLE ROW LEVEL SECURITY`)
    await prisma.$executeRawUnsafe(
      `CREATE POLICY backenly_own_rows ON ${q(table)} USING (${column}::text = ${q('backenly_jwt_claim')}('sub'))`,
    )
  }
  for (const name of ['bookings', 'categories', 'item_blackout_dates', 'items', 'profiles']) {
    await prisma.table.create({ data: { name, projectId } })
  }
  await prisma.aiFunction.create({
    data: {
      projectId,
      name: 'booking-requested',
      description: 'booking-requested',
      generatedCode: 'return { ok: true }',
      codeOrigin: 'agent',
      triggerType: 'on_db_insert',
      triggerTable: 'bookings',
      status: 'active',
    },
  })
  await syncWebhookCapture(projectId)
}, 180_000)

afterAll(async () => {
  await disconnectRegionalClients()
  const schemas = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(
    `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}%'`,
  ).catch(() => [])
  for (const s of schemas) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${s.nspname}" CASCADE`).catch(() => {})
  await prisma.aiFunction.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool()
  process.env.BACKENLY_EDITION = originalEdition
  process.env.ENGINE_MODE = originalEngineMode
  process.env.NEXT_PUBLIC_APP_URL = originalAppUrl
}, 120_000)

describe('the pool this suite runs on', () => {
  beforeAll(() => reopenPool({ connection_limit: '1', pool_timeout: '2' }))

  it('is one connection: a second one is refused while it is held, and the refusal reads as busy', async () => {
    const { held } = await holdTheConnection(4)
    const db = await workspaceRawClient(projectId)
    const query = await db.$queryRawUnsafe('SELECT 1').then(() => null, (err: unknown) => err)
    const transaction = await db
      .$transaction(async (tx) => tx.$queryRawUnsafe('SELECT 1'), { maxWait: 500 })
      .then(() => null, (err: unknown) => err)
    await held

    // Prisma's own errors, from a real pool: P2024 for the query, P2028 for the transaction.
    expect((query as { code?: string } | null)?.code).toBe('P2024')
    expect(isDatabaseBusy(query)).toBe(true)
    expect((transaction as { code?: string } | null)?.code).toBe('P2028')
    expect(isDatabaseBusy(transaction)).toBe(true)
  })
})

describe('on a pool of one connection', () => {
  let result: BehavioralVerificationResult
  beforeAll(async () => {
    await reopenPool({ connection_limit: '1' })
    result = await runBehavioralVerification(projectId)
  })

  it('runs every database check', () => {
    for (const id of DATABASE_CHECKS) {
      const c = check(result, id)
      expect({ id, skipped: c.skipped, notRun: c.notRun, skipReason: c.skipReason }).toEqual({
        id,
        skipped: false,
        notRun: undefined,
        skipReason: undefined,
      })
    }
  })

  it('passes CRUD, the auth flow and the row-event check, on the booking whose parents starved the pool', () => {
    for (const id of ['crud_lifecycle', 'auth_flow', 'trigger_execution']) {
      const c = check(result, id)
      expect({ id, passed: c.passed, error: c.error }).toEqual({ id, passed: true, error: undefined })
    }
    expect(check(result, 'crud_lifecycle').details).toContain('✓ INSERT succeeded on "bookings"')
    expect(check(result, 'trigger_execution').details).toEqual([
      '✓ booking-requested: a new row in "bookings" reaches it',
    ])
  })

  it('writes the RLS check\'s booking, with its parent rows, on the same one connection', () => {
    // Its verdict is not asserted: the test database connects as a superuser,
    // which row-level security never applies to, so user B always sees the
    // row (as in verifier-database-checks-write-nothing.spec.ts). What is
    // asserted is that it got as far as writing user A's booking, which needs
    // the item, its category and the renter's profile first.
    expect(check(result, 'rls_isolation').details[0]).toMatch(/^✓ User A \(.+\) inserted a row into "bookings"$/)
  })

  it('lists on the Deploy page every check that ran, and each that did not apply with its reason', () => {
    const row = behavioralReadiness(result)
    expect(row.details).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^✓ CRUD lifecycle/),
        expect.stringMatching(/^✓ Auth flow/),
        expect.stringMatching(/^⏭ Webhook HMAC security .*: No webhook function or webhook trigger is set up$/),
        expect.stringMatching(/^⏭ Live HTTP endpoints/),
      ]),
    )
    expect(row.message).not.toMatch(/does not behave correctly/)
  })
})

describe('when no connection comes free', () => {
  let result: BehavioralVerificationResult
  beforeAll(async () => {
    await reopenPool({ connection_limit: '1', pool_timeout: '2' })
    forgetBehavioralVerifications()
    // Held through both of the first check's tries (2 s each, 1.5 s apart).
    const { held } = await holdTheConnection(12)
    try {
      // As go-live runs it: a run now, kept for the reads that follow.
      result = await freshBehavioralVerification(projectId)
    } finally {
      await held
    }
  })

  it('reports the database checks as not run, never as failed', () => {
    for (const id of DATABASE_CHECKS) {
      const c = check(result, id)
      expect({ id, passed: c.passed, skipped: c.skipped, notRun: c.notRun, error: c.error }).toEqual({
        id,
        passed: false,
        skipped: true,
        notRun: 'database_busy',
        error: undefined,
      })
    }
    expect(check(result, 'crud_lifecycle').skipReason).toMatch(/^Could not run: no database connection came free in time/)
    expect(check(result, 'auth_flow').skipReason).toMatch(/^Not run: the check before it/)
    // Review of #931: verdict and summary counted these as not applicable.
    expect(result.verdict).toBe('incomplete')
  })

  // The live HTTP check's requests are served from the same database: after a
  // database check got no connection, it would wait for one too, and time out
  // as a failure the backend did not have.
  it('does not try the live HTTP check after a database check found no connection', () => {
    const c = check(result, 'live_api_endpoints')
    expect({ passed: c.passed, skipped: c.skipped, notRun: c.notRun, error: c.error }).toEqual({
      passed: false,
      skipped: true,
      notRun: 'database_busy',
      error: undefined,
    })
    expect(c.skipReason).toMatch(/^Not run: the check before it/)
  })

  it('keeps no such run for later reads, so the next readiness check runs them as it says', async () => {
    expect(await keptBehavioralVerification(projectId)).toBeNull()
  })

  it('is a warning that does not stop a publish, and blames nothing on the backend', () => {
    const row = behavioralReadiness(result)
    expect(row).toMatchObject({ status: 'fail', severity: 'warning' })
    expect(stopsPublish(row)).toBe(false)
    expect(row.message).toMatch(/could not run/)
    expect(row.message).not.toMatch(/does not behave correctly/)
    expect(row.details.join('\n')).not.toMatch(/prisma|invocation|connection limit/i)
  })
})

/**
 * THE SECURITY AUDIT FAILS A PROJECT WHOSE FUNCTION LETS THE REQUEST CHOOSE WHO IS ACTING
 * =====================================================================================
 *
 * A field report: readiness said "Security audit passed — score 100/100, 35
 * endpoints audited" while create-booking took the user from the request body
 * whenever no token was sent (`callerId || user_id`), so anyone holding the
 * app's public key booked as any renter. The auditor treated every function as
 * authenticated because /fn needs a project key.
 *
 * The patterns are pinned without a database in
 * tests/unit/security-audit-function-callers.spec.ts. This runs the audit
 * readiness runs, over functions stored in a real database, as readiness reads
 * them: their code, their trigger, and whether each is a route module.
 */

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { auditGeneratedAPIs } from '@/lib/ai/build-runtime/security-auditor'

const CREATE_BOOKING = `import { asService, verifyToken } from '@backenly/functions'

export async function POST(request: Request) {
  try {
    const { item_id, user_id } = await request.json()
    const raw = request.headers.get('x-user-token') || request.headers.get('authorization') || ''
    const payload = raw ? verifyToken(raw.replace(/^Bearer /i, '')) : null
    const callerId = payload?.sub || payload?.userId
    const effectiveUserId = callerId || user_id
    const booking = await asService((tx) => tx.$queryRawUnsafe(
      'INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2) RETURNING *',
      effectiveUserId, item_id,
    ))
    return Response.json(booking, { status: 201 })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 400 })
  }
}`

const MY_BOOKINGS = `import { db, verifyToken } from '@backenly/functions'

export async function GET(request: Request) {
  const raw = request.headers.get('x-user-token') || request.headers.get('authorization') || ''
  const payload = verifyToken(raw.replace(/^Bearer /i, ''))
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  // Unqualified: a function's database login searches its own project's schema first.
  const rows = await db.$queryRawUnsafe('SELECT * FROM bookings WHERE renter_id = $1', payload.sub)
  return Response.json(rows)
}`

// A row trigger: no request reaches it, so whom its row names is not a caller's claim.
const ON_BOOKING = `ctx.log('booked by', event.data.renter_id)`

let ownerId = ''
const projects: string[] = []

async function project(functions: Array<{ name: string; code: string; triggerType: string }>): Promise<string> {
  const id = (
    await prisma.project.create({
      data: { name: 'audit-function-callers', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
      select: { id: true },
    })
  ).id
  projects.push(id)
  for (const fn of functions) {
    await prisma.aiFunction.create({
      data: { projectId: id, name: fn.name, description: fn.name, generatedCode: fn.code, triggerType: fn.triggerType, status: 'active' },
    })
  }
  return id
}

beforeAll(async () => {
  ownerId = (
    await prisma.user.create({
      data: { email: `audit-callers-${crypto.randomBytes(6).toString('hex')}@example.test`, name: 'Audit callers' },
      select: { id: true },
    })
  ).id
}, 60_000)

afterAll(async () => {
  await prisma.aiFunction.deleteMany({ where: { projectId: { in: projects } } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: { in: projects } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

it('fails on a function that falls back to the user the request names, and says which', async () => {
  const id = await project([
    { name: 'create-booking', code: CREATE_BOOKING, triggerType: 'manual' },
    { name: 'my-bookings', code: MY_BOOKINGS, triggerType: 'manual' },
  ])
  const report = await auditGeneratedAPIs(id, 'readiness-check')

  expect(report.passed).toBe(false)
  expect(report.criticalCount).toBe(1)
  expect(report.findings.filter((f) => f.severity === 'critical')).toEqual([
    expect.objectContaining({
      category: 'Caller Identity From Request',
      location: 'Function /create-booking',
      evidence: 'const effectiveUserId = callerId || user_id;',
    }),
  ])
  expect(report.summary).toMatch(/^Security audit FAILED: 1 critical, 0 high/)
  expect(report.checks.find((c) => c.label === 'No critical security issues')).toMatchObject({ status: 'fail' })
}, 60_000)

it('passes a project whose functions take the user from a verified token, and counts functions', async () => {
  const id = await project([
    { name: 'my-bookings', code: MY_BOOKINGS, triggerType: 'manual' },
    { name: 'on-booking', code: ON_BOOKING, triggerType: 'on_db_insert' },
  ])
  const report = await auditGeneratedAPIs(id, 'readiness-check')

  expect(report).toMatchObject({ passed: true, criticalCount: 0, highCount: 0, endpointsAudited: 2, findings: [] })
  expect(report.summary).toBe('Security audit passed: score 100/100, 2 functions audited, 0 low/medium advisory findings')
}, 60_000)

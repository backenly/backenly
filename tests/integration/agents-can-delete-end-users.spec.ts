/**
 * AN AGENT CAN DELETE AN END USER, ONCE A PERSON APPROVES IT
 * =========================================================
 *
 * Production audit, 2026-12-04 (K9): an agent tested its rules with two
 * throwaway accounts, then could not delete them: the auth tool could block a
 * user but had no delete, and the admin users API deletes only with a
 * service-role key. Now `auth { action: "delete_user" }` deletes an account
 * the way the admin users API does (lib/services/end-user-admin.ts
 * adminDeleteUser). It is destructive, so it waits for a person's approval,
 * and its card names the account by its email.
 *
 * Real database, the real agent tool route and the real approvals.
 */

jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'BUILDER' }) }
})

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { decideApproval, listApprovals } from '@/lib/mcp/approvals'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { POST } from '@/app/api/mcp/tool/route'

let ownerId: string
let projectId: string
let schema: string
let RW: string
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

async function call(tool: string, args: Record<string, unknown>) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': RW },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

async function account(email: string): Promise<string> {
  const [row] = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "${schema}"."users" (email, password) VALUES ($1, 'x') RETURNING id::text AS id`,
    email,
  )
  return row.id
}

const exists = async (id: string) =>
  (await prisma.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${schema}"."users" WHERE id = $1::uuid`, id)).length > 0

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (await prisma.user.create({
    data: { email: `delete-users-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'delete users' },
  })).id
  const project = await createProvisionedProject({ name: 'agents-delete-end-users', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
  await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: false } })
  await ensureAuthUsersTable(projectId, { email: null })
  RW = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'agent', keyPrefix: RW.slice(0, 12), keyHash: hashApiKey(RW), userId: ownerId, projectId,
      scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })
}, 180_000)

afterAll(async () => {
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool()
}, 120_000)

it('waits for a person, with a card that names the account by its email', async () => {
  const id = await account('throwaway-one@example.test')

  const parked = await call('auth', { action: 'delete_user', userId: id })

  expect(parked.body.approval?.id).toBeTruthy()
  expect(await exists(id)).toBe(true)
  const card = (await listApprovals(projectId)).find((a: any) => a.id === parked.body.approval.id) as any
  expect(JSON.stringify(card)).toContain('throwaway-one@example.test')
  expect(JSON.stringify(card)).toContain('cannot be put back')
}, 120_000)

it('once approved, deletes the account', async () => {
  const id = await account('throwaway-two@example.test')
  const parked = await call('auth', { action: 'delete_user', email: 'throwaway-two@example.test' })
  expect(parked.body.approval?.id).toBeTruthy()

  const decided = await decideApproval({ projectId, approvalId: parked.body.approval.id, approverUserId: ownerId, decision: 'approve' })

  expect(decided.ok).toBe(true)
  expect(await exists(id)).toBe(false)
}, 120_000)

it('keeps an account rows of the app still point at, and says why', async () => {
  const id = await account('has-orders@example.test')
  await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}"."orders" (id serial PRIMARY KEY, user_id uuid REFERENCES "${schema}"."users"(id))`)
  await prisma.$executeRawUnsafe(`INSERT INTO "${schema}"."orders" (user_id) VALUES ($1::uuid)`, id)
  const parked = await call('auth', { action: 'delete_user', userId: id })

  const decided = await decideApproval({ projectId, approvalId: parked.body.approval.id, approverUserId: ownerId, decision: 'approve' })

  expect(JSON.stringify(decided)).toContain('still reference')
  expect(await exists(id)).toBe(true)
}, 120_000)

it('deletes nothing when the id and the email name two accounts, and its card says so', async () => {
  // The card named the call's email while the delete took its userId first:
  // approved as one account, the call deleted the other.
  const shown = await account('shown-on-the-card@example.test')
  const other = await account('named-by-its-id@example.test')
  const parked = await call('auth', { action: 'delete_user', email: 'shown-on-the-card@example.test', userId: other })
  expect(parked.body.approval?.id).toBeTruthy()
  const card = (await listApprovals(projectId)).find((a: any) => a.id === parked.body.approval.id) as any
  expect(JSON.stringify(card)).toContain('name two different users')

  const decided = await decideApproval({ projectId, approvalId: parked.body.approval.id, approverUserId: ownerId, decision: 'approve' })

  expect(JSON.stringify(decided)).toContain('name two different users')
  expect(await exists(shown)).toBe(true)
  expect(await exists(other)).toBe(true)
}, 120_000)

it('deletes nothing for an id that is not text, and its card says why', async () => {
  // The card read only text, so an id in a list named no one, while the delete turned it into the id.
  const id = await account('id-in-a-list@example.test')
  const parked = await call('auth', { action: 'delete_user', userId: [id] })
  if (parked.body.approval?.id) {
    const card = (await listApprovals(projectId)).find((a: any) => a.id === parked.body.approval.id) as any
    expect(JSON.stringify(card)).toContain('must each be text')
    const decided = await decideApproval({ projectId, approvalId: parked.body.approval.id, approverUserId: ownerId, decision: 'approve' })
    expect(JSON.stringify(decided)).toContain('must each be text')
  } else {
    // Refused at the door instead, which is as good.
    expect(parked.status).toBeGreaterThanOrEqual(400)
  }
  expect(await exists(id)).toBe(true)
}, 120_000)

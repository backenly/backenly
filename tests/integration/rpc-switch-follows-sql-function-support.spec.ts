/**
 * THE /rpc SWITCH FOLLOWS WHETHER THE DATABASE CAN HOLD FUNCTIONS
 * ===============================================================
 *
 * A project's own SQL functions need the installer's helpers in its database
 * (scripts/sql/sql-functions.sql). Where they are missing there is nothing the
 * app could call, so the setting says so and cannot be turned on, and
 * apply_migration says functions are not available on this database yet.
 * Turning the setting off always works, and a project whose own migrations
 * make its functions keeps the switch.
 */

let currentUserId = ''
let helpersInstalled = false

// The route's own logic, with the session and role checks it is wrapped in
// standing in: they read next/headers, which jest does not provide. The floor
// it asks for is recorded, so a change to who may switch it is seen here.
const floors: unknown[] = []
jest.mock('@/lib/middleware/projectValidation', () => ({
  withProjectValidation: async (_req: unknown, handler: (v: { projectId: string; userId: string }) => unknown, opts: unknown) => {
    floors.push(opts)
    return handler({ projectId: currentProjectId, userId: currentUserId })
  },
}))
let currentProjectId = ''
jest.mock('@/lib/sql-functions/role', () => {
  const actual = jest.requireActual('@/lib/sql-functions/role')
  return { ...actual, sqlFunctionsAvailable: async () => helpersInstalled }
})

import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { refusedSqlFunctionSteps } from '@/lib/mcp/apply-migration'
import { parseMigration } from '@/lib/mcp/migration-parser'

let ownerId = ''
let projectId = ''

function req(method: string, body?: unknown): any {
  return {
    method,
    url: `http://localhost:3000/api/projects/${projectId}/rpc`,
    nextUrl: { pathname: `/api/projects/${projectId}/rpc` },
    headers: new Headers(),
    cookies: { get: () => undefined },
    json: async () => body ?? {},
  }
}

async function route() {
  return import('@/app/api/projects/[id]/rpc/route')
}

beforeAll(async () => {
  ownerId = (await prisma.user.create({ data: { email: `rpc-switch-${randomUUID()}@test.invalid`, name: 'Ada Owner' }, select: { id: true } })).id
  projectId = (await prisma.project.create({ data: { name: `rpc-switch-${randomUUID().slice(0, 8)}`, userId: ownerId }, select: { id: true } })).id
  currentUserId = ownerId
  currentProjectId = projectId
}, 60_000)

afterAll(async () => {
  await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
})

describe('where the database cannot hold functions', () => {
  beforeEach(async () => {
    helpersInstalled = false
    await prisma.project.update({ where: { id: projectId }, data: { rpcEnabled: false, securityMode: 'managed' } })
  })

  it('says so, and why', async () => {
    const res: any = await (await route()).GET(req('GET'))
    const body = await res.json()
    expect(body).toMatchObject({ enabled: false, available: false })
    expect(body.unavailableReason).toContain("SQL functions are not available on this project's database yet")
  })

  it('refuses to turn the setting on, and leaves it off', async () => {
    const res: any = await (await route()).PUT(req('PUT', { enabled: true }))
    expect(floors[floors.length - 1]).toEqual({ floor: 'administer' })
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('SQL_FUNCTIONS_UNAVAILABLE')
    const row = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { rpcEnabled: true } })
    expect(row.rpcEnabled).toBe(false)
  })

  it('turns a setting that is on off', async () => {
    await prisma.project.update({ where: { id: projectId }, data: { rpcEnabled: true } })
    const res: any = await (await route()).PUT(req('PUT', { enabled: false }))
    expect(res.status).toBe(200)
    expect((await res.json()).enabled).toBe(false)
  })

  it('keeps the switch for a project whose own migrations make its functions', async () => {
    await prisma.project.update({ where: { id: projectId }, data: { securityMode: 'customer' } })
    const res: any = await (await route()).PUT(req('PUT', { enabled: true }))
    expect(res.status).toBe(200)
    expect((await res.json()).available).toBe(true)
  })

  it('has apply_migration say functions are not available on this database yet, before anything runs', async () => {
    const refused = await refusedSqlFunctionSteps(projectId, parseMigration(`CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`))
    expect(refused).toMatchObject({ ok: false, code: 'SQL_FUNCTIONS_UNAVAILABLE', applied: [] })
    expect(refused!.error).toContain("SQL functions are not available on this project's database yet")
    expect(refused!.error).toContain('functions { action: "deploy_code" }')
  })
})

describe('where the database can hold functions', () => {
  it('turns the setting on', async () => {
    helpersInstalled = true
    await prisma.project.update({ where: { id: projectId }, data: { rpcEnabled: false, securityMode: 'managed' } })
    const res: any = await (await route()).PUT(req('PUT', { enabled: true }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ enabled: true, available: true })
  })
})

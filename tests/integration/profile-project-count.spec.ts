/**
 * THE PROFILE'S "PROJECTS" COUNTS THE PROJECTS THE PERSON CAN OPEN
 * ================================================================
 * Settings → Profile showed `projectsCount` from lib/auth/platform-profile.ts,
 * which counted the projects the account owns: a project deleted and waiting
 * out its 7 days in Recently deleted was counted, and a project of a team the
 * person belongs to was not. The Projects page lists neither way round: it
 * lists the projects the person can open (the edition's access rule), without
 * the deleted ones. The count now asks the same rule.
 */

import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { getProjectResolver } from '@/lib/edition'
import { platformProfile } from '@/lib/auth/platform-profile'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

const savedEdition = process.env.BACKENLY_EDITION
let personId = ''
let teammateId = ''
const projectIds: string[] = []

async function project(userId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { id } = await prisma.project.create({
    data: { name: `profile-count-${randomUUID().slice(0, 8)}`, userId, ...extra },
    select: { id: true },
  })
  projectIds.push(id)
  return id
}

beforeAll(async () => {
  assertSafeTestDatabase()
  // Cloud: an account may have more than one project.
  process.env.BACKENLY_EDITION = 'cloud'
  personId = (await prisma.user.create({ data: { email: `profile-${randomUUID()}@test.invalid` }, select: { id: true } })).id
  teammateId = (await prisma.user.create({ data: { email: `teammate-${randomUUID()}@test.invalid` }, select: { id: true } })).id
}, 60_000)

afterAll(async () => {
  jest.restoreAllMocks()
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: { in: [personId, teammateId] } } }).catch(() => {})
  if (savedEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = savedEdition
})

it('leaves out a deleted project the person owns', async () => {
  await project(personId)
  await project(personId, { deletedAt: new Date(), purgeAfter: new Date(Date.now() + 7 * 86_400_000) })
  const found = await platformProfile(personId)
  expect(found?.profile.projectsCount).toBe(1)
})

it('counts a project the access rule lets the person open, as the Projects page lists it', async () => {
  // A team's project, owned by a teammate. Which team projects a member may
  // open is the edition's rule (Cloud's comes with its organizations); here
  // the rule is given the one membership, and the count must follow it.
  const teamProjects = [await project(teammateId), await project(teammateId)]
  const resolver = getProjectResolver()
  jest
    .spyOn(resolver, 'accessibleProjectsWhere')
    .mockImplementation(async (userId: string) => ({ OR: [{ userId }, { id: { in: teamProjects } }] }))
  const found = await platformProfile(personId)
  // The person's own live project and the team's two; never the deleted one.
  expect(found?.profile.projectsCount).toBe(3)
})

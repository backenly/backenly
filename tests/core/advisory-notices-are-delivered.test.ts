/**
 * WHAT A BACKGROUND PASS FILES, ITS OWNER IS TOLD, IN THE APP, ONCE A DAY
 * ======================================================================
 * The infrastructure scan, the architecture stage and frontend-backend
 * alignment each meant to tell the owner what they filed. Each wrote its notice
 * straight into platform_notifications with a `projectId` the table does not
 * have, and swallowed the error, so not one ever appeared. Now:
 *   - the notice is saved, through createPlatformNotification, and never emailed;
 *   - at most one per project and kind a day;
 *   - nothing writes notices except lib/notifications/platform.ts.
 *
 * Real database and the real infrastructure pass. The pass files a finding
 * here for a table larger than PostgreSQL's cache estimate, set small on its
 * connections (PGOPTIONS), as tests/core/partition-advice.test.ts does.
 */
const mockSendMail = jest.fn(async () => ({}))
jest.mock('@/lib/email/smtp-transport', () => {
  const actual = jest.requireActual('@/lib/email/smtp-transport')
  return { ...actual, buildEnvSmtpTransport: () => ({ sendMail: mockSendMail }) }
})

import fs from 'fs'
import path from 'path'
import { Pool } from 'pg'
import { prisma } from '@/lib/db/prisma'
import { runAndStoreInfraIntelligence } from '@/lib/ai/infra-intelligence'

let userId = ''
let projectId = ''
let schema = ''
const originalOptions = process.env.PGOPTIONS

const notices = () => prisma.platformNotification.findMany({ where: { userId } })

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { email: `advisory-${Date.now()}@example.test`, password: 'x', name: 'advisory' } })).id
  projectId = (await prisma.project.create({ data: { name: 'advisory-notices', userId } })).id
  schema = `workspace_${projectId}`
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`)
    await pool.query(`CREATE TABLE "${schema}".notes (id bigserial PRIMARY KEY, body text)`)
    await pool.query(`INSERT INTO "${schema}".notes (body) SELECT repeat('x', 200) FROM generate_series(1, 2000)`)
    await pool.query(`ANALYZE "${schema}".notes`)
  } finally {
    await pool.end()
  }
  // The pass's own connections: a 64 kB cache, which the notes table outgrows.
  process.env.PGOPTIONS = '-c effective_cache_size=64kB'
}, 60_000)

afterAll(async () => {
  if (originalOptions === undefined) delete process.env.PGOPTIONS
  else process.env.PGOPTIONS = originalOptions
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
  await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await pool.end()
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
})

describe('the infrastructure pass', () => {
  it('tells the owner in the app what it filed, and sends no email', async () => {
    await runAndStoreInfraIntelligence(projectId, userId)

    const filed = await prisma.healthFinding.findMany({ where: { projectId, type: { startsWith: 'infra_partition_' } } })
    expect(filed).toHaveLength(1)
    const sent = await notices()
    expect(sent).toHaveLength(1)
    expect(sent[0].type).toBe('autonomous_action')
    expect(sent[0].title).toBe('1 new infrastructure finding')
    expect(sent[0].body).toBe('Larger than the cache: notes. Details are on the Autonomy page.')
    expect(sent[0].metadata).toMatchObject({ projectId, source: 'infra_intelligence', findingCount: 1 })
    expect(mockSendMail).not.toHaveBeenCalled()
  }, 60_000)

  it('tells them at most once a day, however often it files something new', async () => {
    // The finding goes, and the next pass files it again as new.
    await prisma.healthFinding.deleteMany({ where: { projectId } })
    await runAndStoreInfraIntelligence(projectId, userId)
    expect(await prisma.healthFinding.count({ where: { projectId, type: { startsWith: 'infra_partition_' } } })).toBe(1)
    expect(await notices()).toHaveLength(1)
  }, 60_000)
})

describe('where notices are written', () => {
  it('only lib/notifications/platform.ts writes platform notifications', () => {
    // A write anywhere else skips the person's preferences and the table's own
    // fields: the three passes above each wrote one with a field it does not
    // have, and none was ever saved.
    const root = path.resolve(__dirname, '../..')
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.tsx?$/.test(entry.name) && /platformNotification\.create(Many)?\(/.test(fs.readFileSync(full, 'utf8'))) {
          offenders.push(path.relative(root, full))
        }
      }
    }
    for (const dir of ['lib', 'app', 'server']) if (fs.existsSync(path.join(root, dir))) walk(path.join(root, dir))
    expect(offenders).toEqual(['lib/notifications/platform.ts'])
  })
})

/**
 * A BACKFILL TELLS ITS OWNER ONCE, WHEN IT HAS FINISHED
 * =====================================================
 * A backfill runs as a chain of background jobs, one 1,000-row batch each,
 * each queuing the next (lib/structural-evolution/backfill-job.ts,
 * lib/autonomy/maintenance/primitives/backfill-job.ts). Every finished job
 * sent "Background job completed", so a 200,000-row table emailed its owner
 * about 200 times, one a minute, each saying "A evolution_backfill job
 * completed successfully", including a batch that had stopped.
 *
 *   - one notice, from the batch that reports the chain done, with its totals
 *     and no internal job name;
 *   - none from a batch that stopped;
 *   - any other background job still notifies as before.
 *
 * Real database: the owner, the project, the job rows and the notices are
 * real, and completeJob is the queue's own.
 */
import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { completeJob } from '@/lib/queue'

let ownerId = ''
let projectId = ''

async function job(type: string) {
  return prisma.backgroundJob.create({
    data: { projectId, type, status: 'running', payload: {}, maxAttempts: 3, startedAt: new Date() },
  })
}

const notices = () =>
  prisma.platformNotification.findMany({ where: { userId: ownerId, type: 'job_completed' }, orderBy: { createdAt: 'asc' } })

/** The bus delivers without waiting; give its handlers a moment to land. */
async function settle(expected: number) {
  for (let i = 0; i < 40; i++) {
    if ((await notices()).length >= expected) break
    await new Promise((r) => setTimeout(r, 50))
  }
  await new Promise((r) => setTimeout(r, 200))
}

beforeAll(async () => {
  ownerId = (await prisma.user.create({ data: { email: `backfill-${randomUUID()}@test.invalid`, name: 'Backfill Owner' } })).id
  // In-app only, so the suite never attempts mail.
  await prisma.notificationPreference.create({
    data: { userId: ownerId, type: 'job_completed', inAppEnabled: true, emailEnabled: false },
  })
  projectId = (await prisma.project.create({ data: { name: 'shop', userId: ownerId } })).id
})

beforeEach(async () => {
  await prisma.platformNotification.deleteMany({ where: { userId: ownerId } })
})

afterAll(async () => {
  await prisma.backgroundJob.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
})

describe('a chained backfill', () => {
  it('sends one notice, from the batch that finishes it, with the totals', async () => {
    const links = [await job('evolution_backfill'), await job('evolution_backfill'), await job('evolution_backfill')]
    await completeJob(links[0].id, { done: false, batches: 1, scanned: 1000, updated: 1000, cursor: 'order-1000' })
    await completeJob(links[1].id, { done: false, batches: 2, scanned: 2000, updated: 2000, cursor: 'order-2000' })
    await completeJob(links[2].id, { done: true, batches: 3, scanned: 2400, updated: 2400, cursor: 'order-2400' })
    await settle(1)

    const sent = await notices()
    expect(sent).toHaveLength(1)
    expect(sent[0].title).toBe('Backfill finished')
    expect(sent[0].body).toBe('The backfill for a change you approved has finished: 2,400 rows checked and 2,400 written, in 3 batches.')
    expect(sent[0].metadata).toMatchObject({ jobId: links[2].id, type: 'backfill', jobType: 'evolution_backfill', batches: 3 })
    expect(JSON.stringify(sent[0])).not.toContain('order-2400')
  })

  it('sends nothing for a batch that stopped', async () => {
    const link = await job('maintenance_backfill')
    await completeJob(link.id, { done: false, batches: 4, scanned: 4000, updated: 3100, refusal: 'the table changed shape' })
    await settle(1)
    expect(await notices()).toHaveLength(0)
  })
})

describe('any other background job', () => {
  it('still tells its owner it completed', async () => {
    const other = await job('email')
    await completeJob(other.id, { sent: true })
    await settle(1)
    const sent = await notices()
    expect(sent).toHaveLength(1)
    expect(sent[0].title).toBe('Background job completed')
  })
})

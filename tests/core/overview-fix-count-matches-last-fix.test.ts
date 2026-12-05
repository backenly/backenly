/**
 * THE LOOP'S FIX COUNT AND ITS "LAST FIX" COUNT THE SAME FIXES
 * ===========================================================
 * Overview's Self-healing loop showed "Fix 0 in 30 days" beside "Last fix 1
 * min ago" after a person approved two of Backenly's held fixes (4 Dec
 * report). The count was scoreboard.autonomousFixes, the fixes the loop
 * applied on its own (HEALTH_AUTO_FIXED and its siblings in audit_logs); the
 * time was the newest of appliedChanges, every finding that ended applied
 * (status auto_fixed), approved ones included.
 *
 * The scoreboard now also counts every fix applied in the window, on its own
 * or after approval, from those same findings (appliedFixes), with how many
 * were re-checked and confirmed (appliedFixesVerified). autonomousFixes keeps
 * its meaning for the readers that ask for the loop's own fixes.
 */

import { PrismaClient } from '@prisma/client'
import { randomUUID } from 'crypto'
import { buildTrustReport } from '@/lib/autonomy/trust-report'

const prisma = new PrismaClient()
const userId = randomUUID()
const projectId = randomUUID()
const MINUTE = 60_000

async function fixed(minutesAgo: number, verification?: string): Promise<void> {
  await prisma.healthFinding.create({
    data: {
      projectId,
      type: 'missing_index',
      severity: 'warning',
      status: 'auto_fixed',
      autoFixed: true,
      detectedAt: new Date(Date.now() - (minutesAgo + 5) * MINUTE),
      fixAppliedAt: new Date(Date.now() - minutesAgo * MINUTE),
      details: { tableName: 'orders', ...(verification ? { rollbackData: { verification } } : {}) },
    },
  })
}

beforeAll(async () => {
  await prisma.user.create({ data: { id: userId, email: `fix-count-${userId}@test.invalid` } })
  await prisma.project.create({ data: { id: projectId, name: 'overview-fix-count', userId } as any })
  // Two fixes a person approved a minute ago: findings applied, no HEALTH_AUTO_FIXED rows.
  await fixed(1, 'confirmed')
  await fixed(2, 'unverified')
  // One applied long before the window: in the list of applied changes, not in the count.
  await fixed(45 * 24 * 60, 'confirmed')
}, 60_000)

afterAll(async () => {
  await prisma.healthFinding.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
  await prisma.$disconnect()
})

it('counts approved fixes beside the newest one, and how many were confirmed', async () => {
  const report = await buildTrustReport(projectId)
  expect(report.scoreboard.autonomousFixes).toBe(0)
  expect(report.scoreboard.appliedFixes).toBe(2)
  expect(report.scoreboard.appliedFixesVerified).toBe(1)
  const newest = Math.max(...report.appliedChanges.map((c) => Date.parse(c.at)))
  expect(Date.now() - newest).toBeLessThan(2 * MINUTE)
})

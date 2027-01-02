/**
 * The first build: the one change a coding agent may make to a protected
 * production without a preview branch and a merge.
 *
 * Production is protected so an agent never changes a working backend unseen
 * (./protection.ts). A project nobody has built anything in has no working
 * backend to protect, and there the same steps (a branch, a diff, a merge
 * request, an approval) only stood between a new person and their first table:
 * the first thing every agent met was a refusal.
 *
 * So a person may say yes, once, in advance. What that yes covers is exactly
 * what the project's first merge would have carried to production:
 *
 *   - one apply_migration without a branchId, while the project is empty, with
 *     the endpoints Backenly itself generates for a table it creates;
 *   - the first access rules of the tables that migration made, while they
 *     hold no rows, within FINISH_WITHIN_MS of it starting.
 *
 * What it does not change:
 *
 *   - someone has to say it. Nothing defaults to yes, only a project admin can
 *     (the right that approves a merge), and it is written to the audit log;
 *   - the migration runs through the same governed path as a merge
 *     (lib/mcp/apply-migration.ts): checked whole before any of it runs,
 *     checkpointed, verified after, recorded in History and restorable there;
 *   - what waits for a person on any project still waits: dropping or retyping
 *     anything (REVIEWED_BEFORE_PRODUCTION), deleting, publishing, function
 *     code, and a rule that opens a table to people who are not signed in or
 *     lets a signed-in user write a row without naming who they are;
 *   - the second change is governed as every later one is. The yes is used up
 *     by the migration that succeeds, and a project with anything in it cannot
 *     be given one.
 *
 * Backenly Cloud only, like protection itself.
 */

import { prisma } from '@/lib/db/prisma'
import { isCloudEdition } from '@/lib/edition/cloud-only'
import { isProductionProtected } from '@/lib/branches/protection'

/** An unused yes older than this is asked for again. */
export const AUTHORIZED_FOR_MS = 7 * 24 * 60 * 60_000
/** How long a first build that stopped part-way may be finished, and its tables given their rules. */
export const FINISH_WITHIN_MS = 30 * 60_000
/** An attempt that never reported back (the process went away) is over after this. */
const ATTEMPT_LOST_MS = 10 * 60_000

/**
 *   unavailable  not on offer: self-hosted, unprotected, or something is built already
 *   offered      an empty protected project nobody has said yes for
 *   authorized   said yes, not used
 *   building     an attempt is running, or one stopped part-way and may be finished
 *   done         used
 */
export type FirstBuildState = 'unavailable' | 'offered' | 'authorized' | 'building' | 'done'

type Grant = NonNullable<Awaited<ReturnType<typeof readGrant>>>

const readGrant = (projectId: string) => prisma.firstBuildGrant.findUnique({ where: { projectId } })

const expired = (g: Grant, now: number) => g.status === 'authorized' && !g.startedAt && now - g.authorizedAt.getTime() > AUTHORIZED_FOR_MS

/** The tables in a project's production schema, Backenly's own (`users`, `_…`) left out. */
async function ownTables(projectId: string): Promise<{ tables: string[]; endUsers: boolean }> {
  const { workspaceRawClient } = await import('@/lib/data-plane/regional')
  const { workspaceSchemaName } = await import('@/lib/security/workspace-schema')
  const schema = workspaceSchemaName(projectId)
  const db = await workspaceRawClient(projectId)
  const rows = await db.$queryRaw<Array<{ name: string }>>`
    SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`
  const names = rows.map((r) => r.name)
  const endUsers = names.includes('users') && (await hasRows(projectId, 'users'))
  return { tables: names.filter((n) => n !== 'users' && !n.startsWith('_')), endUsers }
}

/**
 * Whether a table holds any row at all. Read as the project's owner: every
 * table Backenly makes has row-level security, and a read without a claim sees
 * none of its rows, which would call a full table empty.
 */
async function hasRows(projectId: string, table: string): Promise<boolean> {
  const { queryWorkspaceAsOwner } = await import('@/lib/services/workspace-pool')
  const { quoteIdent } = await import('@/lib/security/workspace-schema')
  const found = await queryWorkspaceAsOwner(projectId, `SELECT 1 FROM ${quoteIdent(table)} LIMIT 1`)
  return found.length > 0
}

/**
 * Whether nothing has been built here: no table of its own, nobody signed up,
 * no function, no open preview branch, never published. Read from the live
 * catalog, not Backenly's registry, because a table made over a direct database
 * connection is a backend too. Sign-in being on, and an empty bucket, do not
 * count: an agent turns them on in either order with its first tables.
 */
export async function isEmptyProject(projectId: string): Promise<boolean> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      deployedAt: true,
      deletedAt: true,
      _count: { select: { aiFunctions: true } },
    },
  })
  if (!project || project.deletedAt || project.deployedAt || project._count.aiFunctions > 0) return false
  if ((await prisma.workspaceBranch.count({ where: { projectId, status: 'active' } })) > 0) return false
  const { tables, endUsers } = await ownTables(projectId)
  return tables.length === 0 && !endUsers
}

export async function firstBuildState(projectId: string, now: number = Date.now()): Promise<FirstBuildState> {
  if (!isCloudEdition()) return 'unavailable'
  const grant = await readGrant(projectId)
  if (grant?.status === 'done') return 'done'
  if (!(await isProductionProtected(projectId))) return 'unavailable'
  if (grant && (grant.status === 'retry' || grant.status === 'building')) {
    return grant.startedAt && now - grant.startedAt.getTime() < FINISH_WITHIN_MS ? 'building' : 'unavailable'
  }
  if (!(await isEmptyProject(projectId))) return 'unavailable'
  return grant && !expired(grant, now) ? 'authorized' : 'offered'
}

/** Whether an agent's next migration may go straight to production. Cheap when nobody said yes. */
export async function firstBuildAuthorized(projectId: string): Promise<boolean> {
  if (!isCloudEdition()) return false
  const grant = await readGrant(projectId)
  if (!grant || grant.status === 'done') return false
  const state = await firstBuildState(projectId)
  return state === 'authorized' || state === 'building'
}

/** The tables the first build made, once it has. */
export async function firstBuildTables(projectId: string): Promise<string[]> {
  return (await readGrant(projectId))?.tables ?? []
}

/** A person says yes. The caller has checked they administer the project. */
export async function authorizeFirstBuild(projectId: string, userId: string): Promise<FirstBuildState> {
  const state = await firstBuildState(projectId)
  if (state !== 'offered') return state
  const yes = { authorizedById: userId, authorizedAt: new Date(), status: 'authorized', startedAt: null, attemptedAt: null }
  await prisma.firstBuildGrant.upsert({ where: { projectId }, create: { projectId, ...yes }, update: yes })
  await audit(projectId, userId, 'FIRST_BUILD_AUTHORIZED')
  return 'authorized'
}

/** Takes the yes back, while it is unused. */
export async function withdrawFirstBuild(projectId: string, userId: string): Promise<FirstBuildState> {
  const { count } = await prisma.firstBuildGrant.deleteMany({ where: { projectId, status: 'authorized', startedAt: null } })
  if (count > 0) await audit(projectId, userId, 'FIRST_BUILD_WITHDRAWN')
  return firstBuildState(projectId)
}

/**
 * Take the yes for one migration. False when there is none to take, and the
 * caller then answers as protection always has. The row moves with a compare on
 * what was read, so two migrations sent at once cannot both take it.
 */
export async function claimFirstBuild(projectId: string, now: Date = new Date()): Promise<boolean> {
  if (!isCloudEdition()) return false
  const grant = await readGrant(projectId)
  if (!grant || grant.status === 'done' || expired(grant, now.getTime())) return false
  const at = now.getTime()
  if (grant.status === 'building' && grant.attemptedAt && at - grant.attemptedAt.getTime() < ATTEMPT_LOST_MS) return false
  // Finishing what an earlier attempt left part-done: the project is no longer empty, and only for a while.
  const finishing = grant.startedAt !== null
  if (finishing ? at - grant.startedAt!.getTime() >= FINISH_WITHIN_MS : !(await isEmptyProject(projectId))) return false
  const { count } = await prisma.firstBuildGrant.updateMany({
    where: { projectId, status: grant.status, attemptedAt: grant.attemptedAt },
    data: { status: 'building', attemptedAt: now },
  })
  return count === 1
}

/**
 * Run the claimed migration and record how it ended, whichever way it ends. A
 * record that cannot be written is logged and never replaces the migration's
 * own answer; the attempt then counts as lost after ATTEMPT_LOST_MS.
 */
export async function settlingFirstBuild<T extends { ok: boolean }>(
  projectId: string,
  migrate: () => Promise<T>,
): Promise<T> {
  let outcome: T | null = null
  try {
    outcome = await migrate()
    return outcome
  } finally {
    await settleFirstBuild(projectId, {
      ok: outcome?.ok === true,
      changeId: (outcome as { change?: { id: string } } | null)?.change?.id,
    }).catch((err) => console.error(`[first-build] ${projectId}: not settled: ${err?.message}`))
  }
}

/**
 * How the claimed attempt ended. A success uses the yes up. An attempt that
 * changed nothing (refused, waiting for a person, or restored) gives it back.
 * One that stopped with part of it in effect may be finished within
 * FINISH_WITHIN_MS, since half a schema is no use to anyone.
 */
export async function settleFirstBuild(
  projectId: string,
  outcome: { ok: boolean; changeId?: string | null },
  now: Date = new Date(),
): Promise<void> {
  const grant = await readGrant(projectId)
  if (!grant || grant.status !== 'building') return
  // What is there now, not what the migration says it did: an attempt that threw says nothing.
  const { tables } = await ownTables(projectId)
  if (outcome.ok) {
    await prisma.firstBuildGrant.update({
      where: { projectId },
      data: { status: 'done', startedAt: grant.startedAt ?? now, finishedAt: now, tables, changeId: outcome.changeId ?? null },
    })
    return
  }
  await prisma.firstBuildGrant.update({
    where: { projectId },
    data: tables.length > 0 ? { status: 'retry', startedAt: grant.startedAt ?? now, tables } : { status: 'authorized', startedAt: null },
  })
}

// ── The first tables' access rules ────────────────────────────────────────────

/** A predicate that says who the caller is: their own id, not their role or that they are signed in at all. */
const NAMES_THE_CALLER = /\bbackenly_jwt_claim\s*\(\s*'sub'\s*\)|\bauth\.uid\s*\(\s*\)/i
/** What could let a row past that says nothing of them. Read as text, so it errs towards asking a person. */
const LETS_OTHERS_IN = /\bor\b|\btrue\b|\bnot\b|<>|!=/i

const predicates = (rule: unknown): string[] => {
  if (typeof rule === 'string') return [rule]
  if (!rule || typeof rule !== 'object') return []
  const { using, check } = rule as { using?: unknown; check?: unknown }
  return [using, check].filter((p): p is string => typeof p === 'string')
}

/**
 * Whether a set_rls is ordinary enough to go with the first build: for signed-in
 * users only, and every write names the caller. Anything wider is a person's to
 * approve, on a new project as on any other.
 */
export function rulesKeepToTheCaller(args: Record<string, unknown>): boolean {
  if (args.role !== undefined && args.role !== null && args.role !== 'authenticated') return false
  for (const command of ['insert', 'update', 'delete'] as const) {
    if (args[command] === undefined || args[command] === null) continue
    const said = predicates(args[command])
    if (said.length === 0 || !said.every((p) => NAMES_THE_CALLER.test(p) && !LETS_OTHERS_IN.test(p))) return false
  }
  return true
}

/** Whether a set_rls without a branch is part of the first build, rather than a change to wait for a person. */
export async function rulesRideFirstBuild(
  projectId: string,
  args: Record<string, unknown>,
  now: number = Date.now(),
): Promise<boolean> {
  if (!isCloudEdition()) return false
  const table = typeof args.tableName === 'string' ? args.tableName.trim() : ''
  if (!table || !rulesKeepToTheCaller(args)) return false
  const grant = await readGrant(projectId)
  if (!grant?.startedAt || now - grant.startedAt.getTime() >= FINISH_WITHIN_MS || !grant.tables.includes(table)) return false
  return !(await hasRows(projectId, table))
}

async function audit(projectId: string, userId: string, action: string): Promise<void> {
  await prisma.auditLog.create({
    data: { projectId, userId, action, type: 'branch', details: JSON.stringify({ at: new Date().toISOString() }), timestamp: new Date() },
  })
}

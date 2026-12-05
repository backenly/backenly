/**
 * Project and account deletion — the one place either is allowed to happen.
 *
 * ── THE BUG THIS REPLACES ───────────────────────────────────────────────────
 *
 * `DELETE /api/projects/[id]` called `prisma.project.delete` and stopped.
 * `DELETE /api/auth/delete-account` called `project.deleteMany` then
 * `user.delete`. Neither dropped `workspace_<projectId>`, so every deleted
 * project left its tables, its rows, and its end-users' records resident in
 * PostgreSQL forever — with the Prisma row that named them gone, so nothing
 * could find them afterwards. The helper that drops the schema existed
 * (lib/billing/sandbox.ts) but was wired only to sandbox expiry.
 *
 * ── WHY ONE TRANSACTION ─────────────────────────────────────────────────────
 *
 * The workspace schemas and the Prisma tables live in the same PostgreSQL
 * database, and PostgreSQL DDL is transactional. So `DROP SCHEMA` and
 * `project.delete` can be a single atomic unit, which removes the entire class
 * of half-deleted states rather than managing them.
 *
 * That matters most in the direction people forget. Dropping first and deleting
 * the row second, non-transactionally, has an unrecoverable failure: the data is
 * gone and the row that pointed at it survives. There is no compensating action
 * for a dropped schema. Inside a transaction that outcome cannot occur — a
 * failure at any point leaves the project exactly as it was, and the user
 * retries.
 *
 * There is deliberately no per-schema error handling. Catching a failed drop and
 * continuing would produce precisely the silent partial deletion this module
 * exists to end.
 *
 * One exception: a schema PostgREST serves stops being served inside the
 * transaction and is dropped at least two minutes later, from a row the
 * transaction writes (lib/postgrest/retire-schema.ts). Dropped at once, a cache
 * rebuild still reading it failed and answered 503 to every request. The
 * project's logins cannot log in from the deletion on, and are dropped with it
 * (lib/projects/logins.ts).
 *
 * ── A PROJECT IN ANOTHER REGION ─────────────────────────────────────────────
 *
 * Its schemas and its logins live in its region's database cluster, which no
 * transaction on the platform database can reach. They are dropped first, in
 * their region, in a transaction of their own (dropRegionalProjectData); the
 * platform transaction follows. Two databases cannot commit as one, so the order
 * is chosen to leave only a retryable state: a failure between the two leaves a
 * project row with nothing behind it in its region, never regional data with no
 * row pointing at it.
 *
 * ── A PROJECT WITH A DATABASE OF ITS OWN ────────────────────────────────────
 *
 * Its schemas are the whole of its database (lib/data-plane/project-databases.ts),
 * so the database is dropped instead, first, as a region's data is: its schemas
 * are read there to refuse any this module does not recognise, its logins are
 * made unable to log in there, the database is dropped, and then its logins,
 * which belong to the whole instance, are dropped from the database the data
 * instance's connection names (dataInstanceRawClient). The platform
 * transaction follows. Nothing is kept for PostgREST: the project's PostgREST
 * serves that database alone.
 *
 * ── WHY AN OUTBOX ───────────────────────────────────────────────────────────
 *
 * Backups and storage objects cannot join that transaction. The job row that
 * records the remaining work is written INSIDE it, so it commits atomically with
 * the deletion: if the transaction rolls back there is no job, and if it commits
 * the job exists even when the process dies one instruction later.
 *
 * It reuses `BackgroundJob`, which already has attempts, backoff, dead-lettering
 * and a worker running every minute. Two properties make it correct here rather
 * than merely convenient: `projectId` is a plain column with no relation to
 * Project, so the cascade cannot delete the job that describes the cleanup; and
 * the table already exists in every deployed schema, so this needs no migration.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import {
  dataInstanceRawClient,
  databaseClient,
  databaseOfRecord,
  projectDatabase,
  regionOfRecord,
  regionRawClient,
  type ProjectDatabase,
  type WorkspaceRawClient,
} from '@/lib/data-plane/regional'
import { dropProjectDatabase, projectDatabaseExists } from '@/lib/data-plane/project-databases'
import { serviceRegion } from '@/lib/data-plane/serving'
import { HOME_REGION, type CloudRegionId } from '@/lib/regions'
import {
  assertValidProjectId,
  isProjectOwnedSchema,
  projectSchemaPrefix,
  workspaceSchemaName,
} from '@/lib/security/workspace-schema'
import { CHANNEL_TABLE_EXISTS_SQL, DELETE_CHANNELS_SQL } from '@/lib/realtime/channel-sql'
import { purgeProjectExternals } from '@/lib/projects/purge'
import { forgetPoolerLogins } from '@/lib/services/direct-access'
import { PURGE_JOB_TYPE, PURGE_STATUS } from '@/lib/queue'
import { purgeAccountState } from '@/lib/usage/account'
import { confirmPropagation, type Propagation } from '@/lib/auth-projection/confirm'
import { dropOrRetireSchemas, scheduleSchemaDrop } from '@/lib/postgrest/retire-schema'
import {
  dropLogins,
  isSqlFunctionRole,
  loginsRetirable,
  projectLoginNames,
  recordRetiredLogins,
  retireLogins,
  type RetiredLogins,
} from '@/lib/projects/logins'

export { PURGE_JOB_TYPE, PURGE_STATUS }

/**
 * Above this, an account delete stops being an interactive request and starts
 * being a batch job holding locks on dozens of schemas. Nobody is near it, so
 * the guard refuses loudly instead of us building a queue nothing uses yet.
 */
export const ACCOUNT_DELETE_INLINE_MAX = 25

/** Bounds the transaction so a lock fight fails fast instead of pinning a request. */
const LOCK_TIMEOUT = '5s'
const STATEMENT_TIMEOUT = '30s'
const TRANSACTION_TIMEOUT_MS = 60_000
const TRANSACTION_MAX_WAIT_MS = 10_000

export class TooManyProjectsError extends Error {
  constructor(count: number) {
    super(`Account has ${count} projects, above the inline delete limit of ${ACCOUNT_DELETE_INLINE_MAX}`)
    this.name = 'TooManyProjectsError'
  }
}

export class ProjectCreatedDuringDeletionError extends Error {
  constructor(projectId: string) {
    super(`Project ${projectId} was created in another region while its account was being deleted; retry the deletion`)
    this.name = 'ProjectCreatedDuringDeletionError'
  }
}

export class UnknownProjectSchemaError extends Error {
  constructor(schemaName: string) {
    super(`Refusing to delete: unrecognised schema in project namespace: ${schemaName.slice(0, 80)}`)
    this.name = 'UnknownProjectSchemaError'
  }
}

export interface DeletionResult {
  projectIds: string[]
  /** Schemas dropped, in the order they were dropped. */
  schemasDropped: string[]
  /**
   * Schemas PostgREST served: no longer served from the deletion on, and
   * dropped at least two minutes later by their region's pass, with the
   * project's logins (lib/postgrest/retire-schema.ts).
   */
  schemasRetired: string[]
  /** BackgroundJob ids written inside the transaction, one per project. */
  purgeJobIds: string[]
  /** False when the post-commit purge attempt failed and was left to the worker. */
  externalPurgeCompleted: boolean
  /**
   * Logins kept as NOLOGIN with no password instead of dropped, because
   * something outside the project's database still names them (see dropLogins).
   * They cannot authenticate. Each is audited as DATABASE_LOGIN_RETIRED with the
   * deletion and logged as [LoginRetired], and stays until an operator removes
   * what names it and drops it.
   */
  retiredLogins: string[]
  /**
   * The logins of a project whose schemas are dropped later (schemasRetired):
   * unable to log in from the deletion on (NOLOGIN, no password, sessions
   * ended), and dropped by the same pass as the schemas. One that something
   * outside the database still names is retired then instead, and audited as
   * DATABASE_LOGIN_RETIRED by the pass.
   */
  loginsDroppedLater: string[]
  /**
   * Whether the project's region has the deletion yet, for a single project
   * kept outside the home region (lib/auth-projection/confirm.ts). Unset for an
   * account deletion, whose projects' deletions are delivered all the same.
   */
  propagation?: Propagation
}

type Tx = Prisma.TransactionClient

/**
 * Every schema this project owns, read from the catalog rather than inferred.
 *
 * Reading `pg_namespace` instead of enumerating known naming conventions is
 * deliberate. The conventions are spread across three modules — the canonical
 * name, `_br_<name>` branches, `_staging` — and a fourth added later would
 * silently start orphaning again. More importantly it also catches schemas whose
 * registry row was already lost to the original bug, which are exactly the ones
 * nothing else can find.
 *
 * `left(nspname, length($2)) = $2` rather than LIKE: `_` is a single-character
 * wildcard in LIKE and `workspace_` is full of them, so a LIKE pattern here
 * would need escaping to be correct and would be a quiet cross-tenant match if
 * anyone got the escaping wrong. Both parameters are bound values, never
 * identifiers, so this query cannot be injected.
 *
 * That includes what a move to a database of its own left behind in the
 * database the project moved out of, `workspace_<id>_moved<epoch>[_<n>]`
 * (movedSchemaName in lib/security/workspace-schema.ts), which the allowlist
 * admits as the project's own. Exported for that move
 * (lib/data-plane/tenancy-migration.ts), which dumps exactly this list.
 */
export async function resolveProjectSchemas(tx: Pick<Tx, '$queryRaw'>, projectId: string): Promise<string[]> {
  assertValidProjectId(projectId)

  const canonical = workspaceSchemaName(projectId)
  const prefix = projectSchemaPrefix(projectId)

  const rows = await tx.$queryRaw<{ nspname: string }[]>`
    SELECT nspname FROM pg_namespace
    WHERE nspname = ${canonical}
       OR left(nspname, length(${prefix})) = ${prefix}
    ORDER BY nspname
  `

  const schemas = rows.map((r) => r.nspname)

  // Anything inside the project's namespace that does not match the allowlist is
  // something we do not understand. Abort the whole deletion rather than skip
  // it: skipping would leave customer data behind under a name nobody is
  // looking for, which is the failure being fixed.
  for (const schema of schemas) {
    if (!isProjectOwnedSchema(projectId, schema)) {
      throw new UnknownProjectSchemaError(schema)
    }
  }

  return schemas
}

// ── Rows the Project cascade cannot reach ────────────────────────────────────
//
// Dozens of models carry a bare `projectId` column with no relation to
// Project, so `project.delete` left them behind: full DDL snapshots (rawDdl
// that can recreate the schema), PITR/state graph snapshots, MCP OAuth codes
// and access tokens, security events — after a deletion whose Settings copy
// says "every receipt". The list is DERIVED from the Prisma schema at module
// load, so a future model with a bare projectId is swept automatically instead
// of quietly joining the orphan class.
//
// Deliberately NOT swept:
const SWEEP_EXCLUDED: Record<string, string> = {
  // A session belongs to the USER; projectId only records which project was
  // open. Deleting the row would log the owner out mid-deletion — the pointer
  // is nulled instead.
  Session: 'nulled, not deleted',
  // Billed usage happened and is owed by the billing ACCOUNT. The ledger rows
  // must survive the project so the month still closes truthfully.
  UsageDaily: 'billing ledger',
  UsageMetric: 'billing ledger',
  // Platform telemetry about Backenly itself, not customer content.
  ProductEvent: 'platform telemetry',
  // The deletion itself, on its way to the project's region. The delete
  // trigger records it in this same transaction, and the region removes the
  // project and its keys from its authorization copy only when this row is
  // delivered (lib/auth-projection/deliver.ts). Swept here, the region would
  // never hear of the deletion while its copy stayed fresh, and the deleted
  // project's keys would keep working there. Delivered rows are pruned a day
  // later; they hold ids only.
  AuthProjectionChange: 'carries the deletion to its region',
}

/** Exported for the deletion test, which seeds and sweeps this exact list. */
export const ORPHANED_PROJECT_MODELS: string[] = Prisma.dmmf.datamodel.models
  .filter(
    (m) =>
      m.fields.some((f) => f.name === 'projectId' && f.kind === 'scalar') &&
      !m.fields.some((f) => f.kind === 'object' && f.type === 'Project') &&
      !(m.name in SWEEP_EXCLUDED),
  )
  .map((m) => m.name)

/**
 * Remove every row the cascade left behind. Runs AFTER the project (or user)
 * row is deleted, inside the same transaction: by then every cascade-covered
 * table is already empty, intra-model children (ApiUsageLog,
 * MaintenanceStepExecution) are gone with their parents, and whatever still
 * carries this projectId is precisely the orphan class being removed.
 */
async function sweepOrphanedProjectRows(tx: Tx, projectId: string): Promise<void> {
  await tx.session.updateMany({ where: { projectId }, data: { projectId: null } })
  for (const model of ORPHANED_PROJECT_MODELS) {
    const delegate = (tx as any)[model.charAt(0).toLowerCase() + model.slice(1)]
    await delegate.deleteMany({ where: { projectId } })
  }
}

/** The login roles the project's credentials name, read from the platform database. */
async function credentialRoleNames(db: Pick<Tx, 'databaseCredential' | 'project'>, projectId: string): Promise<string[]> {
  const credentials = (await db.databaseCredential.findMany({ where: { projectId }, select: { roleName: true } })).map(
    (r) => r.roleName,
  )
  // Not a credential, but dropped with them: the role the project's own SQL
  // functions run as, whose random name only the project row keeps.
  const project = await db.project.findUnique({ where: { id: projectId }, select: { sqlFunctionRole: true } })
  return project?.sqlFunctionRole ? [...credentials, project.sqlFunctionRole] : credentials
}

/**
 * Logins of one project and the database cluster they are on: the platform's
 * for a home project in its shared database, its region's otherwise, and for a
 * project with a database of its own, its region's data instance.
 */
type LoginGroup = RetiredLogins & { onDataInstance?: boolean }

/** Raw SQL on the cluster a group's logins are on, reached through a database that has the login helpers. */
function loginsClient(group: LoginGroup): WorkspaceRawClient {
  if (group.onDataInstance) return dataInstanceRawClient(group.region)
  return group.region === HOME_REGION ? (prisma as unknown as WorkspaceRawClient) : regionRawClient(group.region, group.projectId)
}

/**
 * After the deletion has committed: end any session that outlived the retirement, and say what is still retired.
 *
 * A session that logged in between a helper ending the login's sessions and the commit outlived them, because the
 * login was LOGIN until the commit; it is NOLOGIN now, so ending its sessions once more leaves none. The helpers are
 * idempotent, and the second answer is the one reported: a login the platform step dropped after its region retired
 * it (one cluster serving both) is not reported as retired. Bounded like the deletion's own transactions, so a lock
 * cannot hold the response of a deletion that has already committed.
 *
 * Each retirement is a warning with a stable tag for alarms; recordRetiredLogins already wrote its audit row.
 *
 * Never throws: the deletion is committed. A failure here leaves the pre-commit list as the answer.
 */
async function settleRetiredLogins(groups: LoginGroup[], via: string): Promise<string[]> {
  const retired: string[] = []
  for (const group of groups) {
    const { projectId, region, logins } = group
    if (logins.length === 0) continue
    let still = logins
    try {
      const db = loginsClient(group)
      still = await db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
          await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`)
          return dropLogins(tx as Tx, logins)
        },
        { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
      )
    } catch (err: any) {
      console.warn(`[LoginRetired] project=${projectId} second pass failed reason=${err?.name || 'Error'}`)
    }
    if (still.length === 0) continue
    retired.push(...still)
    console.warn(
      `[LoginRetired] project=${projectId} region=${region} logins=${still.join(',')} via=${via}: ` +
        'something outside the project database still names them; they cannot log in, and stay until an operator ' +
        'removes what names them and drops them (audit DATABASE_LOGIN_RETIRED)',
    )
  }
  return [...new Set(retired)]
}

/**
 * After the deletion has committed: end any session that a login of a project
 * whose schemas are dropped later opened before its retirement committed. Each
 * login is NOLOGIN now, so ending its sessions once more leaves none; the pass
 * that drops the schemas drops the logins. Bounded like settleRetiredLogins.
 *
 * Never throws: the deletion is committed, and the logins cannot log in.
 */
async function endRetiredSessions(groups: LoginGroup[]): Promise<void> {
  for (const group of groups) {
    const { projectId, logins } = group
    if (logins.length === 0) continue
    try {
      const db = loginsClient(group)
      await db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
          await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`)
          await retireLogins(tx as Tx, logins)
        },
        { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
      )
    } catch (err: any) {
      console.warn(`[LoginRetired] project=${projectId} ending sessions after the commit failed reason=${err?.name || 'Error'}`)
    }
  }
}

/**
 * The shared step for one project's schemas and logins, in the database `tx` is
 * connected to: the platform's for a project in the home region, its region's
 * otherwise.
 *
 * A schema PostgREST does not serve is dropped now, and the logins after it, so
 * they hold no grants that would block the drop. A served schema stops being
 * served now and is dropped at least two minutes later by its region's pass
 * (lib/postgrest/retire-schema.ts). Its project's logins cannot go before it
 * (lib/projects/logins.ts), so they are retired now, unable to log in, and the
 * pass drops them with it. Where this database cannot retire them (an install
 * from before the retire helpers), the schemas are dropped now instead, as they
 * were before PostgREST was given time, so the logins can go with them.
 */
async function dropProjectSchemasAndLogins(
  tx: Tx,
  projectId: string,
  credentialRoles: string[],
): Promise<{ dropped: string[]; retiredSchemas: string[]; retiredLogins: string[]; pendingLogins: string[] }> {
  const schemas = await resolveProjectSchemas(tx, projectId)
  const logins = projectLoginNames(projectId, credentialRoles, schemas)
  // Validated against the project's own namespace, then quoted. The identifier
  // cannot come from a request body: it came from pg_namespace.
  const { dropped, retired } = await dropOrRetireSchemas(tx, schemas, { retire: await loginsRetirable(tx, logins) })
  await dropRealtimeChannels(tx, projectId, schemas)
  if (retired.length > 0) {
    // The function role cannot log in, so it is not retired to wait for the
    // schemas' later drop: it goes now, with the functions it owns there.
    const functionRoles = logins.filter(isSqlFunctionRole)
    const retiredNow = functionRoles.length > 0 ? await dropLogins(tx, functionRoles) : []
    return { dropped, retiredSchemas: retired, retiredLogins: retiredNow, pendingLogins: await retireLogins(tx, logins) }
  }
  return { dropped, retiredSchemas: [], retiredLogins: await dropLogins(tx, logins), pendingLogins: [] }
}

/**
 * A project outside the home region keeps its schemas, and its logins, in its
 * region's database cluster, which the platform transaction cannot reach: the
 * drops there find nothing, so the project's data and its direct-access logins
 * would outlive the project. They are dropped first, in their region, in a
 * transaction of their own on that region's database.
 *
 * Before the platform transaction, not after. If the platform step then fails,
 * the project's row survives with nothing left in its region that can be read
 * or logged in to, and the user's retry finishes the deletion: this step is
 * idempotent, and a schema it stopped serving is dropped by the retry. The
 * other order could commit the deletion and leave the regional data with no
 * row pointing at it, the failure this module ends.
 *
 * Returns what dropProjectSchemasAndLogins did there; the schemas and logins it
 * left for the pass are recorded by the platform transaction. Home-region
 * projects return none: their schemas and roles are handled inside the
 * platform transaction.
 */
async function dropRegionalProjectData(
  projectId: string,
  region: CloudRegionId,
): Promise<{ dropped: string[]; retiredSchemas: string[]; retiredLogins: string[]; pendingLogins: string[] }> {
  if (region === HOME_REGION) return { dropped: [], retiredSchemas: [], retiredLogins: [], pendingLogins: [] }

  // The credentials are platform rows: read them here, drop their roles there.
  const credentialRoles = await credentialRoleNames(prisma, projectId)
  return regionRawClient(region, projectId).$transaction(
    async (rtx) => {
      await rtx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
      await rtx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`)
      const step = await dropProjectSchemasAndLogins(rtx, projectId, credentialRoles)
      // The project's customer data kept off its platform rows
      // (lib/data-plane/regional-bodies.ts) goes with it, not 30 days later.
      // A database the procedure has not given the table yet holds none.
      const [{ present }] = await rtx.$queryRaw<{ present: boolean }[]>`
        SELECT to_regclass('public.regional_bodies') IS NOT NULL AS present`
      if (present) await rtx.$executeRaw`DELETE FROM public.regional_bodies WHERE "projectId" = ${projectId}`
      return step
    },
    { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
  )
}

/**
 * A project with a database of its own: the database goes, and then its
 * logins, before the platform transaction, as a region's data goes first
 * (dropRegionalProjectData explains the order).
 *
 * While the database is there, its schemas are read from its catalog, any this
 * module does not recognise refusing the deletion as it does anywhere
 * (resolveProjectSchemas), and the project's logins are made unable to log in,
 * so nothing of them can act whatever fails after. Then the database is
 * dropped (lib/data-plane/project-databases.ts), taking every schema and every
 * grant in it, and the logins, which belong to the whole instance and now hold
 * nothing anywhere, are dropped through the data instance's own database. One
 * that something outside the project's database still names is retired
 * instead, as everywhere (lib/projects/logins.ts).
 *
 * Idempotent: a database already gone (a deletion whose later step failed)
 * is not dropped again, and the logins its project's rows still name are.
 * Its regional bodies, outside the home region, go first, from the region's
 * own database, where they are kept for every project of the region.
 *
 * A project that moved into a database of its own may still have schemas in
 * its region's own database: what the move left there, fenced, until its drop
 * is due (lib/data-plane/tenancy-migration.ts). They are its data too, so they
 * go with it, found the way any project's schemas are (resolveProjectSchemas),
 * before the logins, whose grants they could otherwise still hold.
 */
async function dropDedicatedProjectData(
  projectId: string,
  placement: Pick<ProjectDatabase, 'region' | 'database'>,
): Promise<{ dropped: string[]; retiredSchemas: string[]; retiredLogins: string[]; pendingLogins: string[] }> {
  const region = placement.region
  const database = placement.database as string
  const credentialRoles = await credentialRoleNames(prisma, projectId)

  let schemas: string[] = []
  if (await projectDatabaseExists(region, database)) {
    schemas = await databaseClient(region, database, projectId).$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`)
        const found = await resolveProjectSchemas(tx as Tx, projectId)
        await retireLogins(tx as Tx, projectLoginNames(projectId, credentialRoles, found))
        return found
      },
      { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
    )
  }
  const logins = projectLoginNames(projectId, credentialRoles, schemas)

  if (region !== HOME_REGION) {
    const [{ present }] = await regionRawClient(region, projectId).$queryRaw<{ present: boolean }[]>`
      SELECT to_regclass('public.regional_bodies') IS NOT NULL AS present`
    if (present) await regionRawClient(region, projectId).$executeRaw`DELETE FROM public.regional_bodies WHERE "projectId" = ${projectId}`
  }

  // What a move into its own database left in the region's own database. Never
  // served there, so dropped now; one that is served after all stops being
  // served now and is dropped by the region's pass, from the row the platform
  // transaction writes (retiredSchemas).
  const left = await regionRawClient(region, projectId).$transaction(
    async (rtx) => {
      await rtx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
      await rtx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`)
      const found = await resolveProjectSchemas(rtx as Tx, projectId)
      if (found.length === 0) return { dropped: [] as string[], retired: [] as string[] }
      const outcome = await dropOrRetireSchemas(rtx, found)
      await dropRealtimeChannels(rtx as Tx, projectId, found)
      return outcome
    },
    { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
  )

  await dropProjectDatabase({ region, database, projectId })

  const retiredLogins = await dataInstanceRawClient(region).$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`)
      return dropLogins(tx as Tx, logins)
    },
    { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
  )
  return { dropped: [...left.dropped, ...schemas], retiredSchemas: left.retired, retiredLogins, pendingLogins: [] }
}

/**
 * The project's realtime channels go with its schemas
 * (lib/realtime/channels.ts): the canonical schema's, which may exist with no
 * schema left, and any other schema's that had one. A database that never
 * needed a channel has no table to delete from.
 */
async function dropRealtimeChannels(tx: Tx, projectId: string, schemas: string[]): Promise<void> {
  const [{ present }] = await tx.$queryRawUnsafe<{ present: boolean }[]>(CHANNEL_TABLE_EXISTS_SQL)
  if (!present) return
  const names = [...new Set([workspaceSchemaName(projectId), ...schemas])]
  await tx.$executeRawUnsafe(DELETE_CHANNELS_SQL, names)
}

/**
 * Drop every schema for one project and record the external work.
 *
 * Runs inside a caller-supplied transaction so a project delete and an account
 * delete share exactly one implementation. Returns what it dropped so the caller
 * can report it.
 */
async function purgeProjectInTransaction(
  tx: Tx,
  projectId: string,
  region: CloudRegionId,
  via: string,
  { dedicated = false }: { dedicated?: boolean } = {},
): Promise<{ schemas: string[]; retiredSchemas: string[]; jobId: string; retiredLogins: string[]; pendingLogins: string[] }> {
  // A project with a database of its own has nothing in the platform's
  // database: its database and its logins went before this transaction
  // (dropDedicatedProjectData).
  const step = dedicated
    ? { dropped: [], retiredSchemas: [], retiredLogins: [], pendingLogins: [] }
    : await dropProjectSchemasAndLogins(tx, projectId, await credentialRoleNames(tx, projectId))
  // What PostgREST still served, and the logins that go with it, are dropped
  // at least two minutes later, from this row, written beside the purge job
  // below (lib/postgrest/retire-schema.ts).
  await scheduleSchemaDrop(tx, {
    projectId,
    region: HOME_REGION,
    schemas: step.retiredSchemas,
    logins: step.pendingLogins,
    via,
  })

  // Written inside the transaction: this is the outbox record, and it must
  // commit with the drops or not at all. Payload carries the project id and
  // nothing else — no paths, no credentials, no user identifiers. The purge
  // service derives its own targets from configured roots.
  const job = await tx.backgroundJob.create({
    data: {
      type: PURGE_JOB_TYPE,
      // NOT 'queued'. A released worker claims 'queued' rows, has no handler
      // for this type, and would complete it as unknown — destroying the only
      // durable record that these files still need deleting. See PURGE_STATUS.
      status: PURGE_STATUS.pending,
      // projectId identifies the target; storageDriver records WHICH backend
      // held the files, so a retry after an operator changes STORAGE_DRIVER
      // still purges the backend the project actually used; region records
      // where they live, which no later read can recover once the project's
      // row is gone. Nothing else: no paths, no credentials, no user
      // identifiers.
      payload: { projectId, storageDriver: process.env.STORAGE_DRIVER || 'local', region },
      attempts: 0,
      maxAttempts: 5,
      runAt: new Date(),
      // Deliberately null. `projectId` on BackgroundJob is a plain column with
      // no foreign key, but leaving it null keeps this job out of any
      // project-scoped listing for a project that no longer exists.
      projectId: null,
    },
    select: { id: true },
  })

  return {
    schemas: step.dropped,
    retiredSchemas: step.retiredSchemas,
    jobId: job.id,
    retiredLogins: step.retiredLogins,
    pendingLogins: step.pendingLogins,
  }
}

/**
 * Attempt the external purge now, and report whether it finished.
 *
 * Never throws. The database work is already committed and correct; a failure
 * here only means the queued job has to finish the files, which is what it is
 * for. Throwing would turn a successful deletion into a 500 and invite a retry
 * that finds nothing left to delete.
 *
 * On success the job is closed out, so the queue does not accumulate rows whose
 * only outcome a minute later is a no-op purge. If closing it out fails, the
 * job simply stays queued and the worker repeats the purge — which is safe,
 * because the purge is idempotent. That is the right way round: a redundant
 * purge costs a directory stat, a lost job costs the customer's files staying
 * on disk.
 */
async function attemptImmediatePurge(
  targets: { projectId: string; jobId: string; region: CloudRegionId }[],
): Promise<boolean> {
  let allSucceeded = true

  for (const { projectId, jobId, region } of targets) {
    // A project kept in another region is purged there, by that region's
    // scheduler (lib/queue/worker.ts processPurgeJobs): its bucket and disks
    // are not this process's. The job stays pending until it does.
    if (region !== serviceRegion()) {
      allSucceeded = false
      continue
    }
    try {
      const report = await purgeProjectExternals(projectId, {
        storageDriver: process.env.STORAGE_DRIVER || 'local',
        region,
      })

      await prisma.backgroundJob
        .update({
          where: { id: jobId },
          data: {
            status: 'completed',
            completedAt: new Date(),
            result: {
              backups: report.backups,
              storage: report.storage,
              objectsDeleted: report.objectsDeleted,
            },
          },
        })
        .catch(() => {
          // Left queued on purpose. The worker will repeat an idempotent purge.
        })

      console.log(
        `[ProjectPurge] external purge complete project=${projectId} ` +
          `backups=${report.backups} storage=${report.storage} objects=${report.objectsDeleted}`,
      )
    } catch (err: any) {
      allSucceeded = false
      // Category only. The message can carry a filesystem path or a bucket name,
      // and this line goes to a shared log.
      console.warn(
        `[ProjectPurge] external purge deferred to worker project=${projectId} ` +
          `reason=${err?.name || 'Error'}`,
      )
    }
  }

  return allSucceeded
}

/**
 * Hard-delete one project: every schema it owns, every relational row, and then
 * its files.
 *
 * The caller is responsible for authorization. This function does not check
 * ownership — it deletes what it is told to, which is why nothing but an
 * authenticated route should reach it.
 */
export async function deleteProjectCompletely(projectId: string): Promise<DeletionResult> {
  assertValidProjectId(projectId)

  // Read while the row exists; a region error stops the deletion here, before
  // anything is dropped anywhere.
  const placement = await projectDatabase(projectId)
  const region = placement.region
  const dedicated = placement.tenancy === 'dedicated'
  const regional = dedicated
    ? await dropDedicatedProjectData(projectId, placement)
    : await dropRegionalProjectData(projectId, region)

  const {
    schemas,
    retiredSchemas,
    jobId,
    retiredLogins: platformRetired,
    pendingLogins: platformPending,
  } = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`)

      const result = await purgeProjectInTransaction(tx, projectId, region, 'project deletion', { dedicated })
      result.schemas.unshift(...regional.dropped)
      result.retiredSchemas.unshift(...regional.retiredSchemas)
      // What the region stopped serving, and the logins to drop there with it,
      // commit with the deletion.
      await scheduleSchemaDrop(tx, {
        projectId,
        region,
        schemas: regional.retiredSchemas,
        logins: regional.pendingLogins,
        via: 'project deletion',
      })
      await recordRetiredLogins(
        tx,
        [
          { projectId, region, logins: regional.retiredLogins },
          { projectId, region: HOME_REGION, logins: result.retiredLogins },
        ],
        'project deletion',
      )

      // Cascades every dependent Prisma table, including WorkspaceBranch and
      // WorkspaceBackup — so a constraint failure rolls back the drops.
      await tx.project.delete({ where: { id: projectId } })

      // After the cascade: whatever still carries this projectId is an orphan.
      await sweepOrphanedProjectRows(tx, projectId)

      return result
    },
    { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
  )

  console.log(
    `[ProjectDelete] project=${projectId} schemas=${schemas.length} purgeJob=${jobId}`,
  )

  const retiredLogins = await settleRetiredLogins(
    [
      { projectId, region, logins: regional.retiredLogins, onDataInstance: dedicated },
      { projectId, region: HOME_REGION, logins: platformRetired },
    ],
    'project deletion',
  )
  const pending: LoginGroup[] = [
    { projectId, region, logins: regional.pendingLogins },
    { projectId, region: HOME_REGION, logins: platformPending },
  ]
  await endRetiredSessions(pending)

  const externalPurgeCompleted = await attemptImmediatePurge([{ projectId, jobId, region }])
  // Its keys stop working in its region once the region has the deletion
  // (lib/auth-projection/confirm.ts); `pending` says it is still in flight.
  const propagation = await confirmPropagation({ entity: 'project', entityId: projectId })
  // Its logins went with its database: the connection pooler's rows for them
  // go too. Only a project with a database of its own has any. Never throws.
  if (dedicated) await forgetPoolerLogins(projectId, region)

  return {
    projectIds: [projectId],
    schemasDropped: schemas,
    schemasRetired: retiredSchemas,
    purgeJobIds: [jobId],
    externalPurgeCompleted,
    retiredLogins,
    loginsDroppedLater: [...new Set(pending.flatMap((p) => p.logins))],
    propagation,
  }
}

/**
 * Hard-delete an account: every project it owns, then the user.
 *
 * One transaction for the whole account, not one per project. Partial success is
 * worse than total failure here — a half-dismantled account cannot be retried
 * through the UI and leaves data resident with no owner to ask.
 *
 * The project ids are read first because `Project.userId` is `onDelete: Cascade`.
 * Deleting the user makes every project row vanish at the database level, so a
 * read afterwards would return nothing and the schemas would be unreachable
 * orphans with the last pointer to them gone.
 */
export async function deleteAccountCompletely(userId: string): Promise<DeletionResult> {
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new Error('deleteAccountCompletely requires a userId')
  }

  // Projects outside the home region first, each in its region, before the
  // platform transaction (dropRegionalProjectData explains the order).
  const owned = await prisma.project.findMany({
    where: { userId },
    select: { id: true, region: true, databaseTenancy: true, databaseName: true, databaseInstance: true, tenancyEpoch: true },
    orderBy: { id: 'asc' },
  })
  if (owned.length > ACCOUNT_DELETE_INLINE_MAX) {
    throw new TooManyProjectsError(owned.length)
  }
  const regions = new Map<string, CloudRegionId>()
  /** The projects with a database of their own, dropped before the platform transaction. */
  const dedicatedProjects = new Set<string>()
  const regionalSchemas: string[] = []
  const regionalRetiredSchemas: string[] = []
  const retiredGroups: LoginGroup[] = []
  const regionalPending: LoginGroup[] = []
  const regionalRetired: Array<{ projectId: string; region: CloudRegionId; schemas: string[]; logins: string[] }> = []
  for (const project of owned) {
    const region = regionOfRecord(project.id, project.region)
    regions.set(project.id, region)
    const placement = databaseOfRecord(project.id, region, project)
    const dedicated = placement.tenancy === 'dedicated'
    if (dedicated) dedicatedProjects.add(project.id)
    const regional = dedicated
      ? await dropDedicatedProjectData(project.id, placement)
      : await dropRegionalProjectData(project.id, region)
    regionalSchemas.push(...regional.dropped)
    regionalRetiredSchemas.push(...regional.retiredSchemas)
    retiredGroups.push({ projectId: project.id, region, logins: regional.retiredLogins, onDataInstance: dedicated })
    regionalPending.push({ projectId: project.id, region, logins: regional.pendingLogins, onDataInstance: dedicated })
    regionalRetired.push({ projectId: project.id, region, schemas: regional.retiredSchemas, logins: regional.pendingLogins })
  }

  const { projectIds, schemas, retiredSchemas, jobIds, platformRetired, platformPending } = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`)

      // Read before the cascade destroys the list.
      const projects = await tx.project.findMany({
        where: { userId },
        select: { id: true, region: true, databaseTenancy: true },
        orderBy: { id: 'asc' },
      })

      if (projects.length > ACCOUNT_DELETE_INLINE_MAX) {
        throw new TooManyProjectsError(projects.length)
      }

      const allSchemas: string[] = [...regionalSchemas]
      const allRetiredSchemas: string[] = [...regionalRetiredSchemas]
      const allJobIds: string[] = []
      const homeRetired: RetiredLogins[] = []
      const homePending: RetiredLogins[] = []

      for (const project of projects) {
        const region = regions.get(project.id) ?? regionOfRecord(project.id, project.region)
        // A project created in another region, or with a database of its own,
        // after the drops above still has its data there: refuse, and the
        // retry drops it too.
        if (!regions.has(project.id) && (region !== HOME_REGION || project.databaseTenancy === 'dedicated')) {
          throw new ProjectCreatedDuringDeletionError(project.id)
        }
        const result = await purgeProjectInTransaction(tx, project.id, region, 'account deletion', {
          dedicated: dedicatedProjects.has(project.id),
        })
        allSchemas.push(...result.schemas)
        allRetiredSchemas.push(...result.retiredSchemas)
        allJobIds.push(result.jobId)
        homeRetired.push({ projectId: project.id, region: HOME_REGION, logins: result.retiredLogins })
        homePending.push({ projectId: project.id, region: HOME_REGION, logins: result.pendingLogins })
      }
      await recordRetiredLogins(tx, [...retiredGroups, ...homeRetired], 'account deletion')
      for (const entry of regionalRetired) await scheduleSchemaDrop(tx, { ...entry, via: 'account deletion' })

      // The account's own AI usage and credit balances, which do not cascade.
      await purgeAccountState(tx, userId)

      // Cascades the projects and everything under them.
      await tx.user.delete({ where: { id: userId } })

      // After the cascade: sweep each project's orphaned rows.
      for (const project of projects) {
        await sweepOrphanedProjectRows(tx, project.id)
      }

      return {
        projectIds: projects.map((p) => p.id),
        schemas: allSchemas,
        retiredSchemas: allRetiredSchemas,
        jobIds: allJobIds,
        platformRetired: homeRetired,
        platformPending: homePending,
      }
    },
    { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
  )

  console.log(
    `[AccountDelete] projects=${projectIds.length} schemas=${schemas.length} purgeJobs=${jobIds.length}`,
  )

  const retiredLogins = await settleRetiredLogins([...retiredGroups, ...platformRetired], 'account deletion')
  const pending = [...regionalPending, ...platformPending]
  await endRetiredSessions(pending)

  const externalPurgeCompleted = await attemptImmediatePurge(
    projectIds.map((projectId, i) => ({ projectId, jobId: jobIds[i], region: regions.get(projectId) ?? HOME_REGION })),
  )
  // The logins of the projects with a database of their own went with their
  // databases: the connection pooler's rows for them go too. Never throws.
  for (const projectId of projectIds) {
    if (dedicatedProjects.has(projectId)) await forgetPoolerLogins(projectId, regions.get(projectId) ?? HOME_REGION)
  }

  return {
    projectIds,
    schemasDropped: schemas,
    schemasRetired: retiredSchemas,
    purgeJobIds: jobIds,
    externalPurgeCompleted,
    retiredLogins,
    loginsDroppedLater: [...new Set(pending.flatMap((p) => p.logins))],
  }
}

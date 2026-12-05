/**
 * The role a project's own SQL functions run as (scripts/sql/sql-functions.sql).
 *
 * Every function a project creates through apply_migration is SECURITY DEFINER,
 * owned by its project's function role, with search_path pinned to the
 * project's schema and pg_temp. The role is NOLOGIN, a member of no other role,
 * and holds what the REST API's `authenticated` role holds in the project's own
 * schemas, never `users` or a `_` table, so a function reaches its own
 * project's tables and nothing else, whoever calls it.
 *
 * Its name is random (bkn_sqlfn_<16 hex>) and kept on the project row; it is
 * never derived from the project id. It is made with the project's first
 * function. A database whose installer has not added the helpers cannot hold a
 * project function: sqlFunctionsAvailable says so, and Backenly says functions
 * are not available on that database yet.
 */

import { randomBytes } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { workspaceSchemaName } from '@/lib/security/workspace-schema'

/** The shape of a project's function role name. */
export const SQL_FUNCTION_ROLE = /^bkn_sqlfn_[0-9a-f]{16}$/

/** Whether this project's database has the helpers project functions need: the capability flag. */
export async function sqlFunctionsAvailable(projectId: string): Promise<boolean> {
  try {
    const db = await workspaceRawClient(projectId)
    const [row] = await db.$queryRaw<Array<{ installed: boolean }>>`
      SELECT to_regprocedure('public.backenly_sql_functions_version()') IS NOT NULL
         AND to_regprocedure('public.backenly_sqlfn_adopt(text,text)') IS NOT NULL AS installed`
    return row?.installed === true
  } catch {
    return false
  }
}

/**
 * The project's function role, made and recorded on first use, with its grants
 * in the project's schema and each preview branch's.
 *
 * The name is written to the project row before the role exists, so two first
 * calls at once agree on one name; the helper makes the role, or finds it
 * already made under that name.
 */
export async function ensureSqlFunctionRole(projectId: string): Promise<string> {
  const row = await prisma.project.findUnique({ where: { id: projectId }, select: { sqlFunctionRole: true } })
  if (!row) throw new Error(`Project ${projectId} not found`)
  let role = row.sqlFunctionRole
  if (!role) {
    const candidate = `bkn_sqlfn_${randomBytes(8).toString('hex')}`
    // history: bookkeeping for the role functions will run as; the change that
    // creates the first function is the governed change.
    const taken = await prisma.project.updateMany({
      where: { id: projectId, sqlFunctionRole: null },
      data: { sqlFunctionRole: candidate },
    })
    role = taken.count === 1
      ? candidate
      : (await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { sqlFunctionRole: true } })).sqlFunctionRole
  }
  if (!role || !SQL_FUNCTION_ROLE.test(role)) throw new Error(`Project ${projectId} has no usable function role`)
  const db = await workspaceRawClient(projectId)
  await db.$queryRaw`SELECT public.backenly_sqlfn_role_ensure(${workspaceSchemaName(projectId)}, ${role}) AS role`
  return role
}

/**
 * Give the project's function role its grants in one of the project's schemas
 * (a preview branch's, once cut). False when the project has no function role
 * there yet. The DDL event trigger does the same for each table created later.
 */
export async function syncSqlFunctionRole(projectId: string, schemaName: string): Promise<boolean> {
  if (!(await sqlFunctionsAvailable(projectId))) return false
  const db = await workspaceRawClient(projectId)
  const [row] = await db.$queryRaw<Array<{ synced: boolean }>>`SELECT public.backenly_sqlfn_role_sync(${schemaName}) AS synced`
  return row?.synced === true
}

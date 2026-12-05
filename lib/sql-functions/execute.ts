/**
 * Creating, opening and dropping a project's own SQL functions: the executor's
 * CREATE_SQL_FUNCTION, SET_FUNCTION_GRANTS and DROP_SQL_FUNCTION.
 *
 * Each is a governed change (GOVERNED_ACTIONS in lib/ai/minimal-executor.ts):
 * checkpointed, verified and restorable like a table. apply_migration reaches
 * them from CREATE FUNCTION and GRANT/REVOKE EXECUTE statements, on production
 * or, from a branch migration, on a preview branch's schema; DROP FUNCTION
 * reaches the third only through a person's approval.
 *
 * A function is created by the statement createFunctionSql rebuilds from what
 * the parser read, then handed to the project's function role by the
 * installer's helper, which checks it again (scripts/sql/sql-functions.sql).
 * Both happen in one transaction: a function that could not be handed over is
 * not left behind.
 */

import { prisma } from '@/lib/db/prisma'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { postgresWords } from '@/lib/db/existing-rows'
import { workspaceSchemaName } from '@/lib/security/workspace-schema'
import { ensureSqlFunctionRole, sqlFunctionsAvailable, syncSqlFunctionRole } from './role'
import { createFunctionSql, quoteIdent, readCreateFunction, readFunctionGrant, type FunctionRefusal } from './statements'

export interface SqlFunctionResult {
  success: boolean
  message: string
  code?: string
  error?: string
  data?: Record<string, unknown>
}

export const SQL_FUNCTIONS_UNAVAILABLE = 'SQL_FUNCTIONS_UNAVAILABLE'

/** What every door says where the database does not have the helpers yet. */
export const SQL_FUNCTIONS_UNAVAILABLE_MESSAGE =
  "SQL functions are not available on this project's database yet. Write the logic as a Backenly function " +
  'instead: functions { action: "deploy_code" } with code you wrote.'

const unavailable = (): SqlFunctionResult => ({ success: false, code: SQL_FUNCTIONS_UNAVAILABLE, message: SQL_FUNCTIONS_UNAVAILABLE_MESSAGE })
const refused = (r: FunctionRefusal): SqlFunctionResult => ({ success: false, code: r.code, message: `${r.error} ${r.hint}` })

/** What a person or an agent reads about how a function runs. */
export function howFunctionsRun(name: string): string {
  return (
    'It runs as this project\'s function role, so it reaches this project\'s tables and nothing else, and the ' +
    'caller\'s row rules apply to what it reads and writes. Signed-in users (authenticated) and server keys ' +
    `(service_role) may call it; GRANT EXECUTE ON FUNCTION ${name} TO anon opens it to signed-out callers. The app ` +
    `calls it at /rpc/${name} once RPC is on (Settings, Security).`
  )
}

/** CREATE_SQL_FUNCTION: create (or replace) one function in the project's schema, or a branch's. */
export async function createSqlFunction(
  params: { sql?: unknown },
  projectId: string,
  schema: string = workspaceSchemaName(projectId),
): Promise<SqlFunctionResult> {
  const read = await readCreateFunction(typeof params.sql === 'string' ? params.sql : '')
  if (!read.ok) return refused(read as FunctionRefusal)
  if (!(await sqlFunctionsAvailable(projectId))) return unavailable()
  const spec = read.spec
  const db = await workspaceRawClient(projectId)

  // A name PostgreSQL already uses: a call with a closer argument type would
  // reach this function wherever the project's schema is searched first.
  const [builtin] = await db.$queryRaw<Array<{ taken: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace AND proname = ${spec.name}) AS taken`
  if (builtin?.taken) {
    return {
      success: false,
      code: 'BUILTIN_FUNCTION_NAME',
      message: `"${spec.name}" is the name of a built-in PostgreSQL function. Give yours another name, e.g. app_${spec.name}.`,
    }
  }

  await ensureSqlFunctionRole(projectId)
  if (schema !== workspaceSchemaName(projectId)) await syncSqlFunctionRole(projectId, schema)
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL search_path = ${quoteIdent(schema)}`)
      await tx.$executeRawUnsafe(createFunctionSql(spec, schema))
      await tx.$queryRaw`SELECT public.backenly_sqlfn_adopt(${schema}, ${spec.name}) AS adopted`
    })
  } catch (err) {
    const words = postgresWords(err)
    return { success: false, code: 'FUNCTION_NOT_CREATED', message: `PostgreSQL refused the function: ${words}`, error: words }
  }
  const signature = `${spec.name}(${spec.identityTypes.join(', ')})`
  return {
    success: true,
    message: `${spec.replace ? 'Created or replaced' : 'Created'} function ${signature}. ${howFunctionsRun(spec.name)}`,
    data: { function: spec.name, signature },
  }
}

/** One of the project's functions, by name and, when given, argument types. */
async function findFunction(
  projectId: string,
  schema: string,
  name: string,
  argTypes: string[] | null,
): Promise<{ ok: true; oid: number; signature: string; owner: string } | { ok: false; result: SqlFunctionResult; missing?: boolean }> {
  const db = await workspaceRawClient(projectId)
  const rows = argTypes
    ? await db.$queryRaw<Array<{ oid: number; signature: string; owner: string }>>`
        SELECT p.oid::int AS oid, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature,
               pg_get_userbyid(p.proowner) AS owner
          FROM pg_proc p
         WHERE p.oid = to_regprocedure(${`${quoteIdent(schema)}.${quoteIdent(name)}(${argTypes.join(', ')})`})`
    : await db.$queryRaw<Array<{ oid: number; signature: string; owner: string }>>`
        SELECT p.oid::int AS oid, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature,
               pg_get_userbyid(p.proowner) AS owner
          FROM pg_proc p
         WHERE p.pronamespace = to_regnamespace(${schema}) AND p.proname = ${name} AND p.prokind = 'f'`
  if (rows.length === 0) {
    return {
      ok: false,
      missing: true,
      result: { success: false, code: 'FUNCTION_NOT_FOUND', message: `There is no function ${name}${argTypes ? `(${argTypes.join(', ')})` : ''} in this project.` },
    }
  }
  if (rows.length > 1) {
    return {
      ok: false,
      result: {
        success: false,
        code: 'AMBIGUOUS_FUNCTION',
        message: `${name} names ${rows.length} functions: ${rows.map((r) => r.signature).join(', ')}. Name the argument types, e.g. ${rows[0].signature}.`,
      },
    }
  }
  return { ok: true, ...rows[0] }
}

/** SET_FUNCTION_GRANTS: who may call one of the project's functions. */
export async function setSqlFunctionGrants(
  params: { sql?: unknown },
  projectId: string,
  schema: string = workspaceSchemaName(projectId),
): Promise<SqlFunctionResult> {
  const read = await readFunctionGrant(typeof params.sql === 'string' ? params.sql : '')
  if (!read.ok) return refused(read as FunctionRefusal)
  if (!(await sqlFunctionsAvailable(projectId))) return unavailable()
  const { name, argTypes, allow, roles } = read.grant
  const found = await findFunction(projectId, schema, name, argTypes)
  if (!found.ok) return (found as { result: SqlFunctionResult }).result
  const db = await workspaceRawClient(projectId)
  try {
    await db.$transaction(async (tx) => {
      for (const role of roles) {
        // The helper returns void, which a query cannot read back.
        await tx.$executeRaw`SELECT public.backenly_sqlfn_set_execute(${found.oid}::oid::regprocedure, ${role}, ${allow})`
      }
    })
  } catch (err) {
    const words = postgresWords(err)
    return { success: false, code: 'GRANT_NOT_APPLIED', message: `PostgreSQL refused it: ${words}`, error: words }
  }
  const who = roles.map((r) => (r === 'public' ? 'PUBLIC' : r)).join(', ')
  return {
    success: true,
    message: `${allow ? 'Granted' : 'Revoked'} EXECUTE on ${found.signature} ${allow ? 'to' : 'from'} ${who}.`,
    data: { function: name, signature: found.signature, allow, roles },
  }
}

/**
 * DROP_SQL_FUNCTION: drop one of the project's functions. Reached only through
 * a person's approval (DESTRUCTIVE_TOOLS in lib/ai/brain/tools.ts), since apps
 * calling it at /rpc/{name} stop working; restoring the change puts it back.
 * Only a function the project's function role owns is dropped this way, never
 * one of Backenly's own.
 */
export async function dropSqlFunction(
  params: { name?: unknown; argTypes?: unknown; ifExists?: unknown },
  projectId: string,
  schema: string = workspaceSchemaName(projectId),
): Promise<SqlFunctionResult> {
  const name = typeof params.name === 'string' ? params.name.trim() : ''
  const argTypes = Array.isArray(params.argTypes) ? params.argTypes.map(String) : null
  if (!(await sqlFunctionsAvailable(projectId))) return unavailable()
  const found = await projectFunctionToDrop(projectId, name, argTypes, schema)
  if (!found.ok) {
    const miss = found as { result: SqlFunctionResult; missing?: boolean }
    if (miss.missing && params.ifExists === true) {
      return { success: true, message: `There is no function ${name} in this project, so there is nothing to drop.` }
    }
    return miss.result
  }
  const db = await workspaceRawClient(projectId)
  try {
    await db.$executeRawUnsafe(`DROP FUNCTION ${quoteIdent(schema)}.${quoteIdent(name)}(${await identityArguments(projectId, found.oid)})`)
  } catch (err) {
    const words = postgresWords(err)
    return { success: false, code: 'FUNCTION_NOT_DROPPED', message: `PostgreSQL refused to drop ${found.signature}: ${words}`, error: words }
  }
  return {
    success: true,
    message: `Dropped function ${found.signature}. Calls to /rpc/${name} now answer 404; restoring this change in History puts it back.`,
    data: { function: name, signature: found.signature },
  }
}

/**
 * The project's own function a DROP FUNCTION names, found as the drop will
 * find it: by name and argument types, owned by the project's function role.
 * Read before a person is asked, and again when the approved drop runs.
 */
export async function projectFunctionToDrop(
  projectId: string,
  name: string,
  argTypes: string[] | null,
  schema: string = workspaceSchemaName(projectId),
): Promise<{ ok: true; oid: number; signature: string } | { ok: false; result: SqlFunctionResult; missing?: boolean }> {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) {
    return { ok: false, result: { success: false, code: 'BAD_FUNCTION_NAME', message: `"${name.slice(0, 80)}" is not one of this project's function names.` } }
  }
  const found = await findFunction(projectId, schema, name, argTypes)
  if (!found.ok) return found
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { sqlFunctionRole: true } })
  if (!project?.sqlFunctionRole || found.owner !== project.sqlFunctionRole) {
    return {
      ok: false,
      result: {
        success: false,
        code: 'NOT_A_PROJECT_FUNCTION',
        message: `${found.signature} is not one of this project's own functions, so it is not dropped here.`,
      },
    }
  }
  return { ok: true, oid: found.oid, signature: found.signature }
}

async function identityArguments(projectId: string, oid: number): Promise<string> {
  const db = await workspaceRawClient(projectId)
  const [row] = await db.$queryRaw<Array<{ args: string }>>`SELECT pg_get_function_identity_arguments(${oid}::oid) AS args`
  return row?.args ?? ''
}

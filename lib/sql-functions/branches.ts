/**
 * A project's own SQL functions on preview branches.
 *
 * Cutting a branch copies production's functions into it, re-pointed at the
 * branch's schema and handed to the project's function role with the callers
 * each had, so the branch's /rpc and a CREATE OR REPLACE on it behave as on
 * production. What each function was at that moment is kept with the branch
 * (its base snapshot, by identity, as a digest of its definition, owner and
 * callers).
 *
 * A merge replays the branch's CREATE FUNCTION and GRANT/REVOKE statements
 * through apply_migration's production path, as every statement a branch
 * logged. It is refused while production's function of the same identity is
 * no longer what the branch was cut from: the branch's function was written
 * against that one, and replaying it would replace a newer one nobody tested.
 * Tables the branch touches are checked the same way (lib/branches/engine.ts).
 */

import { createHash } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { sqlFunctionsAvailable, syncSqlFunctionRole } from './role'
import { quoteIdent, readCreateFunction, readFunctionGrant } from './statements'

interface FunctionRow {
  name: string
  args: string
  definition: string
  owner: string
  callers: string[]
}

/** The project's own functions in one schema: those its function role owns. */
async function projectFunctions(projectId: string, schema: string): Promise<FunctionRow[]> {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { sqlFunctionRole: true } })
  if (!project?.sqlFunctionRole) return []
  const db = await workspaceRawClient(projectId)
  return db.$queryRaw<FunctionRow[]>`
    SELECT p.proname::text AS name,
           pg_get_function_identity_arguments(p.oid) AS args,
           pg_get_functiondef(p.oid) AS definition,
           pg_get_userbyid(p.proowner)::text AS owner,
           ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END
                   FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                  WHERE a.grantee <> p.proowner AND a.privilege_type = 'EXECUTE'
                  ORDER BY 1) AS callers
      FROM pg_proc p
     WHERE p.pronamespace = to_regnamespace(${schema})
       AND p.prokind = 'f'
       AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = ${project.sqlFunctionRole})
     ORDER BY 1, 2`
}

const identity = (f: Pick<FunctionRow, 'name' | 'args'>) => `${f.name}(${f.args})`
const digest = (f: FunctionRow) =>
  createHash('sha256').update(JSON.stringify([f.definition, f.owner, [...f.callers].sort()]), 'utf8').digest('hex')

/** Each of the project's functions in `schema`, by identity, as a digest of what it is. */
export async function sqlFunctionDigests(projectId: string, schema: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const f of await projectFunctions(projectId, schema)) out[identity(f)] = digest(f)
  return out
}

/** A definition re-pointed from one schema to another, its body untouched. */
function repointed(definition: string, from: string, to: string): string {
  const at = definition.indexOf('\nAS ')
  const header = at >= 0 ? definition.slice(0, at) : definition
  const body = at >= 0 ? definition.slice(at) : ''
  return (
    header
      .split(`${quoteIdent(from)}.`).join(`${quoteIdent(to)}.`)
      .split(`${from}.`).join(`${to}.`)
      .replace(/(\n\s*SET search_path TO )([^\n]*)/, (_m, lead: string, path: string) => `${lead}${path.split(`'${from}'`).join(`'${to}'`)}`) +
    body
  )
}

/**
 * Copy production's functions into a newly cut branch, with their owner and
 * callers. Returns what production's functions were, by identity, for the
 * branch's base snapshot. Nothing to copy, and no digest, where the project
 * has no function yet or the database has no helpers.
 */
export async function copySqlFunctionsToBranch(projectId: string, mainSchema: string, branchSchema: string): Promise<Record<string, string>> {
  if (!(await sqlFunctionsAvailable(projectId))) return {}
  const functions = await projectFunctions(projectId, mainSchema)
  if (functions.length === 0) return {}
  await syncSqlFunctionRole(projectId, branchSchema)
  const db = await workspaceRawClient(projectId)
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL search_path = ${quoteIdent(branchSchema)}`)
    for (const f of functions) {
      await tx.$executeRawUnsafe(repointed(f.definition, mainSchema, branchSchema))
    }
    for (const name of [...new Set(functions.map((f) => f.name))]) {
      await tx.$queryRaw`SELECT public.backenly_sqlfn_adopt(${branchSchema}, ${name}) AS adopted`
    }
    for (const f of functions) {
      const fn = `${quoteIdent(branchSchema)}.${quoteIdent(f.name)}(${f.args})`
      for (const role of ['anon', 'authenticated', 'service_role']) {
        await tx.$executeRaw`SELECT public.backenly_sqlfn_set_execute(${fn}::regprocedure, ${role}, ${f.callers.includes(role)})`
      }
    }
  })
  const out: Record<string, string> = {}
  for (const f of functions) out[identity(f)] = digest(f)
  return out
}

/**
 * The functions a branch's statements replace on production that production
 * has changed since the branch was cut, each as a line the merge refusal
 * lists. `base` is what the branch's base snapshot kept; a branch cut before
 * functions were kept compares as cut from a production with none.
 */
export async function sqlFunctionConflicts(
  projectId: string,
  input: { mainSchema: string; branchSchema: string; base: Record<string, string> | undefined; statements: string[] },
): Promise<string[]> {
  const names = new Set<string>()
  for (const stmt of input.statements) {
    if (/^\s*create\s+(or\s+replace\s+)?function\b/i.test(stmt)) {
      const read = await readCreateFunction(stmt)
      if (read.ok) names.add(read.spec.name)
    } else if (/^\s*(grant|revoke)\b[\s\S]*?\bon\s+function\b/i.test(stmt)) {
      const read = await readFunctionGrant(stmt)
      if (read.ok) names.add(read.grant.name)
    }
  }
  if (names.size === 0) return []
  const now = await sqlFunctionDigests(projectId, input.mainSchema)
  const onBranch = (await projectFunctions(projectId, input.branchSchema)).map(identity)
  const base = input.base ?? {}
  const out: string[] = []
  // The identities the branch's statements are about, as the branch holds them,
  // and any production holds under the same names.
  const ids = new Set([...onBranch, ...Object.keys(now), ...Object.keys(base)].filter((id) => names.has(id.slice(0, id.indexOf('(')))))
  for (const id of [...ids].sort()) {
    // Read in the merge refusal: "Main has changed function f(uuid) since branch … was cut".
    if ((now[id] ?? null) !== (base[id] ?? null)) out.push(`function ${id}`)
  }
  return out
}

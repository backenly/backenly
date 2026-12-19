/**
 * WHAT A SNAPSHOT RESTORE PUTS BACK BESIDES THE DATA
 * ==================================================
 *
 * Snapshots are pg_dump --no-privileges --no-owner (lib/services/workspace-backup.ts),
 * so the replay makes every object as the application's role, with
 * PostgreSQL's default privileges. Two things follow.
 *
 * A function the project wrote comes back owned by the application's role. A
 * SECURITY DEFINER one then runs as the platform, and the platform's role may
 * call the helpers scripts/setup-direct-access.sql grants it for every project
 * on the instance. So on every project, each function the project wrote gets
 * back the owner it had in the replaced schema; when that was one of the project's logins, the
 * application's role, or there is no such function, it goes to the project's
 * owner role (bkn_own_<hex>), which owns the project's tables and nothing else.
 * Its EXECUTE grants come back as they were: the replay's default is PUBLIC.
 * A SECURITY DEFINER function that cannot be given a project's owner, or whose
 * grants cannot be known, is left callable by nobody (EXECUTE taken from
 * PUBLIC) and reported, never left callable by everyone as the platform.
 *
 * A function is Backenly's, and stays the platform's, only when all of these
 * hold: it has a name Backenly gives its routines (planted-objects.ts
 * namedLikeBackenlysRoutine, exact names and Backenly's own families, never a
 * bare backenly_ or bkn_ prefix), the replaced schema held it owned by the
 * application's role (no login or owner role can make one so: Backenly's sync
 * re-owns tables, never functions), and its definition is the one it had there.
 * A snapshot older than a release can hold an earlier version of one of
 * Backenly's functions: the replaced schema's, which is what the platform runs
 * now, is put back over it. Anything else named like Backenly's, a project's
 * function called backenly_anything included, is the project's like any other:
 * the snapshot is the project's data, and a definition read from it is never
 * given the platform's role.
 *
 * Grants are copied only between objects of the same kind: an invoker
 * function's EXECUTE is never put on a SECURITY DEFINER function of the same
 * name, nor a table's grants on a view.
 *
 * Every grant the project made on its tables is gone too. A managed project's
 * are made again by the event trigger as each table appears, as always, except
 * those to roles of its own (lib/services/own-roles.ts), which only it knows:
 * they are copied from the replaced schema, or each plugin that reads one of
 * the project's tables would stop after a restore. A
 * customer-managed project's (lib/security/security-mode.ts) are copied from
 * the replaced schema, object by object and by name: tables, views, sequences,
 * their columns, and the schema itself. Default privileges are not copied: the
 * application's role cannot set them for the roles a project's migrations use.
 *
 * Two steps, because they need two moments of the restore. captureAccess reads
 * the replaced schema while it is still beside the restored one, under its
 * aside name. restoreAccess runs once the grants sync has handed the restored
 * schema and its tables to the project's owner role: ALTER FUNCTION ... OWNER TO
 * needs the new owner to be able to create in the function's schema. Both run
 * as the application's role. Neither throws: the restored data is in place by
 * then, and what could not be put back is returned, named, for the restore to
 * report.
 */

import type { WorkspaceRawClient } from '@/lib/data-plane/regional'
import { namedLikeBackenlysRoutine } from '@/lib/security/planted-objects'

interface AclEntry {
  /** Role name, or PUBLIC. */
  name: string
  priv: string
  grantable: boolean
}

interface RoutineRow {
  name: string
  args: string
  kind: string
  owner: string
  secdef: boolean
  acl: AclEntry[]
  /** pg_get_functiondef, for a routine named like one of Backenly's; null otherwise. */
  def: string | null
}

interface RelationRow {
  name: string
  kind: string
  acl: AclEntry[]
}

interface ColumnRow {
  rel: string
  col: string
  acl: AclEntry[]
}

/** What the replaced schema held, read before it is dropped. */
export interface AccessCapture {
  /** Its name when read, which its routines' arguments may quote. */
  schema: string
  routines: RoutineRow[]
  schemaAcl: AclEntry[]
  relations: RelationRow[]
  columns: ColumnRow[]
}

export interface RestoredAccess {
  /** Functions given a project-scoped owner, by signature. */
  functionsReowned: string[]
  /** Backenly's functions the snapshot held an earlier version of, put back as the platform runs them now. */
  platformFunctionsReplaced: string[]
  /** Functions whose EXECUTE grants were copied from the replaced schema. */
  functionGrantsCopied: number
  /** SECURITY DEFINER functions left callable by nobody, with why. */
  functionsClosed: string[]
  /** Customer-managed only: tables, views and sequences whose grants were copied. */
  relationGrantsCopied: number
  /** Customer-managed only: columns whose grants were copied. */
  columnGrantsCopied: number
  /** Customer-managed only: whether the schema's own grants were copied. */
  schemaGrantsCopied: boolean
  /** What could not be put back, each with why. */
  problems: string[]
}

const PROJECT_LOGIN = /^bkn_((ro|rw|fn)_[0-9a-f]{12}|role_[0-9a-f]{12}_[0-9a-f]{12})$/
/** A role the project made itself (lib/services/own-roles.ts). */
const OWN_ROLE = /^bkn_role_[0-9a-f]{12}_[0-9a-f]{12}$/

const qi = (name: string): string => `"${name.replace(/"/g, '""')}"`
const grantee = (name: string): string => (name === 'PUBLIC' ? 'PUBLIC' : qi(name))

/**
 * An ACL as rows, the owner's own entries left out: an owner holds every
 * privilege whatever its ACL says, and the two schemas' owners may differ.
 */
const aclRows = (aclExpr: string, ownerExpr: string): string => `
  (SELECT coalesce(json_agg(json_build_object(
            'name', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
            'priv', a.privilege_type,
            'grantable', a.is_grantable)), '[]'::json)
     FROM aclexplode(${aclExpr}) a
    WHERE a.grantee <> ${ownerExpr})`

/** Statements that turn `have` into `want` on `object` (e.g. `TABLE "s"."t"`), for a column when given. */
function aclStatements(object: string, have: AclEntry[], want: AclEntry[], column = ''): string[] {
  const key = (e: AclEntry) => `${e.name}\u0000${e.priv}`
  const haveBy = new Map(have.map((e) => [key(e), e]))
  const wantBy = new Map(want.map((e) => [key(e), e]))
  const out: string[] = []
  const on = (priv: string) => `${priv}${column ? ` (${column})` : ''} ON ${object}`
  for (const [k, e] of haveBy) {
    if (!wantBy.has(k)) out.push(`REVOKE ${on(e.priv)} FROM ${grantee(e.name)}`)
  }
  for (const [k, e] of wantBy) {
    const h = haveBy.get(k)
    if (!h) out.push(`GRANT ${on(e.priv)} TO ${grantee(e.name)}${e.grantable ? ' WITH GRANT OPTION' : ''}`)
    else if (e.grantable && !h.grantable) out.push(`GRANT ${on(e.priv)} TO ${grantee(e.name)} WITH GRANT OPTION`)
    else if (!e.grantable && h.grantable) out.push(`REVOKE GRANT OPTION FOR ${on(e.priv)} FROM ${grantee(e.name)}`)
  }
  return out
}

const readRoutines = (db: WorkspaceRawClient, schema: string) =>
  db.$queryRawUnsafe<RoutineRow[]>(
    `SELECT p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args, p.prokind::text AS kind,
            pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS secdef,
            ${aclRows(`coalesce(p.proacl, acldefault('f', p.proowner))`, 'p.proowner')} AS acl,
            pg_get_functiondef(p.oid) AS def
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 AND p.prokind IN ('f', 'p')`,
    schema,
  ).then((rows) => rows.map((r) => ({ ...r, def: namedLikeBackenlysRoutine(r.name) ? r.def : null })))

/**
 * `text` with the schema `from` named `to`. The replaced schema is read
 * under its aside name, which pg_get_functiondef puts in a definition's first
 * line; the bodies still say the name it had.
 */
const renamedSchema = (text: string, from: string, to: string): string =>
  from && from !== to ? text.split(qi(from)).join(qi(to)).split(from).join(to) : text

const readSchemaAcl = async (db: WorkspaceRawClient, schema: string): Promise<AclEntry[]> =>
  (await db.$queryRawUnsafe<Array<{ acl: AclEntry[] }>>(
    `SELECT ${aclRows(`coalesce(n.nspacl, acldefault('n', n.nspowner))`, 'n.nspowner')} AS acl
       FROM pg_namespace n WHERE n.nspname = $1`,
    schema,
  ))[0]?.acl ?? []

const readRelations = (db: WorkspaceRawClient, schema: string) =>
  db.$queryRawUnsafe<RelationRow[]>(
    `SELECT c.relname AS name, c.relkind::text AS kind,
            ${aclRows(`coalesce(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))`, 'c.relowner')} AS acl
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')`,
    schema,
  )

const readColumns = (db: WorkspaceRawClient, schema: string) =>
  db.$queryRawUnsafe<ColumnRow[]>(
    `SELECT c.relname AS rel, a.attname AS col, ${aclRows('a.attacl', 'c.relowner')} AS acl
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL`,
    schema,
  )

/** A routine's identity with either schema's qualifier taken out of its arguments. */
const routineKey = (r: RoutineRow, schemas: string[]): string => {
  let args = r.args
  for (const s of schemas) if (s) args = args.split(`${qi(s)}.`).join('').split(`${s}.`).join('')
  return `${r.name}(${args})`
}

async function exec(db: WorkspaceRawClient, sql: string, problems: string[], what: string): Promise<boolean> {
  try {
    await db.$executeRawUnsafe(sql)
    return true
  } catch (err) {
    problems.push(`${what}: ${(err as Error)?.message ?? String(err)}`)
    return false
  }
}

/** Read what the replaced schema held. Null, with nothing thrown, when it cannot be read. */
export async function captureAccess(db: WorkspaceRawClient, replaced: string): Promise<AccessCapture | null> {
  try {
    return {
      schema: replaced,
      routines: await readRoutines(db, replaced),
      schemaAcl: await readSchemaAcl(db, replaced),
      relations: await readRelations(db, replaced),
      columns: await readColumns(db, replaced),
    }
  } catch {
    return null
  }
}

/**
 * Put back owners and grants on `schema` (just restored) from what the schema
 * it replaced held (`captured`; null when there was none, or it could not be
 * read). `ownerRole` is the project's bkn_own_<hex>.
 */
export async function restoreAccess(
  db: WorkspaceRawClient,
  input: { schema: string; captured: AccessCapture | null; ownerRole: string; customerManaged: boolean },
): Promise<RestoredAccess> {
  const { schema, captured, ownerRole, customerManaged } = input
  const result: RestoredAccess = {
    functionsReowned: [],
    platformFunctionsReplaced: [],
    functionGrantsCopied: 0,
    functionsClosed: [],
    relationGrantsCopied: 0,
    columnGrantsCopied: 0,
    schemaGrantsCopied: false,
    problems: [],
  }
  const problems = result.problems

  try {
    // CASE, not AND: pg_has_role raises for a role that does not exist, and SQL
    // promises no order for AND. ALTER ... OWNER TO needs SET on the new owner
    // from PostgreSQL 16, membership before it.
    const [who] = await db.$queryRawUnsafe<Array<{ me: string; owner_ok: boolean }>>(
      `SELECT current_user::text AS me,
              CASE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) THEN false
                   WHEN current_setting('server_version_num')::int >= 160000 THEN pg_has_role(current_user, $1, 'SET')
                   ELSE pg_has_role(current_user, $1, 'MEMBER') END AS owner_ok`,
      ownerRole,
    )
    const app = who?.me ?? ''
    const ownerUsable = who?.owner_ok === true

    // ── Functions, on every project ───────────────────────────────────────────
    const schemas = [schema, captured?.schema ?? '']
    const beforeBy = new Map((captured?.routines ?? []).map((r) => [routineKey(r, schemas), r]))
    for (const fn of await readRoutines(db, schema)) {
      const counterpart = beforeBy.get(routineKey(fn, schemas))
      const signature = `${qi(schema)}.${qi(fn.name)}(${fn.args})`
      const routine = `ROUTINE ${signature}`

      // Backenly's own: named as Backenly names them, and the platform's in the
      // schema this replaced. Kept as that schema had it.
      if (fn.def !== null && counterpart?.def && counterpart.owner === app) {
        const current = renamedSchema(counterpart.def, captured?.schema ?? '', schema)
        const same = renamedSchema(fn.def, captured?.schema ?? '', schema) === current
        if (same || (await exec(db, current, problems, `Backenly's ${signature}`))) {
          if (!same) result.platformFunctionsReplaced.push(signature)
          // With the grants it had: the replay's default lets PUBLIC execute it.
          for (const s of aclStatements(routine, fn.acl, counterpart.acl)) await exec(db, s, problems, `grants on Backenly's ${signature}`)
          continue
        }
        // Not put back: from here on it is handled as the project's, never left the platform's.
      }
      // Its grants are known only from a counterpart of the same kind: an
      // invoker's EXECUTE grants say nothing about who may run a definer.
      const sameKind = counterpart !== undefined && counterpart.secdef === fn.secdef && counterpart.kind === fn.kind

      // The owner it had, unless that was a login (it goes with the login) or
      // the platform's role; otherwise the project's owner role.
      let owner: string | null = null
      if (counterpart && counterpart.owner !== app && !PROJECT_LOGIN.test(counterpart.owner)) owner = counterpart.owner
      else if (ownerUsable) owner = ownerRole
      let currentOwner = fn.owner
      if (owner && owner !== fn.owner) {
        if (await exec(db, `ALTER ${routine} OWNER TO ${qi(owner)}`, problems, `owner of ${signature}`)) {
          result.functionsReowned.push(signature)
          currentOwner = owner
        }
      }

      // Re-read: a new owner rewrites the grants the old one made.
      const now = (await readRoutines(db, schema)).find((r) => r.name === fn.name && r.args === fn.args) ?? fn

      // A SECURITY DEFINER function still the platform's would run as the
      // platform for whoever may call it, and one with no counterpart has
      // grants nobody can know: callable by nobody but its owner. Its old
      // grants are never copied onto it in that state.
      const asPlatform = currentOwner === app
      if (fn.secdef && (asPlatform || !sameKind)) {
        const why = asPlatform
          ? 'it could not be given an owner of the project'
          : counterpart
            ? 'the schema it replaced held a function of that name that was not SECURITY DEFINER, so its grants are unknown'
            : 'the schema it replaced held no such function, so its grants are unknown'
        let ok = true
        for (const s of aclStatements(routine, now.acl, [])) ok = (await exec(db, s, problems, `closing ${signature}`)) && ok
        if (ok) result.functionsClosed.push(`${signature}: ${why}; nobody may execute it until a migration grants it again`)
        continue
      }

      if (counterpart && sameKind) {
        let ok = true
        for (const s of aclStatements(routine, now.acl, counterpart.acl)) ok = (await exec(db, s, problems, `grants on ${signature}`)) && ok
        if (ok) result.functionGrantsCopied++
      }
    }

    if (!customerManaged) {
      if (captured) await giveOwnRolesBack(db, schema, captured, result)
      return result
    }
    if (!captured) {
      problems.push(`there was no schema to take grants from, so ${schema} has none of the grants its migrations made`)
      return result
    }

    // ── Customer-managed: the schema, its relations and their columns ────────
    {
      let ok = true
      for (const s of aclStatements(`SCHEMA ${qi(schema)}`, await readSchemaAcl(db, schema), captured.schemaAcl)) {
        ok = (await exec(db, s, problems, `grants on schema ${schema}`)) && ok
      }
      result.schemaGrantsCopied = ok
    }

    const beforeRel = new Map(captured.relations.map((r) => [r.name, r]))
    const restoredRelations = await readRelations(db, schema)
    for (const rel of restoredRelations) {
      const from = beforeRel.get(rel.name)
      // Same kind only (a plain and a partitioned table are one kind here): a
      // table's grants on a view of its name would let them read as the view's owner.
      const kindOf = (k: string) => (k === 'p' ? 'r' : k)
      if (!from || kindOf(from.kind) !== kindOf(rel.kind)) continue
      const object = `${rel.kind === 'S' ? 'SEQUENCE' : 'TABLE'} ${qi(schema)}.${qi(rel.name)}`
      let ok = true
      for (const s of aclStatements(object, rel.acl, from.acl)) ok = (await exec(db, s, problems, `grants on ${rel.name}`)) && ok
      if (ok) result.relationGrantsCopied++
    }

    const colKey = (r: ColumnRow) => `${r.rel}\u0000${r.col}`
    const haveCols = new Map((await readColumns(db, schema)).map((r) => [colKey(r), r]))
    const tables = new Set(restoredRelations.filter((r) => r.kind !== 'S').map((r) => r.name))
    for (const want of captured.columns) {
      if (!tables.has(want.rel)) continue
      const have = haveCols.get(colKey(want))?.acl ?? []
      haveCols.delete(colKey(want))
      const object = `TABLE ${qi(schema)}.${qi(want.rel)}`
      let ok = true
      for (const s of aclStatements(object, have, want.acl, qi(want.col))) ok = (await exec(db, s, problems, `grants on ${want.rel}.${want.col}`)) && ok
      if (ok) result.columnGrantsCopied++
    }
    // A column grant the restored schema has that the replaced one did not.
    for (const extra of haveCols.values()) {
      const object = `TABLE ${qi(schema)}.${qi(extra.rel)}`
      for (const s of aclStatements(object, extra.acl, [], qi(extra.col))) await exec(db, s, problems, `grants on ${extra.rel}.${extra.col}`)
    }
  } catch (err) {
    problems.push(`grants and owners were not all put back: ${(err as Error)?.message ?? String(err)}`)
  }
  return result
}

/**
 * A managed project's grants to roles of its own, on the restored schema, its
 * relations and their columns, as the replaced schema had them. Only these, and
 * only added: every other grant there is the platform's to make.
 */
async function giveOwnRolesBack(db: WorkspaceRawClient, schema: string, captured: AccessCapture, result: RestoredAccess): Promise<void> {
  const give = async (object: string, acl: AclEntry[], what: string, column = ''): Promise<boolean> => {
    const want = acl.filter((e) => OWN_ROLE.test(e.name))
    let ok = want.length > 0
    for (const s of aclStatements(object, [], want, column)) ok = (await exec(db, s, result.problems, what)) && ok
    return ok
  }
  const kindOf = (k: string) => (k === 'p' ? 'r' : k)
  const restored = new Map((await readRelations(db, schema)).map((r) => [r.name, r]))
  await give(`SCHEMA ${qi(schema)}`, captured.schemaAcl, `grants on schema ${schema}`)
  for (const from of captured.relations) {
    const rel = restored.get(from.name)
    // Same kind only, as below for a customer-managed project.
    if (!rel || kindOf(rel.kind) !== kindOf(from.kind)) continue
    const object = `${rel.kind === 'S' ? 'SEQUENCE' : 'TABLE'} ${qi(schema)}.${qi(rel.name)}`
    if (await give(object, from.acl, `grants on ${rel.name}`)) result.relationGrantsCopied++
  }
  for (const want of captured.columns) {
    const rel = restored.get(want.rel)
    if (!rel || rel.kind === 'S') continue
    if (await give(`TABLE ${qi(schema)}.${qi(want.rel)}`, want.acl, `grants on ${want.rel}.${want.col}`, qi(want.col))) result.columnGrantsCopied++
  }
}

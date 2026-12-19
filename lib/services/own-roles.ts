/**
 * A PROJECT'S OWN SCHEMAS AND ROLES, AS THE APPLICATION SEES THEM
 * ===============================================================
 * In a project's own database, its read-write login can make schemas and roles
 * of the project's own once its admin allows schema changes over it: one of
 * each per plugin, tenant or service (scripts/sql/own-roles.sql, which says how
 * and why a function makes the role). Backenly does not manage them, and this
 * module is what it must do all the same:
 *
 *   ready     hand the database the plan's limits and the key its logins are
 *             sealed under for the connection pooler (prepareOwnRoles). Nothing
 *             can be made before that
 *   stop      a paused or deleted project's roles stop logging in, and come
 *             back with it (stopOwnRoles, restoreOwnRoles), beside its direct
 *             logins (lib/projects/paused-logins.ts)
 *   count     the schemas are part of the project's database size
 *             (ownSchemaNames, read by lib/usage/db-storage.ts)
 *   restore   a snapshot of the project's schema is put back under them: their
 *             foreign keys follow, and what cannot stops the restore before it
 *             begins (ownReadersInTheWay)
 *   show      the console lists them, and an admin can remove a role
 *             (ownRolesStatus, removeOwnRole)
 *   sweep     an hourly pass brings a new plan's limits to them and drops the
 *             roles a deletion left once their database was gone
 *             (reconcileOwnRoles)
 *
 * A role is named bkn_role_<12 hex of its database's name>_<12 random hex>.
 * Roles belong to the whole instance, so the first part is how one project's
 * are found from outside its database, also after it is gone.
 *
 * No key or verifier is logged or returned here.
 */

import { createHash } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import {
  dataInstanceRawClient,
  partitionReachable,
  projectDatabase,
  regionDataInstanceUrl,
  workspaceRawClient,
  type ProjectDatabase,
} from '@/lib/data-plane/regional'
import { isOwnLoginKeyMissing, ownLoginKey, poolerEndpoint } from '@/lib/data-plane/pooler'
import { describeReaders, schemaReaders } from '@/lib/changes/dependents'
import { directPostgresAllowanceFor } from '@/lib/entitlements/direct-postgres'
import { CLOUD_REGIONS, type CloudRegionId } from '@/lib/regions'

type RawClient = Awaited<ReturnType<typeof workspaceRawClient>>

/** A role of a project's own (scripts/sql/own-roles.sql). */
export const OWN_ROLE = /^bkn_role_[0-9a-f]{12}_[0-9a-f]{12}$/

/** What the names of a database's own roles begin with. */
export function ownRolePrefix(database: string): string {
  return `bkn_role_${createHash('sha256').update(database).digest('hex').slice(0, 12)}_`
}

/** A role, as the console lists it. */
export interface OwnRole {
  /** What the project calls it. */
  name: string
  /** Its name in PostgreSQL. */
  role: string
  canLogIn: boolean
  createdAt: string
  /** Sessions open with it now. */
  connections: number
  /** The schemas it owns. */
  schemas: string[]
}

/** A schema of the project's own. */
export interface OwnSchema {
  name: string
  tables: number
  bytes: number
}

export interface OwnRolesStatus {
  roles: OwnRole[]
  schemas: OwnSchema[]
  /** How many roles the plan allows. */
  limit: number | null
}

const said = new Set<string>()
function once(key: string, message: string): void {
  if (said.has(key)) return
  said.add(key)
  console.warn(message)
}

const reason = (err: unknown): string => (err instanceof Error ? err.name : 'Error')

/**
 * Whether this database has scripts/sql/own-roles.sql: asked, because a failed
 * query is logged before its caller sees it. Its table as well as its functions,
 * which alone come back from a dump of schema public.
 */
async function installedIn(db: Pick<RawClient, '$queryRaw'>): Promise<boolean> {
  const [probe] = await db.$queryRaw<Array<{ present: boolean }>>`
    SELECT to_regprocedure('public.backenly_own_roles_sync(text)') IS NOT NULL
       AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'backenly_meta' AND c.relname = 'own_roles') AS present`
  return probe?.present === true
}

/** The names of the project's own schemas in its database; none where it can have none. */
export async function ownSchemaNames(db: Pick<RawClient, '$queryRaw'>): Promise<string[]> {
  if (!(await installedIn(db))) return []
  const rows = await db.$queryRaw<Array<{ name: string }>>`SELECT name FROM public.backenly_own_schemas()`
  return rows.map((r) => r.name)
}

/**
 * The project's own schemas a dump can hold, and those it cannot: `login`, the
 * role pg_dump connects as, must be able to read every table in one, because
 * pg_dump stops at the first it may not lock. The backup role is given read on
 * all of them first. `held`: a session is changing a table there, or keeps one
 * locked, so a dump now would lack it or stop at it. `unreadable`: an
 * installation without that role, where no later dump would have it either.
 */
export async function ownSchemasToDump(projectId: string, login: string): Promise<{ schemas: string[]; held: string[]; unreadable: string[] }> {
  const db = await workspaceRawClient(projectId)
  if (!(await installedIn(db))) return { schemas: [], held: [], unreadable: [] }
  const [given] = await db.$queryRaw<Array<{ left: string[] }>>`SELECT public.backenly_own_schemas_readable() AS "left"`
  const left = new Set(given?.left ?? [])
  const rows = await db.$queryRaw<Array<{ name: string; readable: boolean }>>`
    SELECT s.name,
           has_schema_privilege(${login}, n.oid, 'USAGE')
             AND NOT EXISTS (SELECT 1 FROM pg_class c
                              WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
                                AND NOT has_table_privilege(${login}, c.oid, 'SELECT')) AS readable
      FROM public.backenly_own_schemas() s
      JOIN pg_namespace n ON n.nspname = s.name
     ORDER BY s.name`
  const names = (wanted: (row: { name: string; readable: boolean }) => boolean) => rows.filter(wanted).map((r) => r.name)
  return {
    schemas: names((r) => r.readable && !left.has(r.name)),
    held: names((r) => left.has(r.name)),
    unreadable: names((r) => !r.readable && !left.has(r.name)),
  }
}

/** A role let into a schema while a dump of it is run again (guestMakers). */
export interface GuestMaker {
  /** The line of the dump after which the schema is its owner's. */
  after: string
  grant: string
  /** For the end of the dump, where the role may no longer create there. */
  revoke: string | null
}

/**
 * The roles that own something in a schema that is not their own. pg_dump sets
 * an owner right after it makes the object, PostgreSQL gives one only to a role
 * that may create in the schema, and the dump's grants come last: run again, the
 * file stopped there. So each is let in as soon as the schema has its owner.
 */
export async function guestMakers(projectId: string, schemas: string[]): Promise<GuestMaker[]> {
  const db = await workspaceRawClient(projectId)
  return db.$queryRaw<GuestMaker[]>`
    SELECT DISTINCT
           format('ALTER SCHEMA %I OWNER TO %I;', n.nspname, pg_get_userbyid(n.nspowner)) AS after,
           format('GRANT CREATE ON SCHEMA %I TO %I;', n.nspname, pg_get_userbyid(o.maker)) AS grant,
           CASE WHEN NOT EXISTS (SELECT 1 FROM aclexplode(n.nspacl) x WHERE x.grantee = o.maker AND x.privilege_type = 'CREATE')
                THEN format('REVOKE CREATE ON SCHEMA %I FROM %I;', n.nspname, pg_get_userbyid(o.maker)) END AS revoke
      FROM pg_namespace n
      JOIN (SELECT relnamespace AS schema, relowner AS maker FROM pg_class
            UNION SELECT pronamespace, proowner FROM pg_proc
            UNION SELECT typnamespace, typowner FROM pg_type
            UNION SELECT collnamespace, collowner FROM pg_collation
            UNION SELECT oprnamespace, oprowner FROM pg_operator
            UNION SELECT opcnamespace, opcowner FROM pg_opclass
            UNION SELECT opfnamespace, opfowner FROM pg_opfamily
            UNION SELECT connamespace, conowner FROM pg_conversion
            UNION SELECT stxnamespace, stxowner FROM pg_statistic_ext
            UNION SELECT dictnamespace, dictowner FROM pg_ts_dict
            UNION SELECT cfgnamespace, cfgowner FROM pg_ts_config) o ON o.schema = n.oid AND o.maker <> n.nspowner
     WHERE n.nspname = ANY(${schemas}::text[])
     ORDER BY 2`
}

/**
 * What the project's own schemas have on its tables that a restore of them
 * cannot carry over, one sentence each. A restore replaces every table. A
 * foreign key is made again on the restored one (backenly_own_follow_restore,
 * scripts/sql/own-roles.sql), except on a partitioned table, where PostgreSQL
 * takes none without checking every row; a view, a policy or a column of one of
 * its types would go on using the old one, in a copy nobody sees and the project
 * pays for.
 */
export async function ownReadersInTheWay(db: Pick<RawClient, '$queryRaw' | '$queryRawUnsafe'>, schema: string): Promise<string[]> {
  const own = new Set(await ownSchemaNames(db))
  if (own.size === 0) return []
  const readers = await schemaReaders(<R>(sql: string, params: unknown[]) => db.$queryRawUnsafe<R[]>(sql, ...params), schema)
  return [...new Set(readers.filter((r) => own.has(r.schema) && !r.foreignKey).map((r) => describeReaders([r])))]
}

/**
 * What the project's own schemas built on one column of its tables: a view, a
 * policy, a foreign key, a default that uses its sequence, a column of a view's
 * row type, as PostgreSQL describes them, on the column itself or on a view of
 * the project's that reads it. Backenly drops a column with
 * CASCADE, which would take these too, unasked, and History could not put them
 * back (lib/ai/minimal-executor.ts).
 */
export async function ownReadersOfColumn(
  db: Pick<RawClient, '$queryRaw' | '$queryRawUnsafe'>,
  schema: string,
  table: string,
  column: string,
): Promise<string[]> {
  const own = await ownSchemaNames(db)
  if (own.length === 0) return []
  const rows = await db.$queryRawUnsafe<Array<{ what: string }>>(
    `WITH RECURSIVE gone(classid, objid, objsubid) AS (
       SELECT 'pg_class'::regclass::oid, t.oid, a.attnum::int
         FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_attribute a ON a.attrelid = t.oid
        WHERE n.nspname = $1 AND t.relname = $2 AND a.attname = $3
       UNION
       -- What depends on it goes with it; a view goes with its rule.
       SELECT x.classid, x.objid, x.objsubid
         FROM gone g CROSS JOIN LATERAL (
           SELECT d.classid, d.objid, d.objsubid FROM pg_depend d
            WHERE d.refclassid = g.classid AND d.refobjid = g.objid AND (g.objsubid = 0 OR d.refobjsubid = g.objsubid)
           UNION ALL
           SELECT d.refclassid, d.refobjid, d.refobjsubid FROM pg_depend d
            WHERE d.classid = g.classid AND d.objid = g.objid AND d.deptype = 'i' AND g.classid = 'pg_rewrite'::regclass
         ) x
     )
     SELECT DISTINCT regexp_replace(pg_describe_object(d.classid, d.objid, d.objsubid), '^rule "?_RETURN"? on ', '') AS what
       FROM gone d
       LEFT JOIN pg_rewrite w ON d.classid = 'pg_rewrite'::regclass AND w.oid = d.objid
       LEFT JOIN pg_policy p ON d.classid = 'pg_policy'::regclass AND p.oid = d.objid
       LEFT JOIN pg_constraint k ON d.classid = 'pg_constraint'::regclass AND k.oid = d.objid
       LEFT JOIN pg_proc f ON d.classid = 'pg_proc'::regclass AND f.oid = d.objid
       LEFT JOIN pg_attrdef a ON d.classid = 'pg_attrdef'::regclass AND a.oid = d.objid
       LEFT JOIN pg_trigger g ON d.classid = 'pg_trigger'::regclass AND g.oid = d.objid
       LEFT JOIN pg_type y ON d.classid = 'pg_type'::regclass AND y.oid = d.objid
       LEFT JOIN pg_class o ON o.oid = coalesce(w.ev_class, p.polrelid, a.adrelid, g.tgrelid,
                                                CASE WHEN d.classid = 'pg_class'::regclass THEN d.objid END)
       JOIN pg_namespace i ON i.oid = coalesce(o.relnamespace, k.connamespace, f.pronamespace, y.typnamespace)
      WHERE i.nspname = ANY($4::text[]) AND NOT coalesce(g.tgisinternal, false)
        -- A relation's row type and an array type go with what they belong to, which is named itself.
        AND NOT coalesce(y.typrelid <> 0 OR EXISTS (SELECT 1 FROM pg_type e WHERE e.typarray = y.oid), false)
      ORDER BY 1`,
    schema, table, column, own,
  )
  return rows.map((r) => r.what)
}

/** A schema's name as pg_dump's --schema takes it: a pattern, so quoted to mean that name and no other. */
export function dumpPattern(schema: string): string {
  return `"${schema.replace(/"/g, '""')}"`
}

/**
 * The own roles of a database, read from the catalog of the instance it is or
 * was on, so also once it is gone.
 */
export async function ownRoleNames(instance: Pick<RawClient, '$queryRaw'>, database: string): Promise<string[]> {
  const prefix = ownRolePrefix(database)
  const rows = await instance.$queryRaw<Array<{ rolname: string }>>`
    SELECT rolname::text AS rolname FROM pg_roles WHERE left(rolname, length(${prefix})) = ${prefix} ORDER BY 1`
  return rows.map((r) => r.rolname).filter((name) => OWN_ROLE.test(name))
}

/**
 * Make a project's database ready for roles of its own, or bring what it was
 * given up to date: the plan's limits, and on a project's own database the key
 * the pooler opens its logins with. Idempotent. `renew` false leaves a database
 * that is ready as it is, which is what a grants sync asks for: the hourly pass
 * renews. Answers whether it is ready. Never throws: a project without it keeps
 * everything else a sync gives it, and the next one tries again.
 */
export async function prepareOwnRoles(
  projectId: string,
  db: RawClient,
  { placement, renew = false }: { placement?: ProjectDatabase; renew?: boolean } = {},
): Promise<boolean> {
  try {
    if (!(await installedIn(db))) return false
    const where = placement ?? (await projectDatabase(projectId))
    const own = where.tenancy === 'dedicated'
    // Reached through the pooler or not at all, as its other logins are
    // (lib/services/direct-access.ts directConnectionTarget).
    if (own && !poolerEndpoint(where.region)) return false
    const [state] = await db.$queryRaw<Array<{ configured: boolean; has_key: boolean; shared: boolean }>>`
      SELECT s.configured, s.has_key, public.backenly_direct_shared_database() AS shared FROM public.backenly_own_roles_state() s`
    if (!state || state.shared) return false
    if (!renew && state.configured && (state.has_key || !own)) return true

    let key: string | null = null
    if (own) {
      try {
        key = await ownLoginKey(where.region, where.database as string)
      } catch (err) {
        if (!isOwnLoginKeyMissing(err)) throw err
        once(
          `key:${where.region}`,
          `[OwnRoles] region=${where.region}: the pooler's database has no key for projects' own logins yet; the regional procedure (tools/managed-db/regional) adds it`,
        )
        return state.configured && state.has_key
      }
    }
    const { connectionLimit, ownRoles } = await directPostgresAllowanceFor(projectId)
    await db.$queryRaw`SELECT public.backenly_own_roles_configure(${key}, ${connectionLimit}::int, ${ownRoles}::int) AS changed`
    return true
  } catch (err) {
    console.warn(`[OwnRoles] project=${projectId}: not made ready for roles of its own (${reason(err)}); the next pass tries again`)
    return false
  }
}

/** Set whether a project's own roles may log in. Null where its database has none of this. */
async function setActive(projectId: string, active: boolean): Promise<number | null> {
  const db = await workspaceRawClient(projectId)
  if (!(await installedIn(db))) return null
  const [row] = await db.$queryRaw<Array<{ changed: number }>>`SELECT public.backenly_own_roles_set_active(${active}) AS changed`
  // A session that logged in while the first call ran outlived it: ended by
  // another, now that NOLOGIN has committed.
  if (!active) await db.$queryRaw`SELECT public.backenly_own_roles_set_active(false) AS changed`
  return Number(row?.changed ?? 0)
}

/**
 * Stop a project's own roles from logging in and end their sessions, for a
 * pause or a deletion. Asked for after the read-write login is stopped, so
 * nothing makes another meanwhile. Never throws: the hourly pass
 * (lib/projects/paused-logins.ts) asks again.
 */
export async function stopOwnRoles(projectId: string, why: string): Promise<void> {
  try {
    const changed = await setActive(projectId, false)
    if (changed) console.log(`[OwnRoles] project=${projectId}: ${changed} role(s) stopped (${why})`)
  } catch (err) {
    console.warn(`[OwnRoles] project=${projectId}: roles not stopped (${why}): ${reason(err)}; the hourly pass tries again`)
  }
}

/** Let the roles that could log in do so again, for a resume or a restore. Not while the project is paused. Never throws. */
export async function restoreOwnRoles(projectId: string, why: string): Promise<void> {
  try {
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { pausedAt: true } })
    if (!project || project.pausedAt) return
    const changed = await setActive(projectId, true)
    // A pause that came meanwhile stopped them before this let them in again.
    const now = await prisma.project.findUnique({ where: { id: projectId }, select: { pausedAt: true } })
    if (!now || now.pausedAt) {
      await setActive(projectId, false)
      return
    }
    if (changed) console.log(`[OwnRoles] project=${projectId}: ${changed} role(s) brought back (${why})`)
  } catch (err) {
    console.warn(`[OwnRoles] project=${projectId}: roles not brought back (${why}): ${reason(err)}; the hourly pass tries again`)
  }
}

/**
 * A database nobody has made ready yet, and its read-write login with it, when
 * the console reads them: backenly.create_role sends whoever asks too early to
 * that page. Never throws: the hourly pass does the same.
 */
async function readyNow(projectId: string, db: RawClient, rw: string): Promise<void> {
  try {
    const [state] = await db.$queryRaw<Array<{ configured: boolean }>>`SELECT configured FROM public.backenly_own_roles_state()`
    if (state?.configured || !(await prepareOwnRoles(projectId, db))) return
    await db.$queryRaw`SELECT public.backenly_own_roles_sync(${rw}) AS allowed`
  } catch (err) {
    console.warn(`[OwnRoles] project=${projectId}: not made ready for roles of its own (${reason(err)}); the hourly pass tries again`)
  }
}

/**
 * What a project has of its own, for the console. Null where its database can
 * have none, or where it could not be read: the logins are shown either way.
 * `rw`, its read-write login, is made ready for them first where it is not.
 */
export async function ownRolesStatus(projectId: string, rw: string | null = null): Promise<OwnRolesStatus | null> {
  try {
    const db = await workspaceRawClient(projectId)
    if (!(await installedIn(db))) return null
    if (rw) await readyNow(projectId, db, rw)
    const roles = await db.$queryRaw<
      Array<{ name: string; role: string; can_log_in: boolean; created_at: Date; connections: number; schemas: string[] }>
    >`SELECT name, role, can_log_in, created_at, connections, schemas FROM public.backenly_own_roles_list()`
    const schemas = await db.$queryRaw<Array<{ name: string; tables: number; bytes: bigint }>>`
      SELECT s.name,
             count(c.oid) FILTER (WHERE c.relkind IN ('r', 'p'))::int AS tables,
             coalesce(sum(pg_total_relation_size(c.oid)) FILTER (WHERE c.relkind IN ('r', 'p', 'm')), 0)::bigint AS bytes
        FROM public.backenly_own_schemas() s
        JOIN pg_namespace n ON n.nspname = s.name
        LEFT JOIN pg_class c ON c.relnamespace = n.oid
       GROUP BY s.name ORDER BY s.name`
    const [state] = await db.$queryRaw<Array<{ max_roles: number | null }>>`SELECT max_roles FROM public.backenly_own_roles_state()`
    return {
      roles: roles.map((r) => ({
        name: r.name,
        role: r.role,
        canLogIn: r.can_log_in,
        createdAt: new Date(r.created_at).toISOString(),
        connections: Number(r.connections),
        schemas: r.schemas,
      })),
      schemas: schemas.map((s) => ({ name: s.name, tables: Number(s.tables), bytes: Number(s.bytes) })),
      limit: state?.max_roles ?? null,
    }
  } catch (err) {
    console.warn(`[OwnRoles] project=${projectId}: its own schemas and roles could not be read (${reason(err)})`)
    return null
  }
}

/**
 * Remove one of a project's own roles for its admin: its sessions end and it can
 * no longer log in. One that owns something stays, stopped, as the owner of it
 * (backenly_own_role_remove says why), and is removed once it owns nothing.
 * Null when the project has no such role.
 */
export async function removeOwnRole(projectId: string, role: string): Promise<'removed' | 'stopped' | null> {
  if (!OWN_ROLE.test(role)) return null
  const db = await workspaceRawClient(projectId)
  if (!(await installedIn(db))) return null
  const ask = async () =>
    (await db.$queryRaw<Array<{ outcome: 'removed' | 'stopped' | null }>>`SELECT public.backenly_own_role_remove(${role}) AS outcome`)[0]?.outcome ?? null
  let outcome = await ask()
  if (!outcome) return null
  // A session that logged in while the first call ran outlived it: ended by
  // another, now that NOLOGIN has committed.
  if (outcome === 'stopped') outcome = (await ask()) ?? 'removed'
  await prisma.auditLog
    .create({
      data: {
        projectId,
        action: 'OWN_DATABASE_ROLE_REMOVED',
        type: 'security',
        details: JSON.stringify({ roleName: role, outcome }),
        timestamp: new Date(),
      },
    })
    .catch(() => {})
  return outcome
}

/**
 * Remove every schema and role a project made itself from a database that
 * outlives it: a self-hosted deployment's, when its project is deleted
 * (lib/projects/delete.ts), in that deletion's transaction. Does nothing on a
 * database that has none of this, which is every shared one on Backenly Cloud;
 * a project's own database is dropped whole instead.
 */
export async function removeAllOwn(tx: Pick<RawClient, '$queryRaw'>): Promise<void> {
  if (!(await installedIn(tx))) return
  await tx.$queryRaw`SELECT public.backenly_own_remove_all() AS removed`
}

// ── The hourly pass ──────────────────────────────────────────────────────────

/** Every role of any project's own on a region's data instance, with whether its database is still there. */
async function rolesOn(region: CloudRegionId): Promise<Array<{ role: string; orphan: boolean }>> {
  const rows = await dataInstanceRawClient(region).$queryRaw<Array<{ role: string; orphan: boolean }>>`
    SELECT r.rolname::text AS role,
           NOT EXISTS (SELECT 1 FROM pg_database d
                        WHERE left(encode(sha256(convert_to(d.datname::text, 'UTF8')), 'hex'), 12) = substring(r.rolname FROM 10 FOR 12)) AS orphan
      FROM pg_roles r
     WHERE r.rolname ~ '^bkn_role_[0-9a-f]{12}_[0-9a-f]{12}$'
     ORDER BY 1`
  return rows
}

/**
 * The hourly pass (instrumentation.ts, on the home region's scheduler):
 *
 *   - every project with a read-write login, or with roles of its own, has its
 *     plan's limits and its key up to date, and where schema changes are
 *     allowed its login has what it needs to make schemas (a login allowed them
 *     before this existed gets it here);
 *   - a role whose database is gone is dropped: a deletion drops them itself,
 *     and one that stopped in between leaves them, unable to connect anywhere.
 *
 * One project at a time, projects in a region this process cannot reach left
 * for the next pass. Says what it did only when it did something. Never throws.
 */
export async function reconcileOwnRoles(): Promise<{ prepared: number; synced: number; dropped: number }> {
  const result = { prepared: 0, synced: 0, dropped: 0 }
  const regions = CLOUD_REGIONS.map((r) => r.id).filter((id) => regionDataInstanceUrl(id) !== undefined)
  const prefixes = new Set<string>()
  for (const region of regions) {
    try {
      for (const { role, orphan } of await rolesOn(region)) {
        if (!orphan) {
          prefixes.add(role.slice(0, 'bkn_role_'.length + 13))
          continue
        }
        const [row] = await dataInstanceRawClient(region).$queryRaw<Array<{ gone: boolean }>>`
          SELECT public.backenly_direct_drop_role(${role}) AS gone`
        if (row?.gone) result.dropped += 1
      }
    } catch (err) {
      once(`sweep:${region}`, `[OwnRoles] region=${region}: projects' own roles not checked (${reason(err)}); the next pass tries again`)
    }
  }

  const [logins, databases] = await Promise.all([
    prisma.databaseCredential.findMany({ where: { mode: 'READ_WRITE' }, select: { projectId: true } }).catch(() => []),
    prefixes.size === 0
      ? []
      : prisma.project.findMany({ where: { databaseName: { not: null } }, select: { id: true, databaseName: true } }).catch(() => []),
  ])
  const ids = new Set([
    ...logins.map((l) => l.projectId),
    ...databases.filter((p) => prefixes.has(ownRolePrefix(p.databaseName as string))).map((p) => p.id),
  ])
  const { reachable } = await partitionReachable([...ids].map((id) => ({ id })))
  for (const { id } of reachable) {
    try {
      const db = await workspaceRawClient(id)
      if (!(await prepareOwnRoles(id, db, { renew: true }))) continue
      result.prepared += 1
      const { directAccessRoleNames, schemaChangesAllowed, syncDirectAccessGrants } = await import('@/lib/services/direct-access')
      const { rw } = directAccessRoleNames(id)
      if (!(await schemaChangesAllowed(id))) continue
      const [state] = await db.$queryRaw<Array<{ may_create: boolean }>>`SELECT may_create FROM public.backenly_own_roles_state(${rw})`
      if (state?.may_create) continue
      await syncDirectAccessGrants(id)
      result.synced += 1
    } catch (err) {
      console.warn(`[OwnRoles] project=${id}: not brought up to date (${reason(err)}); the next pass tries again`)
    }
  }
  if (result.synced + result.dropped > 0) {
    console.log(`[OwnRoles] hourly pass: ${result.synced} login(s) given schemas and roles of their own, ${result.dropped} role(s) of deleted databases dropped`)
  }
  return result
}

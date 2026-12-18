/**
 * Preview-branch engine — clone, diff, merge, discard.
 *
 * The economics are the point: on Backenly's multi-tenant architecture a
 * branch is one CREATE SCHEMA plus per-table LIKE-clones — effectively free,
 * where instance-per-project competitors pay for a whole machine per
 * environment.
 *
 * Contract:
 *   • create   — structural clone (LIKE … INCLUDING ALL: types, defaults,
 *                NOT NULL, indexes), with row security, sequences and foreign
 *                keys replicated; rows are copied only with includeData, all
 *                from one snapshot of main. Main's schema at this moment is
 *                kept as the branch's base.
 *   • diff     — the migrations applied on the branch, the row security and
 *                functions staged on it, what they changed against the base,
 *                and any table main changed since.
 *   • merge    — replays the branch's migrations, then its staged row
 *                security, then its staged functions onto main, as one
 *                governed change, refused when main changed a table they
 *                touch; the branch's schema is then dropped.
 *   • discard  — DROP SCHEMA CASCADE, registry-guarded.
 *
 * Schema changes ON a branch go through lib/branches/migrate.ts, and row
 * security and function code through lib/branches/staged-steps.ts, both of
 * which log them; a branch with a log merges by replaying it onto main
 * (replayMerge), and one created before logging merges the older additive way.
 */

import type { PoolClient } from 'pg'
import { projectDatabase, projectPool, workspaceRawClient } from '@/lib/data-plane/regional'
import { prisma } from '@/lib/db/prisma'
import { executeAction } from '@/lib/ai/minimal-executor'
import { readWorkspaceSchema } from '@/lib/typegen/schema-reader'
import { mapPgType } from '@/lib/import/supabase-map'
import { computeSchemaDiff, validateBranchName, branchSchemaName, type SchemaDiff } from './diff'
import { replicateRls, verifyRlsParity, type RlsCloneResult } from './rls-clone'
import { isolateBranchSequences, levelIdentitySequences, verifySequenceIsolation } from './sequence-isolation'
import { replicateForeignKeys, verifyForeignKeyParity, type ForeignKeyCloneResult } from './fk-clone'
import { tablesHidingRows } from './copy-visibility'
import { PLATFORM_IDENTITY } from '@/lib/data-plane/as-owner'
import { rlsSessionParams, rlsSessionSql } from '@/lib/services/rls-session'
import { registerSchemaByName } from '@/lib/postgrest/registration'
import { BranchCreateBusyError, withBranchCreateLock } from './create-lock'
import type { StagedStep } from './staged-steps'
import { authorsOf, displayPrefix, type MergeAuthorship, type RecordedAuthor } from '@/lib/changes/authorship'
import { quoteIdent } from '@/lib/changes/names'

/** How many branches a project may have active at once. */
export const MAX_ACTIVE_BRANCHES = 5

/**
 * A branch schema lives beside its project's own, in the project's database in
 * its region: cloned from there, read from there, dropped from there.
 */
function branchPool(projectId: string) {
  return projectPool(projectId, 'branches', { max: 4 })
}

/** Read a WorkspaceSchema-shaped snapshot for an arbitrary schema name. */
async function readSchemaSnapshot(projectId: string, schemaName: string) {
  const pool = await branchPool(projectId)
  const res = await pool.query(
    `SELECT table_name, column_name, data_type, udt_name, is_nullable = 'YES' AS is_nullable
       FROM information_schema.columns
      WHERE table_schema = $1
      ORDER BY table_name, ordinal_position`,
    [schemaName],
  )
  const tables = new Map<string, { tableName: string; columns: any[] }>()
  for (const r of res.rows) {
    if (r.table_name.startsWith('_')) continue // reserved plumbing
    let t = tables.get(r.table_name)
    if (!t) {
      t = { tableName: r.table_name, columns: [] }
      tables.set(r.table_name, t)
    }
    t.columns.push({
      tableName: r.table_name,
      columnName: r.column_name,
      dataType: r.data_type,
      udtName: r.udt_name,
      isNullable: r.is_nullable,
      columnDefault: null,
      isPrimaryKey: false,
      isForeignKey: false,
      ordinalPosition: t.columns.length + 1,
    })
  }
  return { projectId, schemaName, tables: [...tables.values()], generatedAt: new Date().toISOString() }
}

import { assertCloudEdition, isCloudEdition } from '@/lib/edition/cloud-only'

export interface CreateBranchOptions {
  /**
   * Copy main's rows into the branch. OFF by default, and that default is the
   * important part.
   *
   * Supabase ships the same feature with the same default and states the reason
   * outright: "New branches do not start with any data from your main project.
   * This is meant to better protect your sensitive production data." A branch is
   * for testing a schema change, and a full copy of production multiplies the
   * blast radius of every mistake made against it.
   *
   * When it IS requested, RLS is replicated first (see below), so the copy is
   * governed by the same policies as the original rather than lying open.
   */
  includeData?: boolean
}

export async function createBranch(
  projectId: string,
  userId: string,
  rawName: string,
  options: CreateBranchOptions = {},
) {
  assertCloudEdition('Preview branches')
  // Normalize BEFORE validation and use the slug everywhere — the validator
  // lowercases internally, so "Add-Payments" must become "add-payments" here
  // or the schema identifier and registry would carry the un-normalized form.
  const name = rawName.trim().toLowerCase()
  const nameError = validateBranchName(name)
  if (nameError) return { ok: false as const, error: nameError }

  // One create at a time per project, so the limit is counted with no other
  // create between the count and its row (lib/branches/create-lock.ts).
  try {
    return await withBranchCreateLock(projectId, () => cutBranch(projectId, userId, name, options))
  } catch (err) {
    if (err instanceof BranchCreateBusyError) return { ok: false as const, error: err.message }
    throw err
  }
}

/**
 * Each table's columns that an insert may set, in column order, and whether
 * one of them is an identity column GENERATED ALWAYS. A generated column is
 * left out: the database computes it and refuses a value for it.
 */
async function writableColumns(
  client: PoolClient,
  schema: string,
  tables: string[],
): Promise<Map<string, { names: string[]; alwaysIdentity: boolean }>> {
  const { rows } = await client.query<{ table_name: string; names: string[] | null; always_identity: boolean | null }>(
    `SELECT c.relname AS table_name,
            array_agg(a.attname::text ORDER BY a.attnum) FILTER (WHERE a.attgenerated = '') AS names,
            bool_or(a.attidentity = 'a') AS always_identity
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = $1
       LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relname = ANY($2::text[])
      GROUP BY c.relname`,
    [schema, tables],
  )
  return new Map(rows.map((r) => [r.table_name, { names: r.names ?? [], alwaysIdentity: r.always_identity === true }]))
}

/** createBranch, under the project's branch-creation lock. */
async function cutBranch(projectId: string, userId: string, name: string, options: CreateBranchOptions) {
  const active = await prisma.workspaceBranch.count({ where: { projectId, status: 'active' } })
  if (active >= MAX_ACTIVE_BRANCHES) {
    return { ok: false as const, error: `Branch limit reached (${MAX_ACTIVE_BRANCHES} active) — merge or discard one first.` }
  }
  const dupe = await prisma.workspaceBranch.findFirst({ where: { projectId, name, status: 'active' } })
  if (dupe) return { ok: false as const, error: `A branch named "${name}" already exists.` }

  const mainSchema = `workspace_${projectId}`
  const schemaName = branchSchemaName(projectId, name)
  // Two short names that differ only by - and _ write the same identifier
  // (branchSchemaName). Said here, by name, rather than as CREATE SCHEMA's
  // "already exists" from the middle of the clone.
  const sameSchema = await prisma.workspaceBranch.findFirst({
    where: { projectId, schemaName, status: 'active' },
    select: { name: true },
  })
  if (sameSchema) {
    return {
      ok: false as const,
      error: `"${name}" would share its database schema with the open branch "${sameSchema.name}". Pick a name that differs by more than - and _.`,
    }
  }
  const main = await readWorkspaceSchema(projectId)
  // Main as it was when the branch was cut. A merge compares main now against
  // this, so a change made on main since is told apart from one made here.
  const base = await readSchemaSnapshot(projectId, mainSchema)

  const includeData = options.includeData === true
  let rls: RlsCloneResult = { policiesCreated: 0, tablesEnabled: 0, tablesForced: 0, failures: [] }
  let sequencesIsolated = 0
  let foreignKeys: ForeignKeyCloneResult = { created: 0, skipped: [] }
  /** Each table's rows copied into the branch, when its data was asked for. */
  let rowsCopied: Record<string, number> | null = null

  const pool = await branchPool(projectId)
  const client = await pool.connect()
  try {
    // One snapshot of main for every table. With foreign keys on the branch, a
    // child copied after a write main committed mid-clone could name a parent
    // copied before it, and the key would refuse the branch.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
    // As Backenly, seeing every row: the service-role session every policy
    // Backenly writes admits, as a restore and the vault copies take it
    // (lib/data-plane/as-owner.ts). Every workspace table forces row-level
    // security, which binds this connection too (it owns the tables and does
    // not bypass RLS), so as nobody the copy read an owner-scoped table as
    // empty and copied none of its rows, said nothing, and was refused writing
    // a table only the service role may write (production, 2026-12-10: "new row
    // violates row-level security policy for table "categories""). The keys
    // replicated after the copy are checked against the rows under the same
    // policies, so they need it too. Transaction-local: it ends with this
    // transaction and never reaches the pooled connection's next user.
    await client.query(rlsSessionSql(), rlsSessionParams(PLATFORM_IDENTITY))
    await client.query(`CREATE SCHEMA "${schemaName}"`)
    for (const t of main.tables) {
      await client.query(
        `CREATE TABLE "${schemaName}"."${t.tableName}" (LIKE "${mainSchema}"."${t.tableName}" INCLUDING ALL)`,
      )
    }

    // ── Row security, before any data exists ──────────────────────────────
    //
    // INCLUDING ALL does not copy RLS: not the flag, not FORCE, not one policy.
    // Verified on PG 16, not read from the docs — a clone came up with
    // relrowsecurity = false and a non-privileged role saw every fixture row.
    //
    // Ordered before the data copy on purpose. Replicating afterwards would
    // leave a window, however short, in which a full copy of production sits in
    // a schema with no policies on it.
    rls = await replicateRls(client, mainSchema, schemaName)
    if (rls.failures.length > 0) {
      // A branch missing even one policy is a hole, and a hole reported as a
      // ready branch is exactly the failure this ordering exists to prevent.
      throw new Error(
        `could not replicate ${rls.failures.length} row-security policy/policies ` +
        `(${rls.failures[0].table}.${rls.failures[0].policy}: ${rls.failures[0].error})`,
      )
    }

    // ── Its own counters, before any write can happen ─────────────────────
    //
    // LIKE INCLUDING ALL copies a serial column's DEFAULT verbatim, so the clone
    // has no sequence of its own and still reads nextval on MAIN's. Measured on
    // PG 16: one insert into main and one into the branch produced ids 1 and 2
    // from the same counter. A branch that advances production's sequence on
    // every write is not isolated from production.
    //
    // Ordered before the data copy so the sequence is level with main before any
    // row lands, and so the very first branch write already uses a local counter.
    const seq = await isolateBranchSequences(client, schemaName)
    // An identity column has a counter of its own already, but at its start:
    // level it with main's too, or the first insert after a copy with data
    // takes an id a copied row holds.
    await levelIdentitySequences(client, mainSchema, schemaName)

    if (includeData) {
      // Every row or none: a table whose policies would show the copy only
      // part of it refuses the branch, by name, rather than copying that part
      // (lib/branches/copy-visibility.ts). Decided from the catalog, since a
      // count read through the same policies would agree with the copy.
      const hidden = await tablesHidingRows(client, mainSchema, main.tables.map((t) => t.tableName))
      if (hidden.length > 0) {
        throw new Error(
          `Backenly cannot read every row of ${hidden.map((h) => `"${h.table}"`).join(', ')}: ${hidden[0].reason}` +
          `${hidden.length > 1 ? ` (and ${hidden.length - 1} more)` : ''}. Nothing was created. Create the branch without data, ` +
          'or let the service role read those tables.',
        )
      }
      // Only the columns an insert may set, by name. The database computes a
      // generated column itself and refuses a value for one, so copying every
      // column failed on any table with full-text search ("cannot insert a
      // non-DEFAULT value into column "search_vector""); an identity column
      // GENERATED ALWAYS refuses one too, unless the insert overrides it. The
      // branch computes its generated values from the copied columns, and
      // keeps main's ids.
      const writable = await writableColumns(client, mainSchema, main.tables.map((t) => t.tableName))
      rowsCopied = {}
      for (const t of main.tables) {
        const columns = writable.get(t.tableName)
        if (!columns) throw new Error(`"${t.tableName}" was not found on main to copy its rows`)
        const list = columns.names.map(quoteIdent).join(', ')
        try {
          const res = await client.query(
            list
              ? `INSERT INTO "${schemaName}"."${t.tableName}" (${list})${columns.alwaysIdentity ? ' OVERRIDING SYSTEM VALUE' : ''} ` +
                `SELECT ${list} FROM "${mainSchema}"."${t.tableName}"`
              // No column an insert may set: each copied row takes its defaults.
              : `INSERT INTO "${schemaName}"."${t.tableName}" SELECT FROM "${mainSchema}"."${t.tableName}"`,
          )
          rowsCopied[t.tableName] = res.rowCount ?? 0
        } catch (err: any) {
          throw new Error(`copying the rows of "${t.tableName}" failed: ${err?.message ?? err}`)
        }
      }
    }

    // ── Foreign keys, after the rows ──────────────────────────────────────
    //
    // LIKE copies no foreign key, and without them a branch accepted rows
    // production refuses: production QA watched an agent insert orders for a
    // user that did not exist. Each key main has is created here, pointing at
    // the branch's own tables, and checked against the rows just copied.
    const copied = main.tables.map((t) => t.tableName)
    foreignKeys = await replicateForeignKeys(client, mainSchema, schemaName, copied)
    const keys = await verifyForeignKeyParity(client, mainSchema, schemaName, copied)
    if (!keys.ok) throw new Error(keys.reason ?? 'foreign key parity check failed')

    // Belt and braces: assert against the live catalog that the branch is at
    // least as protected as main, rather than trusting the return values above.
    const parity = await verifyRlsParity(client, mainSchema, schemaName)
    if (!parity.ok) throw new Error(parity.reason ?? 'row-security parity check failed')

    const iso = await verifySequenceIsolation(client, schemaName)
    if (!iso.ok) throw new Error(iso.reason ?? 'sequence isolation check failed')
    sequencesIsolated = seq.isolated

    await client.query('COMMIT')
  } catch (e: any) {
    await client.query('ROLLBACK').catch(() => {})
    // CREATE SCHEMA and every clone are transactional: rollback removes what
    // this attempt created. Dropping here could destroy an existing branch
    // when CREATE SCHEMA itself failed because its identifier already exists.
    return { ok: false as const, error: `Branch clone failed: ${e?.message ?? 'unknown error'}` }
  } finally {
    client.release()
  }

  // ── Make the branch servable ──────────────────────────────────────────────
  //
  // PostgREST's exposed-schema list is static configuration; a schema missing
  // from it answers PGRST106 for every table. Registration is what turns the
  // clone from a sandbox into an environment a key can be pointed at.
  //
  // It is reached only because RLS was replicated and parity was verified above.
  // registerSchemaByName re-checks that independently before it will accept a
  // `_br_` schema, so this is a request rather than an assertion.
  const reg = await registerSchemaByName(schemaName).catch((e: any) => ({
    registered: false, schema: schemaName, error: e?.message ?? String(e),
  }))
  if (!reg.registered) {
    // Refuse the whole branch rather than leave one that cannot be served. A
    // branch whose API 404s is indistinguishable from a broken backend, and the
    // user has no way to tell which they are looking at.
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => {})
    return {
      ok: false as const,
      error: `Branch created but could not be served: ${reg.error ?? 'registration failed'}`,
    }
  }

  const row = await prisma.workspaceBranch.create({
    data: { projectId, name, schemaName, createdBy: userId, baseSnapshot: toBaseSnapshot(base) },
  })
  await audit(projectId, userId, 'BRANCH_CREATED', {
    branch: name,
    tables: main.tables.length,
    includeData,
    policiesReplicated: rls.policiesCreated,
    tablesForced: rls.tablesForced,
    sequencesIsolated,
    foreignKeysReplicated: foreignKeys.created,
    foreignKeysSkipped: foreignKeys.skipped,
    ...(rowsCopied ? { rowsCopied } : {}),
  })
  return {
    ok: true as const,
    branch: row,
    tablesCloned: main.tables.length,
    dataCopied: includeData,
    /** Each table's rows copied from main, by table; null when no data was copied. */
    rowsCopied,
    policiesReplicated: rls.policiesCreated,
    sequencesIsolated,
    foreignKeysReplicated: foreignKeys.created,
    // Keys into a table a branch does not copy, said rather than dropped quietly.
    foreignKeysSkipped: foreignKeys.skipped,
  }
}

/** What is kept of main's schema at branch time: enough for computeSchemaDiff. */
type SchemaSnapshot = Awaited<ReturnType<typeof readSchemaSnapshot>>

function toBaseSnapshot(s: SchemaSnapshot) {
  return {
    tables: s.tables.map((t) => ({
      tableName: t.tableName,
      columns: t.columns.map((c: any) => ({ columnName: c.columnName, dataType: c.dataType, isNullable: c.isNullable })),
    })),
  }
}

function fromBaseSnapshot(raw: unknown): { tables: Array<{ tableName: string; columns: any[] }> } | null {
  const tables = (raw as { tables?: unknown })?.tables
  return Array.isArray(tables) ? { tables: tables as Array<{ tableName: string; columns: any[] }> } : null
}

/** Tables a schema diff touches, by name. */
function touchedTables(d: SchemaDiff): string[] {
  return [
    ...d.addedTables.map((t) => t.tableName),
    ...d.droppedTables,
    ...d.altered.map((a) => a.table),
  ]
}

export interface BranchDiff {
  /** What changed on the branch, against main as it was when the branch was cut. */
  diff: SchemaDiff
  branch: string
  /** The statements applied on the branch, in order: exactly what a merge replays. */
  migrations: string[]
  /**
   * Row security and functions staged on the branch, in the order a merge
   * replays them after the statements: row security, then functions
   * (lib/branches/staged-steps.ts).
   */
  staged: StagedStep[]
  /** Tables main has changed since the branch was cut. */
  mainChanged: string[]
  /**
   * Of those, the ones the branch's migrations touch or its staged row
   * security sets; "row security on <table>" for staged rules whose table's
   * rules production changed since they were staged; and "function <name>"
   * for a staged function whose production function changed since it was
   * staged: a merge is refused while any remain.
   */
  conflicts: string[]
  /** False for a branch created before migrations were recorded: it merges the old, additive way. */
  recorded: boolean
  /**
   * Who wrote what a merge replays: each person and agent's key behind its
   * migrations and staged steps, once, in the order they first wrote on the
   * branch. The merge's change records them apart from the person who merges
   * it (lib/changes/authorship.ts).
   */
  authors: RecordedAuthor[]
}

export async function diffBranch(projectId: string, branchId: string): Promise<
  | ({ ok: true } & BranchDiff)
  | { ok: false; error: string }
> {
  assertCloudEdition('Preview branches')
  const branch = await prisma.workspaceBranch.findFirst({
    where: { id: branchId, projectId, status: 'active' },
  })
  if (!branch) return { ok: false, error: 'Branch not found or not active' }

  const { branchLog, tablesTouched } = await import('./migrate')
  const { branchSteps, stagedTables } = await import('./staged-steps')
  const [main, br, log, staged] = await Promise.all([
    readSchemaSnapshot(projectId, `workspace_${projectId}`),
    readSchemaSnapshot(projectId, branch.schemaName),
    branchLog(branch.id),
    branchSteps(branch.id),
  ])
  const migrations = log.flatMap((m) => m.statements)
  // From the same read as what the merge replays, so it credits exactly that.
  const authors = authorsOf([
    ...log
      .filter((m) => m.statements.length > 0)
      .map((m) => ({ userId: m.appliedBy, apiKeyId: m.apiKeyId, keyRecorded: m.keyRecorded, at: m.appliedAt })),
    ...staged.map((s) => ({ userId: s.stagedBy, apiKeyId: s.apiKeyId, keyRecorded: true, at: s.stagedAt })),
  ])
  const base = fromBaseSnapshot(branch.baseSnapshot)

  // A branch from before baseSnapshot existed can only be compared with main
  // as it is now, which is the old two-way diff and cannot see main's changes.
  // Nothing can be staged on one (staged-steps.ts refuses it).
  if (!base) {
    return {
      ok: true,
      branch: branch.name,
      diff: computeSchemaDiff(main as any, br as any),
      migrations,
      staged,
      mainChanged: [],
      conflicts: [],
      recorded: false,
      authors,
    }
  }

  const mainChanged = touchedTables(computeSchemaDiff(base as any, main as any))
  // Row security staged for a table main has changed since was tested against
  // a table production no longer has, as a statement touching it would be.
  const touched = new Set([...tablesTouched(migrations), ...stagedTables(staged)])
  // So is a staged function whose production function changed since it was
  // staged: its card said what it replaces, and production runs other code now.
  const { functionConflicts, rlsConflicts } = await import('./staged-steps')
  const changedFunctions = await functionConflicts(projectId, staged)
  // And staged row security whose table's rules production changed since it
  // was staged: the merge would replace them, unread.
  const changedRules = await rlsConflicts(projectId, staged)
  const { withRenames } = await import('./renames')
  return {
    ok: true,
    branch: branch.name,
    diff: withRenames(computeSchemaDiff(base as any, br as any), migrations, base as any, br as any),
    migrations,
    staged,
    mainChanged,
    conflicts: [...mainChanged.filter((t) => touched.has(t)), ...changedRules, ...changedFunctions],
    recorded: true,
    authors,
  }
}

/**
 * Remove a branch's schema. While PostgREST serves it, it is unregistered now
 * and dropped at least two minutes later (lib/postgrest/retire-schema.ts): a
 * cache rebuild that read the list before the unregister, and queried after
 * the drop, failed and answered 503 for every request until it was retried.
 * A schema nothing serves is dropped at once.
 */
async function dropBranchSchema(projectId: string, schemaName: string): Promise<void> {
  if (!schemaName.startsWith(`workspace_${projectId}_br_`)) {
    throw new Error('Refusing to drop a non-branch schema')
  }
  const { servedAmong, unregisterSchemaOn } = await import('@/lib/postgrest/registration')
  const db = await workspaceRawClient(projectId)
  if ((await servedAmong(db, [schemaName])).length > 0) {
    const { scheduleSchemaDrop } = await import('@/lib/postgrest/retire-schema')
    await unregisterSchemaOn(db, schemaName)
    // Where the branch is: its project's own database, when it has one.
    const placement = await projectDatabase(projectId)
    await scheduleSchemaDrop(prisma, {
      projectId,
      region: placement.region,
      schemas: [schemaName],
      ...(placement.tenancy === 'dedicated' ? { database: placement.database } : {}),
    })
    return
  }
  const pool = await branchPool(projectId)
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
}

/** Who asked for a merge (mergeBranch). */
export interface MergeOptions {
  /**
   * `person` (the default): a person merging the branch themselves, in the
   * dashboard (app/api/projects/[id]/branches/[branchId]/route.ts). They are
   * the reviewer (./protection.ts): their merge runs on any project, a branch
   * from before Backenly recorded its changes included.
   * `agent`: an agent's merge request, run once a person approved it
   * (lib/ai/brain/tools.ts merge_branch). On a protected production such a
   * request for a branch from before Backenly recorded its changes that adds
   * tables is refused (BRANCH_TOO_OLD): its card cannot list the row security
   * creating them installs.
   */
  requestedBy?: 'person' | 'agent'
}

/**
 * Merge a branch into production.
 *
 * What runs, whoever asks:
 *   - without a pin (no approvedMigrations): the branch as it is now;
 *   - with one: exactly the statements, staged steps and, on a protected
 *     production, generated endpoints it names, or nothing (MERGE_STALE). The
 *     dashboard's confirm and every agent request send the pin of what they
 *     listed (./merge-mark.ts mergePin);
 *   - a branch cut before Backenly recorded what a branch changes, with steps
 *     staged on it, is refused (BRANCH_TOO_OLD); one that adds tables is
 *     refused too on a protected production when an agent asked for it
 *     (MergeOptions.requestedBy).
 */
export async function mergeBranch(
  projectId: string,
  userId: string,
  branchId: string,
  /**
   * The exact statements a human approved, when this merge executes an
   * approval. The approvals contract is "what executes is exactly what the
   * human read" — but the branch log kept accepting statements while the
   * request sat in the queue, and the replay read the log as it was at
   * EXECUTION time. An agent could park an innocent merge and append anything
   * it liked before the click. With the approved list pinned, a grown or
   * reordered log refuses with MERGE_STALE instead of running unread DDL.
   */
  approvedMigrations?: string[],
  /**
   * The staged row security and functions a human approved, as the digests of
   * their exact calls in replay order (lib/branches/merge-request.ts). Pinned
   * like the statements: a step staged, or a call that differs, after the
   * approval refuses with MERGE_STALE. An approval pinned to statements alone
   * (one requested before steps could be staged) approved none, so it refuses
   * a branch that holds any.
   */
  approvedSteps?: string[],
  /**
   * The endpoints Backenly generates for the tables the merge creates, as the
   * approval lists them (lib/services/domain-endpoints.ts mergeEndpointPins).
   * Creating a table on production registers them as functions, and the
   * branch never had them, so a person reads their code on the merge's card.
   * Pinned like the statements: an approval whose list is not what the merge
   * would register now refuses with MERGE_STALE, and each table's CREATE_TABLE
   * registers its own pinned list or nothing (it fails, and the merge is
   * restored). An approval pinned to statements alone approved none, so it
   * refuses a merge that would register any. Only on a protected production:
   * elsewhere the endpoints register as generated when the merge runs, as
   * they did before merges listed them, and a pin of them is not checked.
   */
  approvedEndpoints?: string[],
  opts: MergeOptions = {},
) {
  assertCloudEdition('Preview branches')
  const result = await diffBranch(projectId, branchId)
  // Re-shape the early return explicitly — passing `result` through would leak
  // diffBranch's ok-variant into mergeBranch's inferred return union (this
  // tsconfig doesn't narrow boolean discriminants).
  if (!result.ok) {
    return { ok: false as const, error: (result as { ok: false; error: string }).error }
  }
  const d = result as Extract<Awaited<ReturnType<typeof diffBranch>>, { ok: true }>

  // An approval of a merge that carries staged steps marks its statements
  // (./merge-request.ts MERGE_CARRIES_STEPS), so that a server from before
  // steps could be staged, which replays the statements alone and closes the
  // branch, refuses it as stale instead of dropping the rules and functions a
  // person approved. The mark is set aside here, and such an approval must
  // carry the steps it pins.
  const { MERGE_CARRIES_STEPS } = await import('./merge-request')
  const marked = approvedMigrations?.[0] === MERGE_CARRIES_STEPS
  const approvedStatements = marked ? approvedMigrations!.slice(1) : approvedMigrations
  if (marked && !approvedSteps) {
    return {
      ok: false as const,
      code: 'MERGE_STALE' as const,
      error: 'This merge was approved with staged steps, but the approval names none. Nothing was applied. Ask for a new merge.',
    }
  }

  if (approvedStatements) {
    const now = d.migrations.join('\n')
    const approved = approvedStatements.join('\n')
    if (now !== approved) {
      return {
        ok: false as const,
        code: 'MERGE_STALE' as const,
        error:
          `The branch's migration log changed after the merge was approved ` +
          `(approved ${approvedStatements.length} statement(s), the log now holds ${d.migrations.length}). ` +
          `Nothing was applied. Ask for a new merge so a human reads the statements that would actually run.`,
      }
    }
  }

  // A branch cut before Backenly recorded what a branch changes merges the
  // older additive way, which replays no staged step. Nothing can be staged on
  // one (./staged-steps.ts refuses it), so steps found on one are refused here,
  // whoever asks for the merge, rather than dropped while the branch closes.
  if (!d.recorded && d.staged.length > 0) {
    return {
      ok: false as const,
      code: 'BRANCH_TOO_OLD' as const,
      error:
        `Preview branch "${d.branch}" was cut before Backenly recorded what a branch changes, so its merge cannot ` +
        `carry the ${d.staged.length} row-security or function step(s) staged on it. Nothing was applied. Create a ` +
        `new branch with branch { "action": "create" }, and apply and stage the change there.`,
    }
  }

  const { isProductionProtected } = await import('./protection')
  const guarded = await isProductionProtected(projectId)

  // A branch from before Backenly recorded what a branch changes creates each
  // table it added with Backenly's create_table, which installs the row
  // security Backenly infers from the table's columns: rules no card can list
  // exactly, since production does not have the table yet. On a protected
  // production an agent's request for such a merge is refused
  // (./merge-request.ts does not put it to a person), and so is one approved
  // before protection was turned on: the change is made on a new branch. A
  // person merging it themselves is the reviewer (./protection.ts), and their
  // confirm lists each table it creates (./merge-request.ts legacyLines), so
  // their merge runs.
  if (!d.recorded && d.diff.addedTables.length > 0 && guarded && opts.requestedBy === 'agent') return legacyRefused(d)

  const pinnedSteps = approvedSteps ?? (approvedStatements ? [] : undefined)
  if (pinnedSteps) {
    const { pinnedDigests } = await import('./staged-steps')
    // From each step's exact call, as it would run now, never from a stored digest.
    if (pinnedDigests(d.staged).join('\n') !== pinnedSteps.join('\n')) {
      return {
        ok: false as const,
        code: 'MERGE_STALE' as const,
        error:
          `The row security and functions staged on the branch changed after the merge was approved ` +
          `(approved ${pinnedSteps.length} staged step(s), the branch now holds ${d.staged.length}). ` +
          `Nothing was applied. Ask for a new merge so a human reads what would actually run.`,
      }
    }
  }

  // The endpoints Backenly generates for the tables the merge creates, pinned
  // the same way on a protected production, and handed to each table's
  // CREATE_TABLE so that it registers only what was approved. Elsewhere they
  // register as generated when the merge runs, as before merges listed them: a
  // table added to production between the confirm and the merge does not
  // refuse a person's merge there (./merge-request.ts says which on the card).
  const pinnedEndpoints = guarded ? (approvedEndpoints ?? (approvedStatements ? [] : undefined)) : undefined
  let endpointPins: Record<string, string[]> | undefined
  if (pinnedEndpoints) {
    const { endpointPinsByTable, mergeEndpointPins, planEndpointsForNewTables } = await import('@/lib/services/domain-endpoints')
    const created = await tablesTheMergeCreates(d)
    const planned = await planEndpointsForNewTables(projectId, created)
    const now = mergeEndpointPins(planned)
    if (now.join('\n') !== [...pinnedEndpoints].sort().join('\n')) {
      return {
        ok: false as const,
        code: 'MERGE_STALE' as const,
        error:
          `The functions Backenly generates for the tables this merge creates are not the ones approved ` +
          `(approved ${pinnedEndpoints.length}, the merge would register ${now.length}): the project changed since. ` +
          `Nothing was applied. Ask for a new merge so a human reads the code that would actually register.`,
      }
    }
    endpointPins = endpointPinsByTable(created, planned)
  }

  if (d.recorded) return replayMerge(projectId, userId, branchId, d, endpointPins)
  return legacyAdditiveMerge(projectId, userId, branchId, d, endpointPins)
}

/** The tables a merge creates on production, in the order it creates them (lower case, as CREATE_TABLE records them). */
export async function tablesTheMergeCreates(d: Pick<BranchDiff, 'recorded' | 'migrations' | 'diff'>): Promise<string[]> {
  if (d.recorded) {
    const { tablesCreated } = await import('./migrate')
    return tablesCreated(d.migrations).map((t) => t.toLowerCase().trim())
  }
  return d.diff.addedTables.map((t) => t.tableName.toLowerCase().trim())
}

/** A branch too old to merge on a protected production: it would create tables with rules no card can list. */
export function legacyRefused(d: Pick<BranchDiff, 'branch' | 'diff'>) {
  const tables = d.diff.addedTables.map((t) => t.tableName)
  return {
    ok: false as const,
    code: 'BRANCH_TOO_OLD' as const,
    error:
      `Preview branch "${d.branch}" was cut before Backenly recorded what a branch changes, so its merge would create ` +
      `${tables.join(', ')} with Backenly's create_table, which installs the row security Backenly infers from each ` +
      `table's columns: rules the merge's card cannot list, since production does not have the table yet. This ` +
      `project's production is protected, so such a merge is not run. Nothing was applied. Create a new branch with ` +
      `branch { "action": "create" }, and create the tables there with apply_migration, so that their merge lists ` +
      `every statement and rule.`,
  }
}

/** The columns the merge of a branch from before Backenly recorded its changes creates a new table with. */
export function legacyTableColumns(t: { columns?: unknown[] }): Array<{ name: string; type: string }> {
  return (t.columns ?? [])
    .filter((c: any) => !['id', 'createdAt', 'updatedAt'].includes(c.columnName))
    .map((c: any) => {
      const mapped = mapPgType({
        name: c.columnName,
        dataType: c.dataType,
        udtName: c.udtName,
        isNullable: c.isNullable,
        isPrimaryKey: false,
        referencedTable: null,
        referencedColumn: null,
        hasDefault: false,
      })
      return { name: c.columnName, type: mapped.type }
    })
}

/**
 * Merge a branch by replaying its migrations onto main, then the row security
 * and functions staged on it.
 *
 * Production receives exactly the statements that were built and tested on the
 * branch, through the same governed path a direct apply_migration takes, then
 * each staged step through the path an approved set_rls or deploy_code takes:
 * row security first, then functions, so code is deployed only once the
 * schema and rules it runs against are in place. It is refused while main has
 * changed a table those statements touch or that staged row security sets,
 * because the replay would land on a schema nobody tested it against.
 */
async function replayMerge(
  projectId: string,
  userId: string,
  branchId: string,
  d: BranchDiff,
  /** Each new table's approved endpoints (lib/services/domain-endpoints.ts endpointPinsByTable), when the merge is pinned. */
  endpointPins?: Record<string, string[]>,
) {
  if (d.conflicts.length > 0) {
    return {
      ok: false as const,
      code: 'MERGE_CONFLICT',
      error:
        `Main has changed ${d.conflicts.join(', ')} since branch "${d.branch}" was cut, and the branch's ` +
        `${d.staged.length ? 'changes' : 'migrations'} touch ${d.conflicts.length === 1 ? 'it' : 'them'}. Nothing was applied. Create a new branch ` +
        `from main as it is now and apply the change there.`,
    }
  }

  const branch = await prisma.workspaceBranch.findFirst({ where: { id: branchId, projectId }, select: { schemaName: true } })
  const { replayOntoMain } = await import('./migrate')
  const { replayStepsOntoMain, stepLabel } = await import('./staged-steps')
  // One merge is one governed change with one checkpoint. A merge that fails
  // part-way, or applies and then fails protected verification, is restored to
  // the checkpoint when that is provably lossless: production gets all of the
  // branch, verified, or none of it. The checkpoint covers the staged steps as
  // well: policies are in the catalog it reads, and function code is one of
  // the resources it records (lib/changes/resources/functions.ts).
  // lib/changes/ledger.ts.
  const { withChangeAttribution, withGovernedChange } = await import('@/lib/changes/ledger')
  const count = d.migrations.length
  const staged = d.staged.length
  const rlsSteps = d.staged.filter((s) => s.kind === 'rls').length
  const functionSteps = staged - rlsSteps
  const counted = [
    `${count} statement${count === 1 ? '' : 's'}`,
    ...(rlsSteps ? [`${rlsSteps} row-security step${rlsSteps === 1 ? '' : 's'}`] : []),
    ...(functionSteps ? [`${functionSteps} function${functionSteps === 1 ? '' : 's'}`] : []),
  ]
  // Who wrote what it replays, recorded on its change apart from the person
  // merging it, who stays the change's actor (lib/changes/authorship.ts).
  const merge = await authorshipOf(branchId, d)
  const replayBranch = async (): Promise<
    { ok: true; applied: string[] } | { ok: false; applied: string[]; failedAt: string; detail: string; remaining: string[] }
  > => {
    const schema = await replayOntoMain(projectId, userId, d.migrations, endpointPins ? { approvedEndpoints: endpointPins } : {})
    if (!schema.ok) {
      const fail = schema as Extract<typeof schema, { ok: false }>
      return { ...fail, remaining: [...fail.remaining, ...d.staged.map(stepLabel)] }
    }
    const steps = await replayStepsOntoMain(projectId, userId, d.staged)
    if (!steps.ok) {
      const fail = steps as Extract<typeof steps, { ok: false }>
      return { ...fail, applied: [...schema.applied, ...fail.applied] }
    }
    return { ok: true, applied: [...schema.applied, ...steps.applied] }
  }
  const { result: replay, change } = await withChangeAttribution({ source: 'branch_merge', actorUserId: userId, merge }, () =>
    withGovernedChange(
      { projectId, title: `Merge branch "${d.branch}" (${counted.join(', ')})` },
      replayBranch,
      (r) => {
        const fail = r as Extract<typeof r, { ok: false }>
        return {
          ok: r.ok,
          ...(r.ok ? {} : { error: `${fail.failedAt}: ${fail.detail}` }),
          steps: [
            ...r.applied.map((stmt) => ({ statement: stmt, ok: true })),
            ...(r.ok ? [] : [{ statement: fail.failedAt, summary: fail.detail, ok: false }]),
          ],
        }
      },
    ),
  )
  const recorded = change ? { change: { id: change.id, seq: change.seq, status: change.status } } : {}
  const recovered = change?.status === 'recovered'
  // A branch with staged steps applies steps, not only statements.
  const done = staged ? 'step(s)' : 'statement(s)'

  if (replay.ok && change?.recovery) {
    const failing = change.verification?.checks.find((c) => c.outcome === 'contradicted')
    await audit(projectId, userId, 'BRANCH_MERGE_FAILED', {
      branch: d.branch, applied: replay.applied.length, staged, verificationFailed: true, recovered,
    })
    return {
      ok: false as const,
      code: 'MERGE_FAILED',
      error:
        `Merge of "${d.branch}" applied, then failed production verification` +
        `${failing ? ` (${failing.label.toLowerCase()}: ${failing.detail})` : ''}. ` +
        (recovered
          ? `Nothing reached production: Backenly restored the state before it${staged ? ', its row security and functions included,' : ''} and verified it (change #${change.seq}). `
          : `It is still in effect: ${change.recovery.explanation} `) +
        'The branch stays open.',
      applied: recovered ? [] : replay.applied,
      remaining: [],
      ...recorded,
    }
  }

  if (!replay.ok) {
    const fail = replay as Extract<typeof replay, { ok: false }>
    await audit(projectId, userId, 'BRANCH_MERGE_FAILED', {
      branch: d.branch, applied: fail.applied.length, staged, failedAt: fail.failedAt, recovered,
    })
    return {
      ok: false as const,
      code: 'MERGE_FAILED',
      error:
        `Merge of "${d.branch}" stopped at: ${fail.failedAt} (${fail.detail}). ` +
        (fail.applied.length === 0
          ? 'Nothing reached production. '
          : recovered
            ? `Nothing reached production: the ${fail.applied.length} ${done} applied before it were restored ` +
              `to the checkpoint automatically (change #${change!.seq}). `
            : `${fail.applied.length} ${done} before it DID reach production: ${fail.applied.join('; ')}. ` +
              (change?.recovery ? `${change.recovery.explanation} ` : '')) +
        // What never ran, functions included: nothing after a failure is deployed.
        (staged && fail.remaining.length ? `Not run: ${fail.remaining.join('; ')}. ` : '') +
        'The branch stays open.',
      applied: recovered ? [] : fail.applied,
      remaining: fail.remaining,
      ...recorded,
    }
  }

  await prisma.workspaceBranch.update({
    where: { id: branchId },
    data: { status: 'merged', mergedAt: new Date() },
  })
  // A step staged while this merge ran (a dashboard merge, which no request
  // pins; a waiting request refuses new steps) was not replayed. Said, never
  // dropped silently: the branch is closed, so it is staged again on a new one.
  const replayed = new Set(d.staged.map((s) => s.id))
  const late = (await stagedOn(branchId)).filter((s) => !replayed.has(s.id))
  await endBranchKeys(branchId)
  // The branch's work now lives on main; its schema is dropped and its keys,
  // already refused as inactive, can never fall back to anything.
  if (branch) await dropBranchSchema(projectId, branch.schemaName).catch((e: any) =>
    console.warn(`[Branch] could not drop merged branch schema ${branch.schemaName}:`, e?.message))
  await audit(projectId, userId, 'BRANCH_MERGED', {
    branch: d.branch, applied: replay.applied.length, staged, replayed: true, ...(late.length ? { notReplayed: late.length } : {}),
  })
  const { tablesCreated } = await import('./migrate')
  const realtime = await newTablesRealtime(projectId, tablesCreated(d.migrations))
  return {
    ok: true as const,
    branch: d.branch,
    applied: replay.applied.map((s) => `Applied to production: ${s}`),
    review: late.map((s) => `Not merged: ${s.label}, staged while the merge ran. Stage it again on a new branch.`),
    fullyMerged: true,
    ...(realtime ? { realtime } : {}),
    ...recorded,
  }
}

/**
 * What a merge's change records about where its work came from: the branch,
 * and who wrote what it replays, each agent's key with its name and display
 * prefix as they are now, so History still names a key revoked after the
 * merge, and tells it from another of the same name. A key already revoked is
 * recorded by its id alone, and said as revoked.
 */
async function authorshipOf(branchId: string, d: BranchDiff): Promise<MergeAuthorship> {
  const keyIds = [...new Set(d.authors.map((a) => a.apiKeyId).filter((id): id is string => !!id))]
  const keys: Array<{ id: string; name: string; mcpClientLabel: string | null; keyPrefix: string | null; keyType: string | null }> = keyIds.length
    ? await prisma.apiKey
        .findMany({ where: { id: { in: keyIds } }, select: { id: true, name: true, mcpClientLabel: true, keyPrefix: true, keyType: true } })
        .catch(() => [])
    : []
  const byId = new Map(keys.map((k): [string, (typeof keys)[number]] => [k.id, k]))
  return {
    branch: { id: branchId, name: d.branch },
    authors: d.authors.map((a) => {
      const k = a.apiKeyId ? byId.get(a.apiKeyId) : undefined
      if (!k) return a
      const prefix = displayPrefix(k)
      // As Connect lists a key, and History names an agent (lib/changes/history.ts).
      return { ...a, keyLabel: k.mcpClientLabel || k.name, ...(prefix ? { keyPrefix: prefix } : {}) }
    }),
  }
}

/** The steps staged on a branch now, by id and the label a merge reports them by. */
async function stagedOn(branchId: string): Promise<Array<{ id: string; label: string }>> {
  const { branchSteps, stepLabel } = await import('./staged-steps')
  const steps: StagedStep[] = await branchSteps(branchId).catch(() => [] as StagedStep[])
  return steps.map((s) => ({ id: s.id, label: stepLabel(s) }))
}

/**
 * What a merge's new tables mean for realtime: none streams until realtime is
 * turned on for it by name, and the merge says so when other tables stream
 * (lib/services/realtimeTriggers.ts, realtimeForNewTables).
 */
async function newTablesRealtime(projectId: string, created: string[]) {
  if (created.length === 0) return null
  const { realtimeForNewTables } = await import('@/lib/services/realtimeTriggers')
  return realtimeForNewTables(projectId, created).catch(() => null)
}

/**
 * The merge for a branch created before its migrations were recorded: new
 * tables come over through the governed kernel, everything else is a review item.
 */
async function legacyAdditiveMerge(
  projectId: string,
  userId: string,
  branchId: string,
  d: BranchDiff,
  /** Each new table's approved endpoints (lib/services/domain-endpoints.ts endpointPinsByTable), when the merge is pinned. */
  endpointPins?: Record<string, string[]>,
) {
  const applied: string[] = []
  const review: string[] = []
  const created: string[] = []

  // Each table it brings is a change of its own, and says it came from this
  // branch. Who wrote the tables on it was never recorded: the branch
  // predates the log, and the log is not what this merge brings, so no author
  // is named (lib/changes/authorship.ts).
  const merge: MergeAuthorship = { branch: { id: branchId, name: d.branch }, authors: [], unrecorded: true }

  // Additive: new tables go to main through the governed kernel.
  for (const t of d.diff.addedTables) {
    const columns = legacyTableColumns(t)
    // Registering the endpoints Backenly generates for the table only if they
    // are the ones the merge's card listed: otherwise CREATE_TABLE fails, and
    // the table's governed change is restored.
    const pinned = endpointPins ? { approvedEndpoints: endpointPins[t.tableName.toLowerCase().trim()] ?? [] } : {}
    // The executor dispatches on `action`. This passed `type`, so the executor
    // saw no action at all: it created nothing and, allowed to replan, handed
    // the failure to a model to choose another action. Every new table became
    // a review item, and the branch never closed. Now the table is created as
    // the branch has it, through the governed kernel, and never replanned: a
    // model's substitute is not what the person approved. Recorded as the
    // merge it is, under the person who merged it, as a replayed merge is,
    // with its branch, each table's change taking the authorship once.
    const { withChangeAttribution } = await import('@/lib/changes/ledger')
    const result: any = await withChangeAttribution({ source: 'branch_merge', actorUserId: userId, merge }, () =>
      executeAction(
        { action: 'CREATE_TABLE', params: { tableName: t.tableName, columns, ...pinned } },
        projectId,
        undefined,
        0,
        undefined,
        false,
      ))
    if (result?.success === false) {
      review.push(`Table "${t.tableName}" could not be created: ${result.error ?? 'unknown'} — bring it over via chat`)
    } else {
      applied.push(`Created table "${t.tableName}" (${columns.length} columns) with generated APIs`)
      created.push(t.tableName)
    }
  }

  // Everything non-additive is a review item — the governed paths own those.
  for (const a of d.diff.altered) {
    for (const c of a.addedColumns) review.push(`Add column ${a.table}.${c.name} (${c.dataType}) — ask the agent: "add ${c.name} to ${a.table}"`)
    for (const c of a.droppedColumns) review.push(`Column ${a.table}.${c} was dropped on the branch — destructive, needs the approval path`)
    for (const tc of a.typeChanged) review.push(`${a.table}.${tc.column} changed type ${tc.from} → ${tc.to} — a data migration, not a merge`)
  }
  for (const t of d.diff.droppedTables) {
    review.push(`Table "${t}" was dropped on the branch — destructive, needs the approval path`)
  }

  if (applied.length > 0 || d.diff.identical) {
    await prisma.workspaceBranch.update({
      where: { id: branchId },
      data: review.length === 0 ? { status: 'merged', mergedAt: new Date() } : {},
    })
    if (review.length === 0) await endBranchKeys(branchId)
  }
  await audit(projectId, userId, 'BRANCH_MERGED', {
    branch: d.branch, applied: applied.length, review: review.length,
  })
  const realtime = await newTablesRealtime(projectId, created)
  return { ok: true as const, branch: d.branch, applied, review, fullyMerged: review.length === 0, ...(realtime ? { realtime } : {}) }
}

export async function discardBranch(projectId: string, userId: string, branchId: string) {
  assertCloudEdition('Preview branches')
  const branch = await prisma.workspaceBranch.findFirst({
    where: { id: branchId, projectId, status: { in: ['active', 'merged'] } },
  })
  if (!branch) return { ok: false as const, error: 'Branch not found' }
  // Registry-guarded: only schemas this table owns can be dropped.
  if (!branch.schemaName.startsWith(`workspace_${projectId}_br_`)) {
    return { ok: false as const, error: 'Refusing to drop a non-branch schema' }
  }
  await dropBranchSchema(projectId, branch.schemaName)
  await prisma.workspaceBranch.update({
    where: { id: branch.id },
    data: { status: 'discarded', discardedAt: new Date() },
  })
  await endBranchKeys(branch.id)
  await audit(projectId, userId, 'BRANCH_DISCARDED', { branch: branch.name })
  return { ok: true as const }
}

/**
 * A closed branch's keys end with it. The runtime already refused them
 * (BRANCH_INACTIVE), but each kept the 90-day expiry it was minted with, so a
 * key that will never answer again was listed as live until next year.
 */
async function endBranchKeys(branchId: string): Promise<void> {
  const now = new Date()
  // history: a preview branch's key ends with its branch (lib/changes/resources/keys.ts)
  await prisma.apiKey.updateMany({
    where: { branchId, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    data: { expiresAt: now },
  })
}

export async function listBranches(projectId: string) {
  // Not a refusal: "which branches exist here" has a correct answer on a
  // self-hosted deployment, and it is none. Throwing would make every caller
  // that merely lists handle an exception for an empty result.
  if (!isCloudEdition()) return []
  return prisma.workspaceBranch.findMany({
    where: { projectId, status: { not: 'discarded' } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, name: true, status: true, schemaName: true, createdAt: true, mergedAt: true },
  })
}

async function audit(projectId: string, userId: string, action: string, details: Record<string, unknown>) {
  await prisma.auditLog
    .create({
      data: {
        projectId, userId, action, type: 'branch',
        details: JSON.stringify({ ...details, at: new Date().toISOString() }),
        timestamp: new Date(),
      },
    })
    .catch(() => {})
}

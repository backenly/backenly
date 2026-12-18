/**
 * PROJECT DATABASE SNAPSHOT SERVICE
 * =================================
 * pg_dump of one project's workspace_{projectId} schema: its tables, rows,
 * indexes, constraints, RLS policies, and the triggers and functions inside it.
 * The schemas a project made itself in its own database
 * (lib/services/own-roles.ts) are dumped with it, as a snapshot of their own
 * (snapshotOwnSchemas).
 *
 * WHAT A SNAPSHOT IS NOT
 * ----------------------
 * Not storage files. Not platform accounts. Not API keys. Not project
 * configuration or env. Not function source. Not deployment configuration.
 *
 * It is for schema and data rollback and for moving a project. It is NOT
 * disaster recovery, and it must never be presented as though it were - that
 * is what lib/recovery/ is for, and the two are deliberately named apart so
 * an operator cannot mistake one for the other. A generic "Backup" button that
 * could mean either is the thing this naming exists to prevent.
 *
 * A snapshot lives on disk at BACKUP_DIR/<projectId>/<timestamp>.sql.gz, or,
 * when BACKUP_S3_BUCKET is set, in that bucket (lib/services/snapshot-store.ts);
 * each row records which. Paths are created, read and pruned at runtime, and
 * absent when Next builds. The filesystem calls therefore carry turbopackIgnore;
 * without it the tracer cannot resolve them and falls back to tracing the whole
 * repository into .next/standalone.
 *
 * Features:
 *  - Daily scheduled backups (triggered by cron-runner.ts)
 *  - On-demand backup via AI chat BACKUP_DATABASE action
 *  - Restore by a project admin from Database → Snapshots (never from an AI action)
 *  - 7-day retention (older backups auto-pruned)
 *  - Backups stored in BACKUP_DIR (default: ./backups/) as compressed SQL
 *
 * Each backup file:
 *   backups/{projectId}/{YYYY-MM-DD-HH-mm-ss}-{random}.sql.gz
 */

import { execFile } from 'child_process'
import { randomBytes } from 'crypto'
import { promisify } from 'util'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import type { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { prisma } from '@/lib/db/prisma'
import { isCloudEdition } from '@/lib/edition/cloud-only'
import {
  deleteSnapshot,
  fetchSnapshotToFile,
  isS3Location,
  openS3Snapshot,
  parseS3Location,
  putSnapshot,
  s3LocationBelongsTo,
  snapshotBucket,
  snapshotBytesToNumber,
  snapshotKey,
  s3Location,
} from '@/lib/services/snapshot-store'
import { portablePolicies } from '@/lib/services/export-policies'
import { dumpPattern, guestMakers, ownReadersInTheWay, ownSchemaNames, ownSchemasToDump, type GuestMaker } from '@/lib/services/own-roles'
import { skipUnreachable } from '@/lib/autonomy/region-skip'
import { libpqChildEnv } from '@/lib/services/libpq-env'
import { CLOUD_REGIONS, HOME_REGION, type CloudRegionId } from '@/lib/regions'
import {
  RegionNotConfiguredError,
  dataInstanceEnvName,
  isRegionError,
  projectDatabase,
  projectRegion,
  regionDataInstanceUrl,
  regionDatabaseUrl,
  regionEnvName,
  regionSetting,
  requireRegionDataInstanceUrl,
  workspaceRawClient,
  type ProjectDatabase,
} from '@/lib/data-plane/regional'
import { serviceRegion } from '@/lib/data-plane/serving'
import { enqueueRegionalJob } from '@/lib/queue'
import { nameSchemasForSnapshot } from '@/lib/postgrest/auth-schema'

const execFileAsync = promisify(execFile)

const BACKUP_DIR = process.env.BACKUP_DIR || path.join(process.cwd(), 'backups')
const RETENTION_DAYS = 7

/**
 * Never leave a project with fewer than this many completed backups, however
 * old they are. Age-based retention is only safe when a newer backup exists to
 * replace what it deletes; see pruneOldBackups for the incident.
 */
const MIN_RETAINED_PER_PROJECT = 2

/**
 * How a row's schemaName begins when it is a snapshot of the schemas a project
 * made itself, their names following as JSON; any other row's is the project's
 * schema, workspace_<id>.
 */
const OWN_SCHEMAS = 'own: '

/** The snapshots a restore replays, and what "the latest snapshot" means: the project's schema, never those. */
const OF_PROJECT_SCHEMA = { NOT: { schemaName: { startsWith: OWN_SCHEMAS } } }

/** The schemas a snapshot of a project's own holds; null for a snapshot of the project's schema. */
function ownSchemasOf(schemaName: string): string[] | null {
  if (!schemaName.startsWith(OWN_SCHEMAS)) return null
  try {
    return (JSON.parse(schemaName.slice(OWN_SCHEMAS.length)) as unknown[]).map(String)
  } catch {
    return []
  }
}

const OWN_SNAPSHOT_NOT_RESTORED =
  'That snapshot holds the schemas you made yourself. Download it and run it with psql over your read-write login.'

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getBackupDir(projectId: string): string {
  return path.join(/*turbopackIgnore: true*/ BACKUP_DIR, projectId)
}

/**
 * Where a dump is written while it is being taken. On disk-backed installs that
 * is its final home; with BACKUP_S3_BUCKET it is scratch space on the task's own
 * disk, emptied as soon as the upload is verified (lib/services/snapshot-store.ts).
 */
function getWorkDir(projectId: string): string {
  return snapshotBucket()
    ? path.join(/*turbopackIgnore: true*/ os.tmpdir(), 'backenly-snapshots', projectId)
    : getBackupDir(projectId)
}

/**
 * A filename that is unique per backup, not per minute.
 *
 * This used to be minute-precision, so two backups of the same project inside
 * one minute resolved to the SAME path: the second dump overwrote the first
 * file, and the first `workspace_backups` row was left describing content that
 * no longer existed. Observed on production 2026-09-07, when an on-demand
 * verification backup landed in the same minute as the scheduled one — two rows
 * (5419 and 5423 bytes) pointing at a single 5423-byte file.
 *
 * Seconds alone only narrows the window: a retry, or two projects' jobs
 * finishing together, still collide inside one second. The random suffix is
 * what makes the name independent of how often backups run, so no future
 * cadence change can reintroduce the overwrite.
 *
 * Nothing parses this name — restore resolves `filePath` from the row, and
 * pruning works from rows — so the format is free to change. Historical files
 * keep their old names and remain valid.
 */
export function getBackupFilename(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp =
    `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}-${pad(now.getUTCMinutes())}-${pad(now.getUTCSeconds())}`
  return `${stamp}-${randomBytes(4).toString('hex')}.sql.gz`
}

/**
 * Connection for pg_dump. Prefers BACKUP_DATABASE_URL.
 *
 * WHY A SEPARATE CREDENTIAL
 * -------------------------
 * Workspace tables are created with FORCE ROW LEVEL SECURITY, and under FORCE
 * RLS even the table OWNER is subject to its policies. `backenly_user` owns
 * those tables and has rolbypassrls = false, so pg_dump running as that role
 * aborts on the first protected table:
 *
 *   pg_dump: error: query failed: ERROR: query would be affected by
 *            row-level security policy for table "users"
 *
 * On production that meant every nightly backup failed for at least four days
 * ("Ran 6 backups — 0 succeeded, 6 failed") while the pruner deleted the last
 * good ones, ending at zero backups on disk.
 *
 * The fix is NOT to grant BYPASSRLS to `backenly_user`. That role serves
 * application requests, and giving it BYPASSRLS would silently disable every
 * RLS policy on every tenant at once — the same shape as the cutover-script
 * vulnerability that exposed password hashes. It needs a role that is read-only
 * AND bypasses RLS, used by nothing but this dump.
 *
 * The DDL, and the reasoning, are in README.md under "Backups". The privilege
 * set is deliberately minimal and is proven rather than asserted:
 * __tests__/services/backup-restore-privileges.test.ts builds a NOSUPERUSER
 * NOBYPASSRLS application role and a NOSUPERUSER BYPASSRLS backup role with
 * CONNECT, USAGE and SELECT and nothing else, and runs the whole round trip
 * against them.
 */
/**
 * Connection arguments for pg_dump/psql, with the password kept OUT of argv.
 *
 * This used to return `"<full postgresql:// URL>"` for interpolation into a
 * shell string. That put the production password on the command line, and
 * Node's exec error includes the whole command it ran — so every pg_dump
 * failure wrote the live credential into the Web error log, and into the
 * `workspace_backups.error` column. Measured on production 2026-09-06: 450 log
 * lines carrying the DB URI with credentials.
 *
 * Discrete flags plus PGPASSWORD in the CHILD environment fixes the class of
 * bug, not just the symptom: there is no longer any string containing the
 * password for an error message to capture.
 *
 * `target` is a region, for a project in its region's own database, or a
 * project's own database there (`{ region, database }`): then the region's
 * data instance connections (DATA_BACKUP_DATABASE_URL, DATA_DATABASE_URL,
 * DATA_DIRECT_URL, with the region appended outside the home region) are used,
 * with the project's database as --dbname.
 */
export type BackupTarget = CloudRegionId | { region: CloudRegionId; database: string | null }

/**
 * The target of a project's dumps: its own database, or its region's. Every
 * dump of a project is taken from here, the nightly snapshot and the export an
 * admin downloads alike (app/api/projects/[id]/export/database/route.ts). The
 * export once resolved its own target, the region's database, and when every
 * project was given a database of its own it found no schema to dump and failed
 * for all of them (production QA, 2026-11-27).
 */
export function backupTargetOf(placement: ProjectDatabase): BackupTarget {
  return placement.tenancy === 'dedicated' && placement.database
    ? { region: placement.region, database: placement.database }
    : placement.region
}

export function buildConnection(
  purpose: 'read' | 'write' = 'read',
  target: BackupTarget = HOME_REGION,
): { args: string[]; env: NodeJS.ProcessEnv } {
  if (typeof target !== 'string' && target.database !== null) {
    return buildProjectDatabaseConnection(purpose, target.region, target.database)
  }
  const region = typeof target === 'string' ? target : target.region
  // Only the DUMP wants BACKUP_DATABASE_URL. Restoring over that connection
  // makes the backup role the OWNER of the restored schema and every table in
  // it, because pg_dump runs with --no-owner and psql creates whatever it
  // replays as the role it connected with.
  //
  // That is not cosmetic. The application role loses ownership of its own
  // workspace, explicit grants are gone (--no-privileges never carried them),
  // and FORCE ROW LEVEL SECURITY keys on the owner — so a "successful" restore
  // silently rewrites who the policies bind. It is invisible on the Compose
  // stack, where one superuser is both roles, and breaks the project anywhere
  // the two are separate.
  //
  // So the backup role stays what its own docstring above describes: read-only
  // with BYPASSRLS. Writing back is the application's own connection.
  //
  // Every URL is the region's own (BACKUP_DATABASE_URL_US_EAST_1 and so on): a
  // project's schema is only in its region's database, and a restore replayed
  // over another region's connection would create it there instead.
  const url =
    (purpose === 'read' ? regionDatabaseUrl(region, 'backup') : undefined) ||
    regionDatabaseUrl(region, 'app') ||
    regionDatabaseUrl(region, 'direct') ||
    ''
  if (!url) {
    if (region !== HOME_REGION) throw new RegionNotConfiguredError(region, regionEnvName(region, 'app'))
    throw new Error('DATABASE_URL not set — cannot run pg_dump')
  }

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('DATABASE_URL is not a valid connection URL')
  }

  const args = [
    '--host', parsed.hostname,
    '--port', parsed.port || '5432',
    '--username', decodeURIComponent(parsed.username),
    '--dbname', parsed.pathname.replace(/^\//, ''),
    '--no-password',
  ]

  // With a HOME libpq can look in: one it cannot enter fails every TLS
  // connection before a query is sent (lib/services/libpq-env.ts).
  const env: NodeJS.ProcessEnv = libpqChildEnv(process.env)
  if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password)
  const sslmode = parsed.searchParams.get('sslmode')
  if (sslmode) env.PGSSLMODE = sslmode

  return { args, env }
}

/**
 * buildConnection for a project's own database: the region's data instance,
 * read as its backup role and written as its application role, as for a
 * region's own database, with that database as --dbname. A database name that
 * is not a project database's is refused before anything is built.
 */
function buildProjectDatabaseConnection(
  purpose: 'read' | 'write',
  region: CloudRegionId,
  database: string,
): { args: string[]; env: NodeJS.ProcessEnv } {
  if (!/^p_[0-9a-f]{32}$/.test(database)) {
    throw new Error('The project database name is not one Backenly gives, so no dump or restore was run.')
  }
  const url =
    (purpose === 'read' ? regionDataInstanceUrl(region, 'backup') : undefined) ||
    regionDataInstanceUrl(region, 'app') ||
    regionDataInstanceUrl(region, 'direct') ||
    requireRegionDataInstanceUrl(region, 'app')

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('The data instance connection string is not a valid connection URL')
  }
  const args = [
    '--host', parsed.hostname,
    '--port', parsed.port || '5432',
    '--username', decodeURIComponent(parsed.username),
    '--dbname', database,
    '--no-password',
  ]
  const env: NodeJS.ProcessEnv = libpqChildEnv(process.env)
  if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password)
  const sslmode = parsed.searchParams.get('sslmode')
  if (sslmode) env.PGSSLMODE = sslmode
  return { args, env }
}

/**
 * Strip anything credential-shaped from a message before it is logged or stored.
 *
 * Defence in depth. With the password out of argv nothing should reach here,
 * but a message is written to logs AND persisted to the database, so it is the
 * wrong place to rely on an upstream guarantee.
 */
export function sanitizeError(message: string): string {
  let out = String(message ?? '')
  // postgres://user:secret@host -> postgres://user:***@host
  out = out.replace(/(\b[a-z]+:\/\/[^:\s/]+:)[^@\s]*(@)/gi, '$1***$2')
  // Any literal occurrence of a live password, however it got there: every
  // region's, since a dump or restore may run on any of them, its data
  // instance's, and its database creator's.
  const regional = CLOUD_REGIONS.flatMap((r) => [
    ...(['backup', 'app', 'direct'] as const).map((role) => regionEnvName(r.id, role)),
    ...(['backup', 'app', 'direct', 'admin'] as const).map((role) => dataInstanceEnvName(r.id, role)),
    regionSetting('DBCREATOR_DATABASE_URL', r.id).variable,
  ])
  for (const key of ['PGPASSWORD', ...regional]) {
    const raw = process.env[key]
    if (!raw) continue
    const secret = key === 'PGPASSWORD' ? raw : (() => {
      try { return decodeURIComponent(new URL(raw).password) } catch { return '' }
    })()
    if (secret && secret.length >= 8) out = out.split(secret).join('***')
  }
  return out
}

/**
 * True when the dump is running on the shared application credential rather than
 * a dedicated backup role. Used to turn the RLS failure into an explanation
 * instead of a bare pg_dump error, because the bare error gave no hint that the
 * cause was a missing role rather than a broken database.
 */
function usingAppCredentialForBackup(target: BackupTarget): boolean {
  if (typeof target !== 'string' && target.database !== null) return !regionDataInstanceUrl(target.region, 'backup')
  return !regionDatabaseUrl(typeof target === 'string' ? target : target.region, 'backup')
}

// ─── Core Backup ─────────────────────────────────────────────────────────────

export interface BackupResult {
  success: boolean
  filePath?: string
  filename?: string
  /** Compressed bytes. A bigint: a snapshot passes 2 GiB at about 8 GB of data. */
  sizeBytes?: bigint
  error?: string
  projectId: string
  createdAt: string
}

/**
 * A snapshot of a project kept in another region, asked of a process that is
 * not in it. Its data is dumped, stored and restored only in its own region:
 * dumped here, a full copy of it would sit in this region. Callers that are
 * not in the project's region ask that region instead (requestBackup,
 * requestRestore).
 */
export class SnapshotElsewhereError extends Error {
  readonly code = 'SNAPSHOT_IN_ANOTHER_REGION'

  constructor(readonly projectId: string, readonly region: CloudRegionId) {
    super(`This project's data is kept in ${region}, so its snapshots are taken, stored and restored there, not here.`)
    this.name = 'SnapshotElsewhereError'
  }
}

/** The snapshot is only ever handled where the project's data is (SnapshotElsewhereError). */
function assertSnapshotsHere(projectId: string, region: CloudRegionId): void {
  if (region !== serviceRegion()) throw new SnapshotElsewhereError(projectId, region)
}

/** A snapshot asked for: taken now, in this process, or queued in the project's own region. */
export type SnapshotRequest<T> =
  | { kind: 'done'; result: T }
  | { kind: 'queued'; jobId: string; region: CloudRegionId }

/**
 * Take a snapshot of a project: here, when this process is in the project's
 * region, as it always has been; otherwise as a job its own region's scheduler
 * runs (lib/queue/worker.ts processRegionalJobs). The console, MCP and the
 * agent run in the home region, and a regional project's dump never leaves
 * its region.
 */
export async function requestBackup(projectId: string, requestedBy?: string | null): Promise<SnapshotRequest<BackupResult>> {
  const region = await projectRegion(projectId)
  if (region === serviceRegion()) return { kind: 'done', result: await backupWorkspace(projectId) }
  const job = await enqueueRegionalJob('workspace_backup', projectId, region, { requestedBy: requestedBy ?? null })
  return { kind: 'queued', jobId: job.id, region }
}

/**
 * Restore a project from one of its snapshots, the same way: here when this
 * process is in the project's region, otherwise in its region. The snapshot is
 * checked now, so a wrong id is refused at once rather than minutes later, and
 * a queued restore runs once: a restore that fails is the owner's to retry,
 * not the scheduler's.
 */
export async function requestRestore(
  projectId: string,
  backupId: string | undefined,
  requestedBy?: string | null,
): Promise<SnapshotRequest<RestoreResult>> {
  const region = await projectRegion(projectId)
  if (region === serviceRegion()) return { kind: 'done', result: await restoreWorkspace(projectId, backupId, requestedBy) }
  const backup = backupId
    ? await prisma.workspaceBackup.findFirst({ where: { id: backupId, projectId, status: 'completed' }, select: { id: true, schemaName: true } })
    : await prisma.workspaceBackup.findFirst({
        where: { projectId, status: 'completed', ...OF_PROJECT_SCHEMA },
        orderBy: { createdAt: 'desc' },
        select: { id: true, schemaName: true },
      })
  if (!backup) return { kind: 'done', result: { success: false, error: 'No completed backup found for this project' } }
  if (ownSchemasOf(backup.schemaName)) return { kind: 'done', result: { success: false, error: OWN_SNAPSHOT_NOT_RESTORED } }
  const job = await enqueueRegionalJob(
    'workspace_restore',
    projectId,
    region,
    { backupId: backup.id, requestedBy: requestedBy ?? null },
    { maxAttempts: 1 },
  )
  return { kind: 'queued', jobId: job.id, region }
}

/**
 * What goes before the dump in the file. The dump is of the project's schema
 * alone, and a policy in it may call auth.uid() or storage.foldername(), which
 * live in schemas beside it (lib/postgrest/auth-schema.ts): downloaded and
 * restored on another server, it stopped at the first one. Kept in the file rather than added to a
 * download, because another region's snapshot is downloaded straight from its
 * bucket (regionalSnapshotLink). A restore in place finds them there and
 * changes nothing. Never a reason for the snapshot to fail: without it, it
 * still restores in place.
 */
async function namesForRestore(projectId: string, schemaName: string): Promise<string> {
  try {
    const names = await nameSchemasForSnapshot(await workspaceRawClient(projectId), schemaName)
    return names && `-- Backenly: auth.uid(), storage.foldername() and the rest, which this project's\n-- policies and functions may call. Each schema is made only where there is none.\n${names}\n`
  } catch (err: any) {
    console.warn(`[Backup] ${projectId}: its snapshot does not carry the auth and storage schemas: ${sanitizeError(err?.message ?? '')}`)
    return ''
  }
}

/**
 * Create a compressed SQL dump of workspace_{projectId} schema.
 * Runs pg_dump with --schema=workspace_{projectId} so only that tenant's
 * data is captured. Returns the file path of the created backup. The schemas
 * the project made itself follow, as a snapshot of their own.
 */
export async function backupWorkspace(projectId: string): Promise<BackupResult> {
  const schemaName = `workspace_${projectId}`
  // The schema is only in the database of the project's region, and its dump
  // is taken and stored only there. A project with a database of its own is
  // dumped from that database, schema for schema as any other: the dump moves
  // between the two kinds of database unchanged.
  const placement = await projectDatabase(projectId)
  assertSnapshotsHere(projectId, placement.region)
  // Data + structure, no roles.
  const result = await takeSnapshot(projectId, placement, schemaName, ['--schema', schemaName, '--no-privileges', '--no-owner'], {
    before: () => namesForRestore(projectId, schemaName),
  })
  if (result.success) await snapshotOwnSchemas(projectId, placement)
  return result
}

/**
 * A snapshot of the schemas a project made itself (lib/services/own-roles.ts),
 * beside the one of its project schema: a row and a file of their own. So a
 * table in one of them that cannot be read costs the project nothing, and
 * because a restore replays the project's schema as Backenly's role, which
 * cannot hand a table back to a role of the project's. This dump keeps owners
 * and grants instead, and the project runs it with its read-write login, which
 * is a member of every such role. Never throws, and leaves none out in silence:
 * each it could not save has a failed row, which says why.
 */
async function snapshotOwnSchemas(projectId: string, placement: ProjectDatabase): Promise<void> {
  const notSaved = (names: string[], error: string) =>
    prisma.workspaceBackup
      .create({ data: { projectId, filename: getBackupFilename(), filePath: '', sizeBytes: BigInt(0), schemaName: `${OWN_SCHEMAS}${JSON.stringify(names)}`, status: 'failed', error } })
      .catch((err: any) => console.error(`[Backup] ${projectId}: not recorded that its own schemas were not saved:`, sanitizeError(err?.message ?? '')))
  try {
    const { args } = buildConnection('read', backupTargetOf(placement))
    const { schemas, held, unreadable } = await ownSchemasToDump(projectId, args[args.indexOf('--username') + 1])
    if (held.length > 0) {
      console.error(`[Backup] ${projectId}: ${held.length} of its own schema(s) held by a session, so not snapshotted`)
      await notSaved(held, `Not in today's snapshot, because a database session kept a table there locked: ${held.join(', ')}.`)
    }
    if (unreadable.length > 0) {
      console.error(`[Backup] ${projectId}: ${unreadable.length} of its own schema(s) cannot be read for a snapshot: no backup role is set up here`)
      await notSaved(unreadable, `Not in any snapshot, because this server has no backup role that can read them (scripts/setup-backup-role.ts makes one): ${unreadable.join(', ')}.`)
    }
    if (schemas.length === 0) return
    await takeSnapshot(
      projectId,
      placement,
      `${OWN_SCHEMAS}${JSON.stringify(schemas)}`,
      // A lock taken since they were asked for ends the dump, which then says so.
      [...schemas.flatMap((schema) => ['--schema', dumpPattern(schema)]), '--lock-wait-timeout=30000'],
      { guests: () => guestMakers(projectId, schemas) },
    )
  } catch (err: any) {
    console.error(`[Backup] ${projectId}: its own schemas were not snapshotted:`, sanitizeError(err?.message ?? ''))
    const names = await ownSchemasLastKnown(projectId)
    if (names.length > 0) await notSaved(names, `Not in today's snapshot, because the database could not be asked for them just then: ${names.join(', ')}.`)
  }
}

/** The project's own schemas, asked again, or as the last snapshot of them names them. */
async function ownSchemasLastKnown(projectId: string): Promise<string[]> {
  try {
    return await ownSchemaNames(await workspaceRawClient(projectId))
  } catch {
    const last = await prisma.workspaceBackup
      .findFirst({ where: { projectId, schemaName: { startsWith: OWN_SCHEMAS } }, orderBy: { createdAt: 'desc' }, select: { schemaName: true } })
      .catch(() => null)
    return (last && ownSchemasOf(last.schemaName)) ?? []
  }
}

/**
 * A dump with its guests let in, each right after the line that gives its schema
 * an owner. A dump begins with its schemas, so only its beginning is searched,
 * byte for byte: what follows is passed on as it is.
 */
async function* withGuests(dump: AsyncIterable<Buffer>, guests: GuestMaker[]): AsyncGenerator<Buffer> {
  const bytes = (text: string) => Buffer.from(text, 'utf8').toString('latin1')
  let head: string | null = ''
  const opened = (text: string) =>
    guests.reduce((sql, g) => sql.replace(`\n${bytes(g.after)}\n`, (line) => `${line}${bytes(g.grant)}\n`), text)
  for await (const chunk of dump) {
    if (head === null) {
      yield chunk
      continue
    }
    head += chunk.toString('latin1')
    if (head.length < 4 * 1024 * 1024 && !guests.every((g) => head!.includes(`\n${bytes(g.after)}\n`))) continue
    yield Buffer.from(opened(head), 'latin1')
    head = null
  }
  if (head) yield Buffer.from(opened(head), 'latin1')
  const revokes = guests.flatMap((g) => g.revoke ?? [])
  if (revokes.length > 0) yield Buffer.from(`\n${revokes.join('\n')}\n`, 'utf8')
}

/**
 * One pg_dump of a project's database, compressed, stored and recorded under
 * `schemaName`, with what its file needs besides: `before` it, and the
 * `guests` let in.
 */
async function takeSnapshot(
  projectId: string,
  placement: ProjectDatabase,
  schemaName: string,
  what: string[],
  besides: { before?: () => Promise<string>; guests?: () => Promise<GuestMaker[]> },
): Promise<BackupResult> {
  const backupDir = getWorkDir(projectId)
  const filename = getBackupFilename()
  const sqlPath = path.join(/*turbopackIgnore: true*/ backupDir, filename.replace('.gz', ''))
  const gzPath = path.join(backupDir, filename)
  const createdAt = new Date().toISOString()
  // Set once an upload is attempted, so a failure after it can remove the object.
  const bucket = snapshotBucket()
  let uploadedTo: string | null = null
  const target = backupTargetOf(placement)

  try {
    // Ensure backup directory exists
    await fs.promises.mkdir(/*turbopackIgnore: true*/ backupDir, { recursive: true })

    const conn = buildConnection('read', target)

    // Dump only the schemas asked for.
    // execFile, not exec: no shell, no command string, nothing for an error to
    // quote back containing the credential.
    await execFileAsync(
      'pg_dump',
      [...conn.args, ...what, '--file', sqlPath],
      { timeout: 120_000, env: conn.env },
    )

    // Compress the dump, with what it needs first on another server
    const before = await besides.before?.()
    const guests = (await besides.guests?.()) ?? []
    await pipeline(
      async function* () {
        if (before) yield Buffer.from(before, 'utf8')
        const dump = fs.createReadStream(/*turbopackIgnore: true*/ sqlPath)
        yield* guests.length > 0 ? withGuests(dump, guests) : dump
      },
      zlib.createGzip({ level: 6 }),
      fs.createWriteStream(/*turbopackIgnore: true*/ gzPath)
    )

    // Remove uncompressed file
    await fs.promises.unlink(/*turbopackIgnore: true*/ sqlPath).catch(() => {})

    const stat = await fs.promises.stat(/*turbopackIgnore: true*/ gzPath, { bigint: true })

    // With a snapshot bucket, the dump's home is S3: upload it, prove it arrived
    // whole, and only then drop the local copy. putSnapshot throws on anything
    // short of a verified object, so the row below is never written as
    // completed for a snapshot that is not actually stored.
    let location = gzPath
    if (bucket) {
      uploadedTo = s3Location(bucket, snapshotKey(projectId, filename))
      location = (await putSnapshot(projectId, filename, gzPath)).location
      await fs.promises.unlink(/*turbopackIgnore: true*/ gzPath).catch(() => {})
    }

    // Record in DB
    await prisma.workspaceBackup.create({
      data: {
        projectId,
        filename,
        filePath: location,
        sizeBytes: stat.size,
        schemaName,
        status: 'completed',
      },
    })

    console.log(`[Backup] Created backup for ${projectId}: ${filename} (${stat.size} bytes${bucket ? ', S3' : ''})`)

    return {
      success: true,
      filePath: location,
      filename,
      sizeBytes: stat.size,
      projectId,
      createdAt,
    }
  } catch (err: any) {
    // A region this process cannot reach is not a failed backup of the project:
    // nothing was attempted. Thrown as itself, before anything is recorded, and
    // without a dump the region let through before it stopped answering.
    if (isRegionError(err)) {
      await fs.promises.unlink(/*turbopackIgnore: true*/ sqlPath).catch(() => {})
      await fs.promises.unlink(/*turbopackIgnore: true*/ gzPath).catch(() => {})
      throw err
    }

    // Name the actual cause. The raw pg_dump line ("query would be affected by
    // row-level security policy") reads like a database fault, so four days of
    // total backup failure looked like something transient. It is a missing
    // credential, and the message now says so.
    // Sanitize FIRST, then classify. Everything downstream of this line is
    // logged and persisted, so nothing credential-shaped may survive it.
    const raw = sanitizeError(err?.message ?? '')
    const isRlsBlock = /row-level security policy/i.test(raw)
    const message = isRlsBlock && usingAppCredentialForBackup(target)
      ? `${raw} — pg_dump is running as the application role, which does not ` +
        `bypass RLS, and these tables use FORCE ROW LEVEL SECURITY (the owner is ` +
        `subject to policies too). Set BACKUP_DATABASE_URL to a read-only role with ` +
        `BYPASSRLS. Do NOT grant BYPASSRLS to the application role.`
      : raw

    console.error(`[Backup] Failed for ${projectId}:`, message)

    // Record failure
    await prisma.workspaceBackup.create({
      data: {
        projectId,
        filename,
        filePath: '',
        sizeBytes: BigInt(0),
        schemaName,
        status: 'failed',
        error: message,
      },
    }).catch(() => {})

    // Clean up any partial files, and any object an interrupted upload left: a
    // failed snapshot must not leave bytes behind that nothing will ever prune.
    await fs.promises.unlink(/*turbopackIgnore: true*/ sqlPath).catch(() => {})
    await fs.promises.unlink(/*turbopackIgnore: true*/ gzPath).catch(() => {})
    if (uploadedTo) await deleteSnapshot(uploadedTo).catch(() => {})

    return { success: false, error: message, projectId, createdAt }
  }
}

// ─── Restore ──────────────────────────────────────────────────────────────────

export interface RestoreResult {
  success: boolean
  restoredFrom?: string
  error?: string
}

/**
 * Restore workspace_{projectId} from a backup file.
 * DROP + recreate the schema, then psql the dump into it.
 * A project admin's decision, from Database → Snapshots; the executor's
 * RESTORE_DATABASE refuses rather than run it (lib/ai/minimal-executor.ts).
 *
 * It is an entry in the project's history, the biggest change of all, by the
 * person who asked (`requestedBy`, carried by a queued restore). History does
 * not undo it (lib/changes/recovery.ts NOT_RESTORABLE): restoring an earlier
 * snapshot does.
 */
export async function restoreWorkspace(
  projectId: string,
  backupId?: string,
  requestedBy?: string | null,
): Promise<RestoreResult> {
  const schemaName = `workspace_${projectId}`
  // The schema, and every statement below that renames, replays or checks it,
  // is in the project's region. Resolved before anything is touched: replayed
  // over another region's connection, the dump would create the schema there
  // and the check would find it, reporting a restore of data that never moved.
  // Its snapshots are stored in its region, and restored only there. A project
  // with a database of its own is restored into that database.
  const placement = await projectDatabase(projectId)
  const region = placement.region
  const target = backupTargetOf(placement)
  assertSnapshotsHere(projectId, region)
  const db = await workspaceRawClient(projectId)

  // Find the backup to restore from
  const backup = backupId
    ? await prisma.workspaceBackup.findFirst({ where: { id: backupId, projectId, status: 'completed' } })
    : await prisma.workspaceBackup.findFirst({
        where: { projectId, status: 'completed', ...OF_PROJECT_SCHEMA },
        orderBy: { createdAt: 'desc' },
      })

  if (!backup) {
    return { success: false, error: 'No completed backup found for this project' }
  }
  if (ownSchemasOf(backup.schemaName)) return { success: false, error: OWN_SNAPSHOT_NOT_RESTORED }

  // An S3 snapshot is copied to scratch space first; a disk one is read in place.
  const fromS3 = isS3Location(backup.filePath)
  if (fromS3 && !s3LocationBelongsTo(backup.filePath, projectId)) {
    return { success: false, error: `Backup ${backup.filename} is not stored under this project` }
  }
  if (!fromS3 && !fs.existsSync(/*turbopackIgnore: true*/ backup.filePath)) {
    return { success: false, error: `Backup file not found on disk: ${backup.filename}` }
  }
  const workDir = path.join(/*turbopackIgnore: true*/ os.tmpdir(), 'backenly-restore', projectId)
  const gzPath = fromS3 ? path.join(workDir, backup.filename) : backup.filePath

  // The project's own schemas stay as they are, so what they have on the tables
  // about to be replaced is settled before anything is touched.
  const inTheWay = await ownReadersInTheWay(db, schemaName)
  if (inTheWay.length > 0) {
    const named = inTheWay.slice(0, 5).join('; ') + (inTheWay.length > 5 ? `; and ${inTheWay.length - 5} more` : '')
    return { success: false, error: `Schemas you made use this project's tables in ways a restore cannot carry over: ${named}. Drop these, restore, then make them again. Nothing was changed.` }
  }

  // Short enough to stay inside Postgres's 63-byte identifier limit:
  // workspace_<uuid> is already 46 characters.
  const asideName = `${schemaName}_pre${randomBytes(3).toString('hex')}`
  const sqlPath = fromS3
    ? path.join(workDir, backup.filename.replace('.gz', '.restore.sql'))
    : backup.filePath.replace('.gz', '.restore.sql')
  let renamed = false

  try {
    // 'write': restoring over BACKUP_DATABASE_URL would re-own the schema to
    // the backup role. See buildConnection.
    const conn = buildConnection('write', target)

    // Fetch (and checksum) the S3 copy BEFORE touching the live schema, for the
    // same reason as decompressing first: a snapshot that is missing, damaged
    // or not the dump that was taken must fail while the project's data is
    // still there.
    if (fromS3) {
      await fs.promises.mkdir(/*turbopackIgnore: true*/ workDir, { recursive: true })
      await fetchSnapshotToFile(backup.filePath, gzPath)
    }

    // Decompress BEFORE touching the live schema. A corrupt or truncated
    // archive must fail while the project's data is still there.
    //
    // Its policies are created for those of their roles the server still has,
    // as a portable export's are (lib/services/export-policies.ts). A snapshot
    // outlives the roles its policies name: a login revoked since, or a role of
    // the project's own removed, and one such policy failed the whole restore.
    await pipeline(
      fs.createReadStream(/*turbopackIgnore: true*/ gzPath),
      zlib.createGunzip(),
      portablePolicies(),
      fs.createWriteStream(/*turbopackIgnore: true*/ sqlPath)
    )

    // Move the live schema aside, replay the dump and check what it made, in
    // ONE transaction.
    //
    // The previous implementation ran DROP + CREATE and then fed in a dump
    // whose own first statement is `CREATE SCHEMA`. That collided, the
    // --single-transaction restore aborted, psql still exited 0 because
    // ON_ERROR_STOP was not set, and the function reported success over a
    // schema it had just emptied. Every restore was silent total data loss.
    //
    // The rename that replaced it ran on its own, before the replay, so for as
    // long as the replay took (up to five minutes) the registered schema did
    // not exist. Any DDL anywhere in the region in that window asks PostgREST to
    // reload, and a reload naming a schema that is not there fails for every
    // project that PostgREST serves (scripts/sql/postgrest-schema-registry.sql,
    // backenly_pgrst_reload). Inside the replay's transaction nobody ever sees
    // the schema missing: until COMMIT every other session reads the old one,
    // and a failure anywhere rolls the rename back with everything else.
    //
    // Nothing to move aside is fine: restoring into an absent schema is the
    // disaster-recovery case, and the dump creates it. ON_ERROR_STOP is what
    // makes psql's exit code mean anything; the closing check is there because
    // a dump that creates nothing exits 0 too.
    const moveAside =
      `DO $restore$ BEGIN IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = '${schemaName}') THEN ` +
      `ALTER SCHEMA "${schemaName}" RENAME TO "${asideName}"; END IF; END $restore$`
    const holdsRelations =
      `DO $restore$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ` +
      `WHERE n.nspname = '${schemaName}' AND c.relkind IN ('r', 'v', 'm', 'p')) THEN ` +
      `RAISE EXCEPTION 'restore produced an empty schema: psql reported success but ${schemaName} holds no relations'; ` +
      `END IF; END $restore$`
    // Foreign keys of the project's own schemas, made again on the restored
    // tables before anyone sees them (scripts/sql/own-roles.sql, where installed).
    const followOwn =
      `DO $restore$ BEGIN IF to_regprocedure('public.backenly_own_follow_restore(text, text)') IS NOT NULL ` +
      `AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = '${asideName}') THEN ` +
      `PERFORM public.backenly_own_follow_restore('${schemaName}', '${asideName}'); END IF; END $restore$`
    // One entry in the project's history, under its change lock, so no
    // governed change applies, verifies or is restored while the schema is
    // replaced under it (lib/changes/ledger.ts). Its own check is the one that
    // decides it: the replay committed and the schema holds relations again.
    // Never recovered automatically: there is nothing to put back but the
    // schema it replaced, and that is a person's call.
    const { withGovernedChange, withChangeAttribution, currentAttribution, currentChange } = await import('@/lib/changes/ledger')
    const taken = backup.createdAt.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
    const replay = async () => {
      await withGovernedChange(
        { projectId, title: `Restore snapshot ${backup.filename}`, kind: 'snapshot_restore', summary: `Restored the snapshot of ${taken} UTC`, autoRecover: false },
        async () => {
          await execFileAsync(
            'psql',
            [...conn.args, '--single-transaction', '-v', 'ON_ERROR_STOP=1', '-c', moveAside, '--file', sqlPath, '-c', holdsRelations, '-c', followOwn],
            { timeout: 300_000, env: conn.env },
          )
          const open = currentChange(projectId)
          if (open) {
            open.verification = {
              outcome: 'confirmed',
              checkedAt: new Date().toISOString(),
              checks: [{
                id: 'snapshot',
                label: 'The snapshot is in place',
                outcome: 'confirmed',
                detail: `Replayed from ${backup.filename} in one transaction, and the schema holds its tables again.`,
              }],
            }
          }
        },
      )
    }
    if (!currentAttribution() && requestedBy) await withChangeAttribution({ source: 'dashboard', actorUserId: requestedBy }, replay)
    else await replay()
    renamed = true

    // The replay re-created the realtime notify and presence functions as the
    // snapshot held them, which may be an older release's: the current ones go
    // in at once (lib/realtime/channels.ts). Logged, never a failed restore.
    try {
      const { bringProjectFunctionsCurrent } = await import('@/lib/realtime/channels')
      await bringProjectFunctionsCurrent(projectId)
    } catch (fnErr: any) {
      console.warn(
        `[Restore] Restored ${projectId}, but its realtime functions were not brought current: ${sanitizeError(fnErr?.message ?? '')}`
      )
    }

    // The dump carries no owners and no privileges, so the replay made the
    // project's own functions the platform's, callable by PUBLIC, and a
    // customer-managed project's grants are gone. Both come back from the
    // schema the restore replaced (lib/security/restore-access.ts), read here
    // while it is still beside the restored one and applied after the grants
    // sync below. A schema that could not be read leaves `captured` null, and
    // the functions it would have vouched for are closed rather than opened.
    let captured: import('@/lib/security/restore-access').AccessCapture | null = null
    try {
      const { captureAccess } = await import('@/lib/security/restore-access')
      const [aside] = await db.$queryRawUnsafe<Array<{ present: boolean }>>(
        `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS present`,
        asideName,
      )
      if (aside?.present) captured = await captureAccess(db, asideName)
    } catch (captureErr: any) {
      console.warn(`[Restore] ${projectId}: the replaced schema's owners and grants could not be read: ${sanitizeError(captureErr?.message ?? '')}`)
    }

    // From here the restore has happened: nothing below may report it failed.
    const [{ count }] = await db.$queryRawUnsafe<{ count: bigint | string }[]>(
      `SELECT count(*)::bigint AS count
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind IN ('r', 'v', 'm', 'p')`,
      schemaName,
    ).catch(() => [{ count: 'an unread number of' }])

    // Committed: the old copy is no longer needed. It goes unless something
    // outside it still uses what it holds (a change vault's kept column of one
    // of its enum types), which CASCADE would take with it; then it stays,
    // named, rather than cost kept data. A failure here is not a failed
    // restore: the restored schema is in place.
    const { schemaReaders, describeReaders } = await import('@/lib/changes/dependents')
    const readers = await schemaReaders(<R>(sql: string, params: unknown[]) => db.$queryRawUnsafe<R[]>(sql, ...params), asideName).catch(() => null)
    if (readers && readers.length === 0) {
      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${asideName}" CASCADE`).catch((dropErr: any) => {
        console.warn(`[Restore] Restored ${projectId}; its previous schema is left as "${asideName}": ${sanitizeError(dropErr?.message ?? '')}`)
      })
    } else {
      console.warn(
        `[Restore] Restored ${projectId}; its previous schema is kept as "${asideName}" because ` +
          (readers ? `objects outside it use it: ${describeReaders(readers)}` : 'what uses it could not be read'),
      )
    }
    await fs.promises.unlink(/*turbopackIgnore: true*/ sqlPath).catch(() => {})
    if (fromS3) await fs.promises.unlink(/*turbopackIgnore: true*/ gzPath).catch(() => {})

    // The replay created the schema anew, without the grants the old one held
    // (the dump carries none): the backup role's, so the next snapshot would
    // fail, and any direct-access role's. The sync makes them again. Caught
    // here and never rethrown: the old copy is gone, and the rollback below
    // would drop the restored data. The sync runs on the database holding the
    // project's data, its own included.
    try {
      const { syncDirectAccessGrants } = await import('@/lib/services/direct-access')
      await syncDirectAccessGrants(projectId)
    } catch (grantErr: any) {
      console.warn(
        `[Restore] Restored ${projectId}, but its grants were not made again: ` +
          `${sanitizeError(grantErr?.message ?? '')}. Its snapshots fail until they are synced.`
      )
    }

    // The owners and grants read from the replaced schema above, now that the
    // sync has handed the restored schema to the project's owner role (a
    // function can only be given an owner able to create in its schema).
    // Logged, never a failed restore: the restored data is in place.
    try {
      const { restoreAccess } = await import('@/lib/security/restore-access')
      const { isCustomerManaged } = await import('@/lib/security/security-mode')
      const { directAccessRoleNames } = await import('@/lib/services/direct-access')
      const access = await restoreAccess(db, {
        schema: schemaName,
        captured,
        ownerRole: directAccessRoleNames(projectId).owner,
        customerManaged: await isCustomerManaged(projectId),
      })
      for (const closed of access.functionsClosed) console.warn(`[Restore] ${projectId}: ${closed}`)
      if (access.problems.length > 0) {
        console.error(
          `[Restore] Restored ${projectId}, but not every owner and grant came back: ${sanitizeError(access.problems.join('; '))}`,
        )
      }
    } catch (accessErr: any) {
      console.error(
        `[Restore] Restored ${projectId}, but its function owners and grants were not put back: ${sanitizeError(accessErr?.message ?? '')}`,
      )
    }

    // The project's record of its files went back to the snapshot with the rest,
    // and the files did not. Its own policies may decide who reads them
    // (lib/storage/sql-policies.ts). Logged, never a failed restore: the
    // restored data is in place, and the daily pass tries again.
    try {
      const { storagePoliciesAfterRestore } = await import('@/lib/storage/sql-policies')
      await storagePoliciesAfterRestore(projectId)
    } catch (storageErr: any) {
      console.error(
        `[Restore] Restored ${projectId}, but its record of stored files was not brought level with them: ${sanitizeError(storageErr?.message ?? '')}`,
      )
    }

    // The replay made the schema's code anew as the application's role from a
    // dump that carries no privileges: a function a project planted, and that
    // was switched off, is the platform's again with EXECUTE for everyone, and
    // a snapshot older than the switch-off brings its triggers back on. On a
    // database shared by several projects it is switched off again, as one
    // more change on the project's History (lib/security/planted-objects.ts).
    // Logged, never a failed restore: the restored data is in place.
    try {
      const { switchOffAfterRestore } = await import('@/lib/security/planted-objects')
      const outcome = await switchOffAfterRestore(projectId, region, [schemaName])
      if (outcome && (outcome.result.failed.length > 0 || outcome.left.length > 0)) {
        console.error(
          `[Restore] Restored ${projectId}, but code a project planted is still on in it: ` +
            [...outcome.result.failed.map((f) => `${f.action.object.kind} ${f.action.object.name}`),
             ...outcome.left.map((l) => `${l.object.kind} ${l.object.name}`)].join(', ') +
            '. Run scripts/neutralize-planted-objects.ts --apply for this project.',
        )
      }
    } catch (plantedErr: any) {
      console.error(
        `[Restore] Restored ${projectId}, but the code a project planted was not switched off again: ` +
          `${sanitizeError(plantedErr?.message ?? '')}. Run scripts/neutralize-planted-objects.ts --apply for this project.`,
      )
    }

    // Every view of the schema follows it, as after a governed change: the REST
    // API's cache, the reconciler's baseline (measured against the replaced
    // schema it would re-create what the restore removed), this process's
    // table caches. Best-effort, logged inside.
    const { refreshSchemaViews } = await import('@/lib/changes/freshness')
    await refreshSchemaViews(projectId, [])

    console.log(`[Restore] Restored ${projectId} from ${backup.filename} (${count} relations)`)

    return { success: true, restoredFrom: backup.filename }
  } catch (err: any) {
    const message = sanitizeError(err?.message ?? '')
    console.error(`[Restore] Failed for ${projectId}:`, message)

    // The replay's transaction rolled back, rename included: the project is
    // as it was. A failure after COMMIT (dropping the old copy) leaves the
    // restored schema in place, and is not a reason to put the old one back.
    // What remains is the case of an aside with no live schema, which only a
    // process stopped between those steps by hand could leave.
    const [{ live, aside }] = await db.$queryRawUnsafe<Array<{ live: boolean; aside: boolean }>>(
      `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS live,
              EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $2) AS aside`,
      schemaName, asideName,
    ).catch(() => [{ live: true, aside: false }])
    if (renamed && aside && !live) {
      try {
        await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
        await db.$executeRawUnsafe(`ALTER SCHEMA "${asideName}" RENAME TO "${schemaName}"`)
        console.error(`[Restore] Rolled ${projectId} back to its pre-restore state`)
      } catch (rollbackErr: any) {
        // Worth shouting about: the data still exists under asideName, and an
        // operator needs to know that name to get it back by hand.
        console.error(
          `[Restore] ROLLBACK FAILED for ${projectId}. The pre-restore schema is ` +
            `retained as "${asideName}" and must be renamed back manually: ` +
            sanitizeError(rollbackErr?.message ?? '')
        )
        return {
          success: false,
          error: `${message} — rollback also failed; pre-restore data retained as ${asideName}`,
        }
      }
    }

    await fs.promises.unlink(/*turbopackIgnore: true*/ sqlPath).catch(() => {})
    if (fromS3) await fs.promises.unlink(/*turbopackIgnore: true*/ gzPath).catch(() => {})
    // The one refusal the project can act on, without psql's command around it.
    const own = /ERROR:\s+the (foreign key .+ cannot follow to the restored tables: .+|restored tables cannot take over from those that .+ uses)/.exec(message)?.[1]
    const then = /lock timeout/.test(own ?? '') ? 'Its table was in use: try again.' : 'Drop it, restore, then make it again.'
    return { success: false, error: own ? `The ${own}. ${then} Nothing was changed.` : message }
  }
}

// ─── List Backups ─────────────────────────────────────────────────────────────

/**
 * A snapshot row or result as a JSON body carries it: the size as an exact
 * number of bytes (JSON has no bigint, and NextResponse.json throws on one).
 * The conversion refuses a size a number cannot hold exactly, which is far
 * beyond any snapshot (2^53 bytes); it never rounds.
 */
export function snapshotForJson<T extends { sizeBytes?: bigint }>(row: T): Omit<T, 'sizeBytes'> & { sizeBytes?: number } {
  const { sizeBytes, ...rest } = row
  return sizeBytes === undefined ? rest : { ...rest, sizeBytes: snapshotBytesToNumber(sizeBytes) }
}

export async function listBackups(projectId: string) {
  const rows = await prisma.workspaceBackup.findMany({
    where: { projectId },
    orderBy: { createdAt: 'desc' },
    take: 30,
    select: {
      id: true,
      filename: true,
      sizeBytes: true,
      status: true,
      error: true,
      createdAt: true,
      schemaName: true,
    },
  })
  // A snapshot of the schemas the project made itself says which; it is
  // downloaded rather than restored here.
  return rows.map(({ schemaName, ...row }) => {
    const ownSchemas = ownSchemasOf(schemaName)
    return ownSchemas ? { ...row, ownSchemas } : row
  })
}

/**
 * One COMPLETED snapshot of this project, ready to stream to its owner, or null.
 *
 * For the download route. The row's location comes from the database, so it is
 * checked before anything is opened: a disk path must resolve inside this
 * project's own backup directory, and an s3:// location must be the configured
 * snapshot bucket under this project's own prefix. A row that pointed anywhere
 * else must not become a way to read an arbitrary file off the server or another
 * project's snapshot. Returns null for another project's backup, a failed one,
 * a location outside those bounds, or a snapshot that is no longer stored.
 */
export async function resolveSnapshotFile(
  projectId: string,
  backupId: string,
): Promise<{ filename: string; sizeBytes: bigint; open: () => Promise<Readable> } | null> {
  // Another region's snapshot is in that region's bucket, which this process
  // neither reads nor should stream a whole project's data out of.
  assertSnapshotsHere(projectId, await projectRegion(projectId))
  const row = await prisma.workspaceBackup.findFirst({
    where: { id: backupId, projectId, status: 'completed' },
    select: { filePath: true, filename: true, sizeBytes: true },
  })
  if (!row) return null

  if (isS3Location(row.filePath)) {
    if (!s3LocationBelongsTo(row.filePath, projectId)) return null
    try {
      const { stream, sizeBytes } = await openS3Snapshot(row.filePath)
      return { filename: row.filename, sizeBytes, open: async () => stream }
    } catch {
      return null
    }
  }

  const dir = path.resolve(getBackupDir(projectId))
  const resolved = path.resolve(row.filePath)
  if (!resolved.startsWith(dir + path.sep)) return null

  try {
    const stat = await fs.promises.stat(resolved, { bigint: true })
    if (!stat.isFile()) return null
    return {
      filename: row.filename,
      sizeBytes: stat.size,
      open: async () => fs.createReadStream(/*turbopackIgnore: true*/ resolved),
    }
  } catch {
    return null
  }
}

/** How long a download link to another region's snapshot lasts: long enough to start it, no longer. */
export const SNAPSHOT_LINK_TTL_SECONDS = 300

const regionalSnapshotClients = new Map<CloudRegionId, import('@aws-sdk/client-s3').S3Client>()

/**
 * A short-lived link that downloads a snapshot of a project kept in another
 * region straight from that region's snapshot bucket. Whoever follows it is
 * served by the region, so a whole project's data is not streamed out through
 * this one, which is what resolveSnapshotFile refuses to do.
 *
 *   link         the presigned URL, signed with this process's own credentials
 *                (the home web task's role reads each connected region's
 *                snapshots, and nothing else in its bucket)
 *   missing      no completed snapshot with that id belongs to the project
 *   unavailable  the snapshot is not one a link can reach: not in the region's
 *                snapshot bucket (BACKUP_S3_BUCKET_<REGION>, unset here when the
 *                region is not connected), or not under the project's own prefix
 *
 * For a project in this process's own region it is never called: the route
 * streams the snapshot as it always has.
 */
export async function regionalSnapshotLink(
  projectId: string,
  backupId: string,
  ttlSeconds: number = SNAPSHOT_LINK_TTL_SECONDS,
): Promise<{ kind: 'link'; url: string; filename: string } | { kind: 'missing' } | { kind: 'unavailable' }> {
  const region = await projectRegion(projectId)
  const row = await prisma.workspaceBackup.findFirst({
    where: { id: backupId, projectId, status: 'completed' },
    select: { filePath: true, filename: true },
  })
  if (!row) return { kind: 'missing' }
  const regionBucket = regionSetting('BACKUP_S3_BUCKET', region).value?.trim() || null
  if (!isS3Location(row.filePath) || !s3LocationBelongsTo(row.filePath, projectId, regionBucket)) {
    return { kind: 'unavailable' }
  }

  const { bucket, key } = parseS3Location(row.filePath)
  const [{ S3Client, GetObjectCommand }, { getSignedUrl }] = await Promise.all([
    import('@aws-sdk/client-s3'),
    import('@aws-sdk/s3-request-presigner'),
  ])
  let client = regionalSnapshotClients.get(region)
  if (!client) {
    client = new S3Client({ region })
    regionalSnapshotClients.set(region, client)
  }
  const safeName = row.filename.replace(/[^a-zA-Z0-9._-]/g, '_')
  const url = await getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ResponseContentType: 'application/gzip',
      ResponseContentDisposition: `attachment; filename="database-snapshot-${safeName}"`,
      ResponseCacheControl: 'no-store',
    }),
    { expiresIn: ttlSeconds },
  )
  return { kind: 'link', url, filename: row.filename }
}

// ─── Retention Pruning ────────────────────────────────────────────────────────

/**
 * Delete backup files and DB records older than RETENTION_DAYS.
 *
 * RETENTION HAS A FLOOR, and the floor is the whole point.
 *
 * This function used to delete everything past the cutoff unconditionally, and
 * `runDailyBackups` called it whether or not a single backup had succeeded. On
 * production that combination destroyed every backup the platform had: pg_dump
 * was failing on RLS-forced tables, so each night logged
 * "0 succeeded, 6 failed" and then pruned 3-5 of the previous good ones. Four
 * days later the backups directory held zero files. A failing backup system that
 * also deletes history is strictly worse than no backup system, because it
 * converts a recoverable fault into permanent data loss and reports success
 * while doing it ("Pruned 4 old backups" reads like housekeeping).
 *
 * Two independent guards now, either of which alone would have prevented it:
 *   • the newest MIN_RETAINED_PER_PROJECT completed backups are never deleted,
 *     no matter how old — age can only remove a backup that has replacements
 *   • the caller does not prune a project that has no fresh successful backup
 *
 * Failed/incomplete rows carry no restorable data and are always prunable.
 *
 * The snapshots of the schemas a project made itself are held back apart from
 * those of its project schema, so neither counts as the other's replacement,
 * and only while such snapshots are still being taken: once the project has no
 * schema of its own left, the last of them go with age like anything else.
 */
export async function pruneOldBackups(
  opts: { onlyProjectIds?: ReadonlySet<string> } = {},
): Promise<{ pruned: number; protected: number }> {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000)

  const all = await prisma.workspaceBackup.findMany({
    where: opts.onlyProjectIds
      ? { projectId: { in: [...opts.onlyProjectIds] } }
      : {},
    select: { id: true, projectId: true, filePath: true, status: true, createdAt: true, schemaName: true },
    orderBy: { createdAt: 'desc' },
  })
  const stillTakingOwn = new Set(all.filter((b) => ownSchemasOf(b.schemaName) && b.createdAt >= cutoff).map((b) => b.projectId))

  // Per project, hold back the newest completed backups from age-based pruning.
  const keptPerProject = new Map<string, number>()
  const protectedIds = new Set<string>()
  for (const b of all) {
    if (b.status !== 'completed') continue
    const own = ownSchemasOf(b.schemaName) !== null
    if (own && !stillTakingOwn.has(b.projectId)) continue
    const of = own ? `${b.projectId} own` : b.projectId
    const kept = keptPerProject.get(of) ?? 0
    if (kept < MIN_RETAINED_PER_PROJECT) {
      protectedIds.add(b.id)
      keptPerProject.set(of, kept + 1)
    }
  }

  let pruned = 0
  for (const b of all) {
    if (b.createdAt >= cutoff) continue
    if (protectedIds.has(b.id)) continue
    if (b.filePath) {
      try {
        await deleteSnapshot(b.filePath)
      } catch (err: any) {
        // An object that could not be deleted keeps its row, so tomorrow's run
        // tries again instead of forgetting bytes that are still being billed.
        console.error(`[Backup] Could not delete ${b.id}; keeping its row for the next run:`, sanitizeError(err?.message ?? ''))
        continue
      }
    }
    await prisma.workspaceBackup.delete({ where: { id: b.id } }).catch(() => {})
    pruned++
  }

  if (pruned > 0) {
    console.log(
      `[Backup] Pruned ${pruned} old backups (older than ${RETENTION_DAYS} days; ` +
      `${protectedIds.size} recent completed backup(s) protected from pruning)`,
    )
  }

  return { pruned, protected: protectedIds.size }
}

// ─── Daily Backup Runner ──────────────────────────────────────────────────────

/**
 * Run daily backups for ALL active projects.
 * Called by cron-runner.ts once per day (02:00 UTC).
 * Skips projects that already have a backup today.
 */
export function scheduledSnapshotsEnabled(): boolean {
  // Cloud runs them as part of the service. Self-host does NOT, unless the
  // operator asks.
  //
  // Not because scheduled snapshots are a Cloud feature - the whole product is
  // un-gated now - but because turning them on would start writing a dump of
  // every project to BACKUP_DIR every day, on every existing install, on
  // upgrade. Seven days of retention against an unknown disk is not a change to
  // make on somebody's behalf while they are not looking.
  //
  // The panel states whether they are on rather than leaving it to be
  // discovered, because a backup schedule nobody knows about is the same
  // problem in the other direction.
  if (isCloudEdition()) return true
  const raw = process.env.BACKENLY_SCHEDULED_SNAPSHOTS?.trim().toLowerCase()
  return raw === 'true' || raw === '1'
}

export async function runDailyBackups(): Promise<{ ran: number; succeeded: number; failed: number }> {
  // The scheduler ticks on every deployment. Return rather than throw: an
  // install that has not opted in has nothing to do here, and an exception once
  // a day would read as a broken scheduler.
  if (!scheduledSnapshotsEnabled()) return { ran: 0, succeeded: 0, failed: 0 }

  const today = new Date()
  today.setUTCHours(0, 0, 0, 0)

  // Get all projects with an active workspace. A paused project is skipped:
  // nothing can write to it, so today's dump would equal the one taken when it
  // paused. Skipping it also keeps that snapshot, because pruning below only
  // ever touches projects backed up in this run.
  // A project in a region this process cannot reach is skipped and recorded
  // (lib/autonomy/region-skip.ts). Like a paused one, it keeps its existing
  // snapshots: pruning below only touches projects backed up in this run.
  const projects = await skipUnreachable(
    await prisma.project.findMany({
      where: { deletedAt: null, pausedAt: null },
      select: { id: true },
    }),
    'daily-backup',
  )

  let ran = 0, succeeded = 0, failed = 0
  const succeededIds = new Set<string>()
  const failures: Array<{ projectId: string; error: string }> = []

  for (const project of projects) {
    // Skip if already backed up today
    const existing = await prisma.workspaceBackup.findFirst({
      where: { projectId: project.id, status: 'completed', createdAt: { gte: today }, ...OF_PROJECT_SCHEMA },
    })
    if (existing) {
      // Already has today's backup — safe to prune this project's old ones.
      succeededIds.add(project.id)
      continue
    }

    ran++
    // backupWorkspace throws only when the project's region cannot be looked up
    // or reached, which the skip above already filters for. One that still
    // arrives must not cost every later project its backup.
    let result: BackupResult
    try {
      result = await backupWorkspace(project.id)
    } catch (err: any) {
      failed++
      failures.push({ projectId: project.id, error: sanitizeError(err?.message ?? String(err)) })
      continue
    }
    if (result.success) {
      succeeded++
      succeededIds.add(project.id)
    } else {
      failed++
      failures.push({ projectId: project.id, error: result.error ?? 'unknown error' })
    }
  }

  // Prune ONLY projects that now hold a fresh successful backup. A project whose
  // backup just failed keeps everything it has — deleting its history because a
  // calendar cutoff passed is how the platform reached zero backups while
  // logging "Pruned 4 old backups" every night for four days.
  if (succeededIds.size > 0) {
    await pruneOldBackups({ onlyProjectIds: succeededIds }).catch(() => {})
  }

  // A backup subsystem that fails quietly is indistinguishable from one that
  // works. This ran red nightly and the only trace was one info-level line in a
  // log nobody tails, so it survived at least four days and took every existing
  // backup with it. console.error at minimum, so it lands in nextjs-error.log.
  if (failed > 0) {
    console.error(
      `[DailyBackup] BACKUPS FAILING — ${failed}/${ran} failed, ${succeeded} succeeded. ` +
      `No restore point was created for ${failed} project(s). ` +
      `First error: ${failures[0]?.error ?? 'unknown'}`,
    )
    for (const f of failures.slice(0, 10)) {
      console.error(`[DailyBackup]   project=${f.projectId} error=${f.error}`)
    }
  }

  console.log(`[DailyBackup] Ran ${ran} backups — ${succeeded} succeeded, ${failed} failed`)
  return { ran, succeeded, failed }
}

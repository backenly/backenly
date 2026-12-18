/**
 * A PROJECT'S OWN SCHEMAS AND ROLES, THROUGH THE APPLICATION
 * ==========================================================
 * In its own database, a project's read-write login makes schemas and roles of
 * the project's own once its admin allows schema changes over it
 * (scripts/sql/own-roles.sql, lib/services/own-roles.ts). On a region built by
 * the regional procedure, as an administrator that is not a superuser
 * (tests/helpers/regional-cluster.ts), this takes a project through it as its
 * application would, and pins:
 *
 *   made       nothing before the admin allows it; then CREATE SCHEMA in plain
 *              SQL and a role in one call, which signs in with its password, and
 *              which the pooler is served with exactly the server's verifier
 *   kept apart a role reaches its own schema and nothing else, of this project
 *              or another's, until it is granted more; the names Backenly uses
 *              cannot be taken; two projects may use the same names; the
 *              project's schema is its read-write login's to change and uses
 *              none of theirs, while theirs may use it
 *   nobody     an open transaction of one project's holds up no other project,
 *   else's     and a role is dropped or retired only from its own database
 *   with the   a pause stops them, whatever they do to hold it off, and a resume
 *   project    brings them back; revoking the read-write login leaves them; a
 *              plan's limits reach them; a deletion takes them
 *   counted    in the project's database size; never reported as drift
 *   backed up  a snapshot of their own, which the project's login can run
 *              again with owners and grants, and the export, which any
 *              PostgreSQL takes; a restore of the project's schema keeps what
 *              they were granted on it
 *   refused    when the admin refuses schema changes again: the login reads and
 *   again      writes rows everywhere and changes no schema, and the roles work
 *
 * The tests run in order and depend on each other: this is one project's life.
 */

// Who may export is the wrapper's to say (__tests__/auth/connect-credential-authorization.test.ts).
let mockExportOf = ''
jest.mock('@/lib/middleware/projectValidation', () => ({
  withProjectValidation: (_req: unknown, handler: (v: { projectId: string; userId: string }) => unknown) =>
    handler({ projectId: mockExportOf, userId: 'test-user' }),
}))

import '@/tests/helpers/real-web-standard'
import { execFileSync } from 'child_process'
import { createHash, randomBytes, randomUUID } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import { NextRequest } from 'next/server'
import { Client } from 'pg'

import { GET as exportDatabase } from '@/app/api/projects/[id]/export/database/route'
import { prisma } from '@/lib/db/prisma'
import { databaseClient, disconnectRegionalClients, forgetProjectDatabase, projectDriftEvents } from '@/lib/data-plane/regional'
import { createProjectDatabase, setProjectDatabaseConnect } from '@/lib/data-plane/project-databases'
import { scramSha256Verifier } from '@/lib/data-plane/scram'
import { deleteProjectCompletely } from '@/lib/projects/delete'
import { restoreDirectLogins, stopDirectLogins } from '@/lib/projects/paused-logins'
import { directPostgresAllowanceFor, type DirectPostgresAllowance } from '@/lib/entitlements/direct-postgres'
import { HOME_REGION } from '@/lib/regions'
import {
  applyPlanConnectionLimits,
  directAccessRoleNames,
  getDirectAccessStatus,
  provisionDirectAccess,
  revokeDirectAccess,
  setSchemaChanges,
  syncDirectAccessGrants,
} from '@/lib/services/direct-access'
import { EXPORT_COMPLETE_LINE } from '@/lib/services/export-completion'
import { dropWorkspaceColumn } from '@/lib/services/tableLifecycle'
import { OWN_ROLE, ownRoleNames, ownRolePrefix, ownSchemasToDump, reconcileOwnRoles, removeOwnRole } from '@/lib/services/own-roles'
import { backupWorkspace, listBackups, pruneOldBackups, requestRestore, resolveSnapshotFile, restoreWorkspace } from '@/lib/services/workspace-backup'
import { measureProjectDbSize } from '@/lib/usage/db-storage'
import { postgresBinaries, startRegionalCluster, type RegionalCluster } from '@/tests/helpers/regional-cluster'

jest.setTimeout(300_000)

const bin = postgresBinaries()
// CI installs PostgreSQL 16 and runs every case; a machine without the binaries skips the suite.
const suite = process.env.CI || bin ? describe : describe.skip

const POOLER_HOST = 'ap-south-1.db.example.test'
const ENV_NAMES = ['DATA_DATABASE_URL', 'DATA_DIRECT_URL', 'DATA_BACKUP_DATABASE_URL', 'DBCREATOR_DATABASE_URL', 'POOLER_HOST', 'BACKENLY_EDITION', 'BACKUP_S3_BUCKET', 'PATH'] as const
const savedEnv = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]))
const password = () => randomBytes(18).toString('hex')

interface TestProject {
  id: string
  database: string
  schema: string
  rw: string
  /** The read-write login's password, as the one answer that shows it gave it. */
  rwPassword: string
}

let cluster: RegionalCluster
/** What this account's plan includes: the largest, where the edition has no plans. */
let allowance: DirectPostgresAllowance
let ownerId = ''
const projects: TestProject[] = []
const sessions: Client[] = []
let A: TestProject
let B: TestProject

async function session(login: string, secret: string, database: string): Promise<Client> {
  const client = new Client({ connectionString: cluster.urlFor(login, secret, database) })
  client.on('error', () => {})
  await client.connect()
  sessions.push(client)
  return client
}
const as = <T = Record<string, unknown>>(p: TestProject, login: string, secret: string, sql: string, params: unknown[] = []) =>
  cluster.rows<T>(cluster.urlFor(login, secret, p.database), sql, params)
/** As the project's read-write login: what the project's own application does. */
const asRw = <T = Record<string, unknown>>(p: TestProject, sql: string, params: unknown[] = []) => as<T>(p, p.rw, p.rwPassword, sql, params)
const asSuperuser = <T = Record<string, unknown>>(sql: string, params: unknown[] = [], database = 'postgres') => cluster.rows<T>(cluster.url('postgres', database), sql, params)

async function refusal(run: () => Promise<unknown>): Promise<{ code?: string; message: string; hint?: string } | null> {
  try {
    await run()
    return null
  } catch (err) {
    const e = err as { code?: string; message: string; hint?: string }
    return { code: e.code, message: e.message, hint: e.hint }
  }
}
const createRole = async (p: TestProject, name: string, secret: string | null, schema: string | null = null) =>
  (await asRw<{ role: string }>(p, 'SELECT backenly.create_role($1, $2, $3) AS role', [name, secret, schema]))[0].role
/** What the pooler is served for a login of a database, as the pooler asks. */
const lookup = (login: string, database: string) =>
  cluster.rows<{ usename: string; passwd: string }>(cluster.url('backenly_pooler_auth', 'backenly_pooler'), 'SELECT usename, passwd FROM backenly_pooler.lookup($1, $2)', [login, database])
const onServer = async (login: string) =>
  (await asSuperuser<{ rolpassword: string | null; rolcanlogin: boolean; rolconnlimit: number }>('SELECT rolpassword, rolcanlogin, rolconnlimit FROM pg_authid WHERE rolname = $1', [login]))[0]
const signsIn = (p: TestProject, login: string, secret: string) => as(p, login, secret, 'SELECT 1').then(() => true, () => false)
const within = <T>(ms: number, work: Promise<T>) =>
  Promise.race([work.then(() => 'done', (err) => `failed: ${err.message}`), new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), ms))])

async function makeProject(label: string): Promise<TestProject> {
  const id = randomUUID()
  const { database } = await createProjectDatabase({ region: HOME_REGION, projectId: id })
  await prisma.project.create({ data: { id, name: `own-roles-${label}-${id}`, userId: ownerId, databaseTenancy: 'dedicated', databaseName: database } as any })
  const schema = `workspace_${id}`
  const db = databaseClient(HOME_REGION, database, id)
  await db.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
  await db.$executeRawUnsafe(`CREATE TABLE "${schema}".orders (id serial PRIMARY KEY, total int, note text)`)
  await db.$executeRawUnsafe(`INSERT INTO "${schema}".orders (total, note) VALUES (10, 'first'), (20, 'second')`)
  const login = await provisionDirectAccess(id, 'READ_WRITE')
  const project = { id, database, schema, rw: login.roleName, rwPassword: login.password as string }
  projects.push(project)
  return project
}

suite('a project’s own schemas and roles', () => {
  const slackPassword = password()
  const jiraPassword = password()
  let slack = ''
  let jira = ''
  let backupDir = ''

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
    cluster = await startRegionalCluster(bin)
    process.env.DATA_DATABASE_URL = cluster.url('backenly_app')
    delete process.env.DATA_DIRECT_URL
    process.env.DATA_BACKUP_DATABASE_URL = cluster.url('backenly_backup')
    process.env.DBCREATOR_DATABASE_URL = cluster.url('backenly_dbcreator')
    process.env.POOLER_HOST = POOLER_HOST
    delete process.env.BACKENLY_EDITION
    delete process.env.BACKUP_S3_BUCKET
    // pg_dump and psql, which snapshots and restores run by name.
    process.env.PATH = `${cluster.bin}${path.delimiter}${savedEnv.PATH ?? ''}`
    backupDir = path.join(process.env.BACKUP_DIR || path.join(process.cwd(), 'backups'))
    ownerId = (await prisma.user.create({ data: { email: `own-roles-${randomUUID()}@example.test`, name: 'own roles' }, select: { id: true } })).id
    A = await makeProject('a')
    B = await makeProject('b')
    allowance = await directPostgresAllowanceFor(A.id)
  })

  afterAll(async () => {
    for (const client of sessions) await client.end().catch(() => {})
    await disconnectRegionalClients().catch(() => {})
    for (const p of projects) {
      await prisma.workspaceBackup.deleteMany({ where: { projectId: p.id } }).catch(() => {})
      await prisma.databaseCredential.deleteMany({ where: { projectId: p.id } }).catch(() => {})
      await prisma.project.deleteMany({ where: { id: p.id } }).catch(() => {})
      forgetProjectDatabase(p.id)
      if (backupDir) fs.rmSync(path.join(backupDir, p.id), { recursive: true, force: true })
    }
    if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
    for (const name of ENV_NAMES) {
      if (savedEnv[name] === undefined) delete process.env[name]
      else process.env[name] = savedEnv[name]
    }
    cluster?.stop()
  })

  // ── Made ──────────────────────────────────────────────────────────────────

  it('makes neither until an admin allows schema changes over the login, and says how to', async () => {
    expect(await refusal(() => asRw(A, 'CREATE SCHEMA reports'))).toMatchObject({ code: '42501' })
    expect(await refusal(() => createRole(A, 'plugin_slack', slackPassword))).toMatchObject({
      code: '42501',
      message: expect.stringContaining('schema changes are not allowed over this login'),
      hint: expect.stringContaining('Connect → Postgres'),
    })
    expect((await getDirectAccessStatus(A.id)).own).toMatchObject({ roles: [], schemas: [] })

    await setSchemaChanges(A.id, true)
    await setSchemaChanges(B.id, true)
    await asRw(A, 'CREATE SCHEMA reports')
    await asRw(A, 'CREATE TABLE reports.daily (day date PRIMARY KEY, total int)')
  })

  it('makes a role with a login and a schema in one call, and the pooler is served exactly the server’s verifier', async () => {
    slack = await createRole(A, 'plugin_slack', slackPassword, 'plugin_slack')
    jira = await createRole(A, 'plugin_jira', jiraPassword, 'plugin_jira')
    // Every login on the instance can read it, so it says nothing of the project.
    expect(slack).toMatch(OWN_ROLE)
    expect(slack.startsWith(ownRolePrefix(A.database))).toBe(true)
    expect(slack).not.toContain(createHash('sha256').update(A.id).digest('hex').slice(0, 12))

    const server = await onServer(slack)
    expect(server).toMatchObject({ rolcanlogin: true, rolconnlimit: allowance.connectionLimit })
    expect(await lookup(slack, A.database)).toEqual([{ usename: slack, passwd: server.rolpassword }])
    // The standard verifier for that password: lib/data-plane/scram.ts makes the same.
    const salt = Buffer.from(/^SCRAM-SHA-256\$4096:([^$]+)\$/.exec(server.rolpassword as string)![1], 'base64')
    expect(server.rolpassword).toBe(scramSha256Verifier(slackPassword, { salt }))

    expect(await as(A, slack, slackPassword, 'SELECT current_user::text AS me, current_schema()::text AS schema')).toEqual([{ me: slack, schema: 'plugin_slack' }])
    expect(await signsIn(A, slack, password())).toBe(false)
    await as(A, slack, slackPassword, 'CREATE TABLE events (id serial PRIMARY KEY, body text)')
    await as(A, slack, slackPassword, `INSERT INTO events (body) VALUES ('hello')`)
    await as(A, jira, jiraPassword, 'CREATE TABLE issues (id int)')
    expect(await asRw(A, 'SELECT body FROM plugin_slack.events')).toEqual([{ body: 'hello' }])
  })

  it('answers the same role when asked again, and changes its password only for another one', async () => {
    const before = (await onServer(slack)).rolpassword
    expect(await createRole(A, 'plugin_slack', slackPassword, 'plugin_slack')).toBe(slack)
    expect((await onServer(slack)).rolpassword).toBe(before)

    const other = password()
    await createRole(A, 'plugin_slack', other)
    expect(await signsIn(A, slack, slackPassword)).toBe(false)
    expect(await signsIn(A, slack, other)).toBe(true)
    expect((await lookup(slack, A.database))[0].passwd).toBe((await onServer(slack)).rolpassword)
    await createRole(A, 'plugin_slack', slackPassword)
    expect(await asRw(A, `SELECT backenly.role_name('plugin_slack') AS role, backenly.role_name('nobody') AS none`)).toEqual([{ role: slack, none: null }])
    // A password it gave itself is unknown to the pooler, and an installer that runs on every start puts that right.
    await as(A, slack, slackPassword, `ALTER ROLE CURRENT_USER PASSWORD '${password()}'`)
    expect((await lookup(slack, A.database))[0].passwd).not.toBe((await onServer(slack)).rolpassword)
    await createRole(A, 'plugin_slack', slackPassword)
    expect(await signsIn(A, slack, slackPassword)).toBe(true)
    expect((await lookup(slack, A.database))[0].passwd).toBe((await onServer(slack)).rolpassword)
  })

  it('takes a verifier made elsewhere, however long its salt', async () => {
    const secret = password()
    const made = scramSha256Verifier(secret, { salt: randomBytes(64) })
    const role = await createRole(A, 'long_salt', made)
    expect((await onServer(role)).rolpassword).toBe(made)
    expect(await lookup(role, A.database)).toEqual([{ usename: role, passwd: made }])
    expect(await signsIn(A, role, secret)).toBe(true)
    // The password it stands for is the one it has, so nothing changes.
    await createRole(A, 'long_salt', secret)
    expect((await onServer(role)).rolpassword).toBe(made)
    expect(await asRw(A, `SELECT backenly.drop_role('long_salt') AS dropped`)).toEqual([{ dropped: true }])
  })

  it('tells the console and an agent what there is', async () => {
    const { own } = await getDirectAccessStatus(A.id)
    expect(own).toMatchObject({ limit: allowance.ownRoles })
    expect(own!.roles.map((r) => ({ name: r.name, role: r.role, canLogIn: r.canLogIn, schemas: r.schemas }))).toEqual([
      { name: 'plugin_jira', role: jira, canLogIn: true, schemas: ['plugin_jira'] },
      { name: 'plugin_slack', role: slack, canLogIn: true, schemas: ['plugin_slack'] },
    ])
    expect(own!.schemas.map((s) => [s.name, s.tables])).toEqual([['plugin_jira', 1], ['plugin_slack', 1], ['reports', 1]])
  })

  // ── Kept apart ────────────────────────────────────────────────────────────

  it('lets a role reach its own schema and nothing else until it is granted more', async () => {
    for (const sql of [
      'SELECT * FROM plugin_jira.issues',
      'CREATE TABLE plugin_jira.x (a int)',
      `SELECT * FROM "${A.schema}".orders`,
      `CREATE TABLE "${A.schema}".x (a int)`,
      'CREATE TABLE public.x (a int)',
      'CREATE SCHEMA mine',
      `SET ROLE ${jira}`,
      `SET ROLE ${A.rw}`,
      'SET ROLE regional_admin',
      `SELECT backenly.create_role('x')`,
      'CREATE ROLE x',
      'SELECT * FROM backenly_meta.own_roles',
      `SELECT public.backenly_own_roles_configure(NULL, 100, 500)`,
      `SELECT public.backenly_direct_set_password('${A.rw}', '${'x'.repeat(30)}')`,
    ]) {
      expect({ sql, refusal: await refusal(() => as(A, slack, slackPassword, sql)) }).toEqual({ sql, refusal: expect.objectContaining({ code: '42501' }) })
    }
    expect(await refusal(() => as(B, slack, slackPassword, 'SELECT 1'))).toMatchObject({ code: '42501' })
    expect(await lookup(slack, B.database)).toEqual([])

    await asRw(A, `GRANT USAGE ON SCHEMA "${A.schema}" TO ${slack}; GRANT SELECT ON "${A.schema}".orders TO ${slack}`)
    expect(await as(A, slack, slackPassword, `SELECT total FROM "${A.schema}".orders ORDER BY 1`)).toEqual([{ total: 10 }, { total: 20 }])
    expect(await refusal(() => as(A, slack, slackPassword, `DELETE FROM "${A.schema}".orders`))).toMatchObject({ code: '42501' })
  })

  it('keeps the project’s schema the project’s: its roles make nothing in it, and nothing is moved there as theirs', async () => {
    const main = `"${A.schema}"`
    // As installers write it. It lets the role use the schema, and make nothing there.
    await asRw(A, `GRANT ALL ON SCHEMA ${main} TO ${slack}`)
    const theirs = expect.objectContaining({ code: '42501', message: expect.stringContaining("is its read-write login's to change") })
    for (const sql of [
      `CREATE TABLE ${main}.theirs (id int)`,
      `CREATE TABLE ${main}.theirs AS SELECT 1 AS id`,
      `CREATE VIEW ${main}.theirs AS SELECT * FROM ${main}.orders`,
      `CREATE FUNCTION ${main}.theirs() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
      `CREATE TYPE ${main}.theirs AS ENUM ('a')`,
      `CREATE SEQUENCE ${main}.theirs`,
    ]) {
      expect({ sql, refusal: await refusal(() => as(A, slack, slackPassword, sql)) }).toEqual({ sql, refusal: theirs })
      expect({ sql, refusal: await refusal(() => asRw(A, `SET ROLE ${slack}; ${sql}`)) }).toEqual({ sql, refusal: theirs })
    }
    expect(await refusal(() => asRw(A, `ALTER TABLE plugin_slack.events SET SCHEMA ${main}`))).toEqual(theirs)
    // Nor do privileges on a table there, or owning one (REASSIGN OWNED gives one away unseen), let it write what runs there.
    await asRw(A, `GRANT ALL ON ${main}.orders TO ${slack}; CREATE TABLE ${main}.given (id int)`)
    await asSuperuser(`ALTER TABLE ${main}.given OWNER TO ${slack}`, [], A.database)
    for (const sql of [
      `CREATE TRIGGER t BEFORE UPDATE ON ${main}.orders FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`,
      `CREATE RULE r AS ON INSERT TO ${main}.given DO ALSO SELECT * FROM ${main}.orders`,
      `CREATE POLICY p ON ${main}.given USING (true)`,
      `CREATE INDEX ON ${main}.given ((id + 1))`,
      `ALTER TABLE ${main}.given ADD COLUMN more int`,
    ]) {
      expect({ sql, refusal: await refusal(() => as(A, slack, slackPassword, sql)) }).toEqual({ sql, refusal: theirs })
    }
    await syncDirectAccessGrants(A.id)
    const { owner } = directAccessRoleNames(A.id)
    expect(await asRw(A, `SELECT DISTINCT pg_get_userbyid(relowner)::text AS owner FROM pg_class WHERE relnamespace = '${main}'::regnamespace AND relkind IN ('r', 'S')`)).toEqual([{ owner }])
    await asRw(A, `DROP TABLE ${main}.given; REVOKE ALL ON ${main}.orders FROM ${slack}; GRANT SELECT ON ${main}.orders TO ${slack}; REVOKE CREATE ON SCHEMA ${main} FROM ${slack}`)
  })

  it('gives a role no way to have another role act for it: by a cast, or by a trigger on rows it made up', async () => {
    const main = `"${A.schema}"`
    const record = (schema: string) => `CREATE FUNCTION ${schema}.recorded() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$ BEGIN RETURN NEW; END $f$`
    const trigger = (fn: string) => `CREATE TRIGGER t AFTER INSERT ON plugin_slack.events FOR EACH ROW EXECUTE FUNCTION ${fn}()`
    const cast = 'CREATE CAST (plugin_slack.ref AS int) WITH FUNCTION plugin_slack.to_int(plugin_slack.ref) AS IMPLICIT'
    // As Backenly's own webhook recorder is: every role may attach it, and it runs as the project.
    await asRw(A, `${record(main)}; CREATE FUNCTION ${main}.stamped() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$`)
    await as(A, slack, slackPassword, `${record('plugin_slack')}; CREATE TYPE plugin_slack.ref AS (id int); CREATE FUNCTION plugin_slack.to_int(plugin_slack.ref) RETURNS int LANGUAGE sql AS 'SELECT $1.id'`)
    for (const sql of [trigger(`${main}.recorded`), cast]) {
      expect({ sql, refusal: await refusal(() => as(A, slack, slackPassword, sql)) }).toEqual({ sql, refusal: expect.objectContaining({ code: '42501' }) })
      expect({ sql, refusal: await refusal(() => asRw(A, `SET ROLE ${slack}; ${sql}`)) }).toEqual({ sql, refusal: expect.objectContaining({ code: '42501' }) })
    }
    // Its own function, one that runs as whoever wrote the row, and the read-write login doing either, are as anywhere.
    for (const fn of ['plugin_slack.recorded', `${main}.stamped`]) await as(A, slack, slackPassword, `${trigger(fn)}; DROP TRIGGER t ON plugin_slack.events`)
    await asRw(A, `${trigger(`${main}.recorded`)}; DROP TRIGGER t ON plugin_slack.events; ${cast}; DROP CAST (plugin_slack.ref AS int)`)
    await asRw(A, `DROP FUNCTION ${main}.recorded(); DROP FUNCTION ${main}.stamped(); DROP FUNCTION plugin_slack.recorded(); DROP TYPE plugin_slack.ref CASCADE`)
  })

  it('lets its own schemas use the project’s tables, and not the other way round', async () => {
    const main = `"${A.schema}"`
    await asRw(A, `CREATE TYPE reports.size AS ENUM ('s'); CREATE FUNCTION reports.label() RETURNS text LANGUAGE sql AS $f$ SELECT 'x'::text $f$`)
    await asRw(A, `CREATE FUNCTION reports.touch() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$`)
    for (const [sql, used] of [
      [`CREATE VIEW ${main}.x AS SELECT day FROM reports.daily`, 'table reports.daily'],
      [`CREATE MATERIALIZED VIEW ${main}.x AS SELECT body FROM plugin_slack.events`, 'table plugin_slack.events'],
      [`CREATE TABLE ${main}.x (day date REFERENCES reports.daily)`, 'table reports.daily'],
      [`CREATE TABLE ${main}.x (size reports.size)`, 'type reports.size'],
      [`CREATE TYPE ${main}.x AS (size reports.size)`, 'type reports.size'],
      [`CREATE FUNCTION ${main}.x(reports.size) RETURNS int LANGUAGE sql AS 'SELECT 1'`, 'type reports.size'],
      [`ALTER TABLE ${main}.orders ADD COLUMN day date REFERENCES reports.daily`, 'table reports.daily'],
      [`ALTER TABLE ${main}.orders ALTER COLUMN note SET DEFAULT reports.label()`, 'function reports.label()'],
      [`ALTER TABLE ${main}.orders ADD CONSTRAINT x CHECK (note <> reports.label())`, 'function reports.label()'],
      [`CREATE TRIGGER x BEFORE INSERT ON ${main}.orders FOR EACH ROW EXECUTE FUNCTION reports.touch()`, 'function reports.touch()'],
      [`CREATE POLICY x ON ${main}.orders USING (EXISTS (SELECT 1 FROM reports.daily))`, 'table reports.daily'],
    ]) {
      expect({ sql, refusal: await refusal(() => asRw(A, sql)) }).toEqual({ sql, refusal: expect.objectContaining({ code: '0A000', message: expect.stringContaining(used) }) })
    }
    // Nor by taking away what it already uses.
    await asRw(A, `CREATE TABLE ${main}.parents (id int PRIMARY KEY); CREATE TABLE ${main}.children (parent int REFERENCES ${main}.parents); CREATE VIEW ${main}.grown AS SELECT id FROM ${main}.parents`)
    expect(await refusal(() => asRw(A, `ALTER TABLE ${main}.parents SET SCHEMA reports`))).toMatchObject({ code: '0A000', message: expect.stringContaining('table reports.parents') })
    await asRw(A, `DROP VIEW ${main}.grown; DROP TABLE ${main}.children; ALTER TABLE ${main}.parents SET SCHEMA reports; DROP TABLE reports.parents`)

    await asRw(A, `CREATE VIEW reports.totals AS SELECT total FROM ${main}.orders; CREATE TABLE plugin_slack.notes (order_id int REFERENCES ${main}.orders)`)
    await syncDirectAccessGrants(A.id)
    expect(await asRw(A, 'SELECT total FROM reports.totals ORDER BY 1')).toEqual([{ total: 10 }, { total: 20 }])
    // Backenly drops a column with CASCADE, and not where that would reach one of them.
    expect(await dropWorkspaceColumn(A.id, { tableName: 'orders', columnName: 'total' })).toMatchObject({
      success: false,
      code: 'COLUMN_HAS_DEPENDENTS',
      message: expect.stringContaining('view reports.totals depends on it'),
    })
    expect(await asRw(A, 'SELECT total FROM reports.totals ORDER BY 1')).toEqual([{ total: 10 }, { total: 20 }])
    // Nor where it would on the way through a view of the project's.
    await asRw(A, `CREATE VIEW ${main}.noted AS SELECT id, note FROM ${main}.orders; CREATE VIEW ${main}.again AS SELECT note FROM ${main}.noted; CREATE VIEW reports.third_hand AS SELECT note FROM ${main}.again; CREATE VIEW reports.other_column AS SELECT id FROM ${main}.orders`)
    const through = await dropWorkspaceColumn(A.id, { tableName: 'orders', columnName: 'note' })
    expect(through).toMatchObject({ success: false, code: 'COLUMN_HAS_DEPENDENTS', message: expect.stringContaining('view reports.third_hand depends on it') })
    expect(JSON.stringify(through)).not.toContain('other_column')
    expect(await asRw(A, 'SELECT count(*)::int AS n FROM reports.third_hand')).toEqual([{ n: 2 }])
    await asRw(A, `DROP VIEW reports.third_hand, reports.other_column, ${main}.again, ${main}.noted`)
    // Nor what goes with the column without reading it: a default using its sequence, a column of a view's row type.
    await asRw(A, `CREATE TABLE ${main}.counted (id int, n serial); CREATE VIEW ${main}.counted_view AS SELECT n FROM ${main}.counted;
                  CREATE TABLE reports.numbered (k bigint DEFAULT nextval('${main}.counted_n_seq')); CREATE TABLE reports.shaped (r ${main}.counted_view);
                  CREATE DOMAIN reports.wrapped AS ${main}.counted_view`)
    await syncDirectAccessGrants(A.id)
    const quiet = JSON.stringify(await dropWorkspaceColumn(A.id, { tableName: 'counted', columnName: 'n' }))
    expect(quiet).toContain('COLUMN_HAS_DEPENDENTS')
    for (const named of ['default value for column k of table reports.numbered', 'column r of table reports.shaped', 'type reports.wrapped']) expect(quiet).toContain(named)
    expect(quiet).not.toContain('reports.wrapped[]')
    expect(await asRw(A, `SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = '${main}.counted'::regclass AND attname = 'n'`)).toEqual([{ n: 1 }])
    await asRw(A, `DROP TABLE reports.numbered, reports.shaped; DROP DOMAIN reports.wrapped; DROP VIEW ${main}.counted_view; DROP TABLE ${main}.counted`)
    await asRw(A, 'DROP VIEW reports.totals; DROP TABLE plugin_slack.notes; DROP FUNCTION reports.touch(); DROP FUNCTION reports.label(); DROP TYPE reports.size')
  })

  it('gives the read-write login no way to hand a role to Backenly’s own, or to another project', async () => {
    for (const sql of ['CREATE ROLE x LOGIN', `GRANT ${slack} TO backenly_app`, `GRANT ${slack} TO backenly_pooler_auth`, `GRANT ${slack} TO ${B.rw}`, `DROP ROLE ${slack}`]) {
      expect({ sql, refusal: await refusal(() => asRw(A, sql)) }).toEqual({ sql, refusal: expect.objectContaining({ code: '42501' }) })
    }
    expect(await refusal(() => asRw(A, `SELECT backenly.grant_role('plugin_slack', 'backenly_app')`))).toMatchObject({ code: '42704' })
    const readers = await createRole(A, 'readers', null)
    expect((await onServer(readers)).rolcanlogin).toBe(false)
    await asRw(A, `GRANT USAGE ON SCHEMA reports TO ${readers}; GRANT SELECT ON reports.daily TO ${readers}; SELECT backenly.grant_role('readers', 'plugin_slack')`)
    expect(await as(A, slack, slackPassword, 'SELECT count(*)::int AS n FROM reports.daily')).toEqual([{ n: 0 }])
    await asRw(A, `SELECT backenly.revoke_role('readers', 'plugin_slack')`)
    expect(await refusal(() => as(A, slack, slackPassword, 'SELECT * FROM reports.daily'))).toMatchObject({ code: '42501' })
  })

  it('keeps the names Backenly uses, the project’s schema and extensions out of the login’s reach', async () => {
    const reserved = ['auth', 'storage', 'backenly_x', 'bkn_x', 'postgrest2', 'pgrst_x', `workspace_${randomUUID()}`, `${A.schema}_br_copy`]
    // Or there already: Backenly makes some of them in the project's database itself.
    const taken = expect.stringMatching(/^(42939|42P06)$/)
    for (const name of reserved) {
      expect(await refusal(() => asRw(A, `CREATE SCHEMA "${name}"`))).toMatchObject({ code: taken })
      expect(await refusal(() => asRw(A, `ALTER SCHEMA reports RENAME TO "${name}"`))).toMatchObject({ code: taken })
      expect(await refusal(() => createRole(A, 'taken', null, name))).toMatchObject({ code: '42939' })
    }
    expect(await refusal(() => asRw(A, `ALTER SCHEMA "${A.schema}" RENAME TO mine`))).toMatchObject({ code: '42501', message: expect.stringContaining('keeps its name') })
    expect(await refusal(() => asRw(A, 'CREATE EXTENSION citext'))).toMatchObject({ code: '42501', hint: expect.stringContaining('apply_migration') })
    // Through a function that runs as its owner, in a session of Backenly's own.
    await asRw(A, `CREATE FUNCTION reports.mk(n text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$ BEGIN EXECUTE format('CREATE SCHEMA %I', n); END $f$; GRANT USAGE ON SCHEMA reports TO backenly_app`)
    expect(await refusal(() => cluster.rows(cluster.url('backenly_app', A.database), 'SELECT reports.mk($1)', [`workspace_${randomUUID()}`]))).toMatchObject({ code: '42939' })
    await asRw(A, 'DROP FUNCTION reports.mk(text)')
    // The three places that hold the list agree (scripts/sql/own-roles.sql).
    for (const name of [...reserved, 'public', 'information_schema', 'pg_x', 'reports', 'authors']) {
      const [{ is }] = await cluster.rows<{ is: boolean }>(cluster.url('regional_admin', A.database), 'SELECT backenly_meta.reserved_schema_name($1) AS is', [name])
      expect({ name, is }).toEqual({ name, is: !['reports', 'authors'].includes(name) })
    }
  })

  it('lets two projects use the same names, each in its own database', async () => {
    const secret = password()
    const theirs = await createRole(B, 'plugin_slack', secret, 'plugin_slack')
    expect(theirs).not.toBe(slack)
    expect([(await lookup(theirs, B.database)).length, (await lookup(theirs, A.database)).length]).toEqual([1, 0])
    // Nor by its name in Postgres, which A can read.
    expect(await asRw(A, 'SELECT backenly.drop_role($1) AS dropped', [theirs])).toEqual([{ dropped: false }])
    expect(await removeOwnRole(A.id, theirs)).toBeNull()
    expect(await signsIn(B, theirs, secret)).toBe(true)
  })

  it('shows the instance’s other logins nothing of a role’s password, and opens nothing moved to another role', async () => {
    const [{ seal }] = await asRw<{ seal: string }>(B, `SELECT shobj_description(oid, 'pg_authid') AS seal FROM pg_roles WHERE rolname = $1`, [slack])
    const verifier = (await onServer(slack)).rolpassword as string
    expect(seal).toMatch(/^backenly login v1 [0-9a-f]{32} [0-9a-f]{128} [0-9a-f]{64} [0-9a-f]+$/)
    for (const key of verifier.split('$')[2].split(':')) expect(seal).not.toContain(Buffer.from(key, 'base64').toString('hex'))

    await asSuperuser(`COMMENT ON ROLE ${jira} IS '${seal}'`)
    expect(await lookup(jira, A.database)).toEqual([])
    await asSuperuser(`COMMENT ON ROLE ${jira} IS NULL`)
    // The scheduled pass seals it again from what the project's database keeps.
    await reconcileOwnRoles()
    expect((await lookup(jira, A.database))[0].passwd).toBe((await onServer(jira)).rolpassword)
  })

  // ── Nobody else's ─────────────────────────────────────────────────────────

  it('holds up no other project while a transaction that made a role stays open', async () => {
    const open = await session(A.rw, A.rwPassword, A.database)
    await open.query('BEGIN')
    await open.query(`SELECT backenly.create_role('left_open', $1, 'left_open')`, [password()])
    expect(await within(10_000, provisionDirectAccess(B.id, 'READ_ONLY'))).toBe('done')
    expect(await within(10_000, createRole(B, 'meanwhile', password()))).toBe('done')
    await open.query('ROLLBACK')
    expect(await asRw(A, `SELECT backenly.role_name('left_open') AS role, to_regnamespace('left_open') AS schema`)).toEqual([{ role: null, schema: null }])
  })

  it('drops or retires a role only from the database it was made in, and makes one only for the project’s login', async () => {
    const [{ role: theirs }] = await asRw<{ role: string }>(B, `SELECT backenly.role_name('plugin_slack') AS role`)
    const asApp = (sql: string) => refusal(() => cluster.rows(cluster.url('backenly_app', A.database), sql))
    expect(await asApp(`SELECT public.backenly_direct_drop_role('${theirs}')`)).toMatchObject({ message: expect.stringContaining('belongs to another database') })
    expect(await asApp(`SELECT public.backenly_direct_retire_role('${theirs}')`)).toMatchObject({ message: expect.stringContaining('belongs to another database') })
    expect(await asApp(`SELECT backenly.create_role('x')`)).toMatchObject({ code: '42501' })
    expect((await onServer(theirs)).rolcanlogin).toBe(true)
  })

  // ── Counted, and not drift ────────────────────────────────────────────────

  it('counts them in the project’s database size', async () => {
    const before = (await measureProjectDbSize(A.id)).onDiskBytes
    await as(A, slack, slackPassword, `INSERT INTO events (body) SELECT repeat(md5(g::text), 30) FROM generate_series(1, 4000) g`)
    const grown = (await measureProjectDbSize(A.id)).onDiskBytes - before
    expect(grown).toBeGreaterThan(BigInt(1_000_000))
  })

  it('records nothing done in them as drift, and still everything done to the project’s schema', async () => {
    const drift = await projectDriftEvents(A.id)
    // Every row, those that name no project included.
    await cluster.rows(cluster.url('backenly_app', A.database), 'DELETE FROM public.schema_drift_events')
    const everyone = async () => (await cluster.rows<{ tag: string }>(cluster.url('backenly_app', A.database), `SELECT "commandTag" AS tag FROM public.schema_drift_events`)).map((r) => r.tag)

    await asRw(A, `CREATE SCHEMA noise; CREATE TABLE noise.t (id int); CREATE POLICY p ON noise.t USING (true); GRANT USAGE ON SCHEMA noise TO ${slack}; GRANT SELECT (id) ON noise.t TO ${slack}`)
    await asRw(A, `ALTER DEFAULT PRIVILEGES IN SCHEMA noise GRANT SELECT ON TABLES TO ${slack}`)
    await asRw(A, 'CREATE TABLE noise.u (id int); ALTER TABLE noise.u ADD COLUMN more int; CREATE VIEW noise.v AS SELECT id FROM noise.u; ALTER VIEW noise.v RENAME TO w')
    await asRw(A, 'ALTER TABLE noise.u ADD COLUMN later int')
    for (const n of [1, 2]) await asRw(A, `CREATE OR REPLACE FUNCTION noise.f() RETURNS int LANGUAGE sql AS 'SELECT ${n}'; CREATE OR REPLACE VIEW noise.w AS SELECT id FROM noise.u WHERE id > ${n}`)
    await createRole(A, 'noisy', password(), 'noisy')
    await asRw(A, 'DROP POLICY p ON noise.t; DROP TABLE noise.t; DROP SCHEMA noise CASCADE; DROP SCHEMA noisy CASCADE')
    expect(await asRw(A, `SELECT backenly.drop_role('noisy') AS dropped`)).toEqual([{ dropped: true }])
    expect(await everyone()).toEqual([])

    await asRw(A, `CREATE TABLE "${A.schema}".direct (id int)`)
    await asRw(A, `GRANT SELECT ON "${A.schema}".direct TO ${slack}`)
    await asRw(A, `DROP TABLE "${A.schema}".direct`)
    const pending = await drift.pending(A.id)
    expect(pending.map((e) => e.commandTag)).toEqual(expect.arrayContaining(['CREATE TABLE', 'GRANT', 'DROP TABLE']))
    await drift.adopt(A.id, pending.map((e) => e.id))

    // Moved out of it, a table is gone from the project as if it were dropped.
    for (const make of ['CREATE TABLE', 'CREATE VIEW'] as const) {
      const alter = make.replace('CREATE', 'ALTER')
      await asRw(A, `${make} "${A.schema}".leaves ${make === 'CREATE TABLE' ? '(id int)' : 'AS SELECT 1 AS id'}`)
      await drift.adopt(A.id, (await drift.pending(A.id)).map((e) => e.id))
      await asRw(A, `${alter} "${A.schema}".leaves SET SCHEMA reports`)
      expect((await drift.pending(A.id)).map((e) => ({ tag: e.commandTag, what: e.objectIdentity, schema: e.schemaName }))).toEqual([{ tag: alter, what: 'reports.leaves', schema: A.schema }])
      await drift.adopt(A.id, (await drift.pending(A.id)).map((e) => e.id))
      await asRw(A, `${make.replace('CREATE', 'DROP')} reports.leaves`)
    }
  })

  // ── Removed ───────────────────────────────────────────────────────────────

  it('removes a role as DROP ROLE does: not while it owns something, and a policy that names others stays', async () => {
    await asRw(A, `CREATE POLICY shared_rule ON plugin_slack.events TO ${slack}, ${jira} USING (true)`)
    expect(await refusal(() => asRw(A, `SELECT backenly.drop_role('plugin_jira')`))).toMatchObject({ code: '2BP01', hint: expect.stringContaining(`REASSIGN OWNED BY ${jira} TO CURRENT_USER`) })
    expect(await signsIn(A, jira, jiraPassword)).toBe(true)
    await asRw(A, 'DROP SCHEMA plugin_jira CASCADE')
    expect(await asRw(A, `SELECT backenly.drop_role('plugin_jira') AS dropped, backenly.drop_role('plugin_jira') AS again`)).toEqual([{ dropped: true, again: false }])
    expect([await onServer(jira), await lookup(jira, A.database)]).toEqual([undefined, []])
    expect(await asRw(A, `SELECT roles::text[] AS roles FROM pg_policies WHERE policyname = 'shared_rule'`)).toEqual([{ roles: [slack] }])
    await asRw(A, 'DROP POLICY shared_rule ON plugin_slack.events')
  })

  it('stops one for an admin even while it owns tables, which stay its own, and removes it once it owns nothing', async () => {
    const secret = password()
    const role = await createRole(A, 'leaver', secret, 'leaver')
    await as(A, role, secret, 'CREATE TABLE kept (a int); INSERT INTO kept VALUES (1)')
    const open = await session(role, secret, A.database)
    expect(await removeOwnRole(A.id, role)).toBe('stopped')
    expect(await open.query('SELECT 1').then(() => 'alive', () => 'ended')).toBe('ended')
    expect(await onServer(role)).toMatchObject({ rolcanlogin: false, rolpassword: null })
    expect(await lookup(role, A.database)).toEqual([])
    expect(await asRw(A, `SELECT a, (SELECT pg_get_userbyid(relowner)::text FROM pg_class WHERE oid = 'leaver.kept'::regclass) AS owner FROM leaver.kept`)).toEqual([{ a: 1, owner: role }])
    expect((await getDirectAccessStatus(A.id)).own!.roles.find((r) => r.role === role)).toMatchObject({ canLogIn: false, schemas: ['leaver'] })
    // A resume brings back the roles that could log in, and this one no longer could.
    await restoreDirectLogins(A.id, 'resumed')
    expect((await onServer(role)).rolcanlogin).toBe(false)

    await asRw(A, 'DROP SCHEMA leaver CASCADE')
    expect(await removeOwnRole(A.id, role)).toBe('removed')
    expect(await onServer(role)).toBeUndefined()
    expect(await removeOwnRole(A.id, role)).toBeNull()
  })

  it('says so when something no project can reach still names a role, and keeps it on the list', async () => {
    const secret = password()
    const role = await createRole(A, 'named_elsewhere', secret)
    await asSuperuser(`GRANT CONNECT ON DATABASE "${B.database}" TO ${role}`)
    expect(await refusal(() => asRw(A, `SELECT backenly.drop_role('named_elsewhere')`))).toMatchObject({ code: '2BP01', message: expect.stringContaining('something outside this database still names it') })
    expect(await signsIn(A, role, secret)).toBe(true)
    expect(await removeOwnRole(A.id, role)).toBe('stopped')
    expect(await onServer(role)).toMatchObject({ rolcanlogin: false, rolpassword: null })
    expect((await getDirectAccessStatus(A.id)).own!.roles.find((r) => r.role === role)).toMatchObject({ canLogIn: false })
    await asSuperuser(`REVOKE CONNECT ON DATABASE "${B.database}" FROM ${role}`)
    expect(await removeOwnRole(A.id, role)).toBe('removed')
    expect(await onServer(role)).toBeUndefined()
  })

  // ── With the project ──────────────────────────────────────────────────────

  it('stops them for a pause, whatever they do to hold it off, and brings them back for a resume', async () => {
    const held = await session(slack, slackPassword, A.database)
    await held.query('SET idle_in_transaction_session_timeout = 0')
    await held.query(`SELECT pg_advisory_lock(hashtext('backenly'), hashtext('own_roles'))`)
    const locked = await session(slack, slackPassword, A.database)
    await locked.query('SET idle_in_transaction_session_timeout = 0')
    await locked.query('BEGIN')
    // A role may change its own password, and holds its own row until it commits.
    await locked.query(`ALTER ROLE CURRENT_USER PASSWORD 'one-of-its-own-choosing'`)
    const passing = await createRole(A, 'paused_once', password())

    await prisma.project.update({ where: { id: A.id }, data: { pausedAt: new Date() } })
    expect(await within(20_000, stopDirectLogins(A.id, 'paused'))).toBe('done')
    expect((await onServer(slack)).rolcanlogin).toBe(false)
    expect(await lookup(slack, A.database)).toEqual([])
    for (const client of [held, locked]) expect(await client.query('SELECT 1').then(() => 'alive', () => 'ended')).toBe('ended')
    const connect = async () => (await asSuperuser<{ can: boolean }>(`SELECT has_database_privilege($1, $2, 'CONNECT') AS can`, [slack, A.database]))[0].can
    expect(await connect()).toBe(false)

    await prisma.project.update({ where: { id: A.id }, data: { pausedAt: null } })
    // The database's creator opens it to the project's other logins only: what it gives a role, no one else can take.
    await asSuperuser(`ALTER ROLE ${passing} LOGIN`)
    expect((await setProjectDatabaseConnect(A.id, true)).changed).not.toContain(passing)
    await restoreDirectLogins(A.id, 'resumed')
    expect(await connect()).toBe(true)
    expect(await signsIn(A, slack, slackPassword)).toBe(true)
    expect((await lookup(slack, A.database))[0].passwd).toBe((await onServer(slack)).rolpassword)
    expect(await signsIn(A, A.rw, A.rwPassword)).toBe(true)
    // A role that had no login through it all is given one now, and it connects.
    expect((await onServer(await createRole(A, 'readers', null))).rolcanlogin).toBe(false)
    const secret = password()
    expect(await signsIn(A, await createRole(A, 'readers', secret), secret)).toBe(true)
    // What the resume gave a role back is no reason for it to outlive its removal.
    expect(await asRw(A, `SELECT backenly.drop_role('paused_once') AS dropped`)).toEqual([{ dropped: true }])
    expect(await onServer(passing)).toBeUndefined()
  })

  it('gives them the plan’s limits', async () => {
    const [{ n }] = await asRw<{ n: number }>(A, 'SELECT count(*)::int AS n FROM backenly.roles')
    await cluster.rows(cluster.url('regional_admin', A.database), `SELECT public.backenly_own_roles_configure(encode(login_key, 'hex'), 7, ${n + 1}) FROM backenly_meta.own_roles_settings`)
    expect((await onServer(slack)).rolconnlimit).toBe(7)
    await createRole(A, 'one_more', null)
    expect(await refusal(() => createRole(A, 'too_many', null))).toMatchObject({ code: '53400', message: expect.stringContaining(`all the roles its plan includes: ${n + 1}`) })
    // One it has may still change.
    expect(await createRole(A, 'plugin_slack', slackPassword)).toBe(slack)
    await applyPlanConnectionLimits(A.id)
    expect((await onServer(slack)).rolconnlimit).toBe(allowance.connectionLimit)
    expect((await getDirectAccessStatus(A.id)).own?.limit).toBe(allowance.ownRoles)
  })

  it('reaches a login that was allowed schema changes before any of this, and drops what a deletion left', async () => {
    const { rw } = directAccessRoleNames(A.id)
    await cluster.rows(cluster.url('regional_admin', A.database), `REVOKE CREATE ON DATABASE "${A.database}" FROM ${rw}`)
    await cluster.rows(cluster.url('regional_admin', A.database), 'DELETE FROM backenly_meta.own_roles_settings')
    expect(await refusal(() => asRw(A, 'CREATE SCHEMA early'))).toMatchObject({ code: '42501' })
    const stray = `${ownRolePrefix(`p_${'0'.repeat(32)}`)}${'0'.repeat(12)}`
    await cluster.rows(cluster.url('regional_admin'), `CREATE ROLE ${stray} NOLOGIN`)

    expect(await reconcileOwnRoles()).toMatchObject({ synced: 1, dropped: 1 })
    await asRw(A, 'CREATE SCHEMA early; DROP SCHEMA early')
    expect(await onServer(stray)).toBeUndefined()
    expect(await reconcileOwnRoles()).toMatchObject({ synced: 0, dropped: 0 })

    // Or at once, when someone opens the page the refusal names.
    await cluster.rows(cluster.url('regional_admin', A.database), `REVOKE CREATE ON DATABASE "${A.database}" FROM ${rw}; DELETE FROM backenly_meta.own_roles_settings`)
    expect(await refusal(() => createRole(A, 'plugin_slack', slackPassword))).toMatchObject({ code: '55000', hint: expect.stringContaining('Open Connect → Postgres') })
    expect((await getDirectAccessStatus(A.id)).own).toMatchObject({ limit: allowance.ownRoles })
    expect(await createRole(A, 'plugin_slack', slackPassword)).toBe(slack)
    await asRw(A, 'CREATE SCHEMA early; DROP SCHEMA early')
  })

  it('is brought up to date by several syncs at the same moment, which write only what is missing', async () => {
    const clients = await Promise.all(Array.from({ length: 8 }, async () => {
      const client = new Client({ connectionString: cluster.url('backenly_app', A.database) })
      await client.connect()
      sessions.push(client)
      return client
    }))
    const several = async () => {
      for (let round = 0; round < 5; round++) await Promise.all(clients.map((c) => c.query('SELECT public.backenly_own_roles_sync($1)', [A.rw])))
    }
    const written = async () =>
      (await asSuperuser<{ by: string }>(
        `SELECT string_agg(w.x, ' ' ORDER BY w.x) AS by FROM (
           SELECT oid || ':' || xmin AS x FROM pg_namespace WHERE nspname = 'backenly'
           UNION ALL SELECT oid || ':' || xmin FROM pg_proc WHERE pronamespace = 'backenly'::regnamespace
           UNION ALL SELECT oid || ':' || xmin FROM pg_class WHERE oid = 'backenly.roles'::regclass) w`,
        [], A.database))[0].by
    const before = await written()
    await several()
    expect(await written()).toBe(before)

    // And from nothing.
    await cluster.rows(cluster.url('regional_admin', A.database), `REVOKE ALL ON SCHEMA backenly FROM ${A.rw}; REVOKE ALL ON ALL FUNCTIONS IN SCHEMA backenly FROM ${A.rw}; REVOKE ALL ON backenly.roles FROM ${A.rw}; REVOKE CREATE ON DATABASE "${A.database}" FROM ${A.rw}`)
    expect(await refusal(() => asRw(A, 'SELECT * FROM backenly.roles'))).toMatchObject({ code: '42501' })
    await several()
    await asRw(A, 'SELECT * FROM backenly.roles; CREATE SCHEMA several; DROP SCHEMA several')
    expect(await createRole(A, 'plugin_slack', slackPassword)).toBe(slack)
  })

  // ── Backed up ─────────────────────────────────────────────────────────────

  it('snapshots them beside the project’s schema, as a file the project’s login can run again, owners and grants included', async () => {
    await as(A, slack, slackPassword, `TRUNCATE events; INSERT INTO events (body) VALUES ('in the snapshot')`)
    await asRw(A, 'CREATE SCHEMA "Odd ""name"""; CREATE SCHEMA sorted; CREATE SCHEMA stats_only')
    // What a role made in a schema that is not its own, where it may make more and where it no longer may.
    await asRw(A, `GRANT USAGE, CREATE ON SCHEMA reports, "Odd ""name""", sorted, stats_only TO ${slack}`)
    await as(A, slack, slackPassword, `CREATE TABLE reports.guest (id int); CREATE TYPE reports.mood AS ENUM ('ok'); CREATE FUNCTION reports.mine() RETURNS int LANGUAGE sql AS 'SELECT 1'; CREATE TABLE "Odd ""name""".guest (id int)`)
    // Where all it made is a collation, or statistics.
    await as(A, slack, slackPassword, `CREATE COLLATION sorted.plain FROM "C"; CREATE STATISTICS stats_only.guessed ON (id + 1) FROM reports.guest`)
    await asRw(A, `REVOKE CREATE ON SCHEMA "Odd ""name""" FROM ${slack}`)
    expect(await backupWorkspace(A.id)).toMatchObject({ success: true })
    const listed = await listBackups(A.id)
    const own = listed.find((b) => 'ownSchemas' in b) as { id: string; status: string; ownSchemas: string[] }
    expect(own).toMatchObject({ status: 'completed', ownSchemas: ['Odd "name"', 'plugin_slack', 'reports', 'sorted', 'stats_only'] })
    expect(listed.filter((b) => !('ownSchemas' in b))).toHaveLength(1)

    // It is run by the project, not restored over its schema here.
    expect(await restoreWorkspace(A.id, own.id)).toMatchObject({ success: false, error: expect.stringContaining('Download it and run it with psql') })
    expect(await requestRestore(A.id, own.id)).toMatchObject({ kind: 'done', result: { success: false } })

    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'own-snapshot-')), 'own.sql')
    const snapshot = await resolveSnapshotFile(A.id, own.id)
    const chunks: Buffer[] = []
    for await (const chunk of (await snapshot!.open()).pipe(zlib.createGunzip())) chunks.push(chunk as Buffer)
    fs.writeFileSync(file, Buffer.concat(chunks))
    // It names no policy of the project's schema, so it brings none of what those call.
    expect(Buffer.concat(chunks).toString('utf8')).not.toMatch(/auth\.uid|own: \[/)
    await asRw(A, 'DROP SCHEMA plugin_slack CASCADE; DROP SCHEMA reports CASCADE; DROP SCHEMA "Odd ""name""" CASCADE; DROP SCHEMA sorted, stats_only CASCADE')
    const run = cluster.psqlFile(cluster.urlFor(A.rw, A.rwPassword, A.database), file)
    expect(run).toMatchObject({ status: 0 })
    expect(await as(A, slack, slackPassword, 'SELECT body FROM events')).toEqual([{ body: 'in the snapshot' }])
    expect(await asRw(A, `SELECT pg_get_userbyid(relowner)::text AS owner FROM pg_class WHERE oid = 'plugin_slack.events'::regclass`)).toEqual([{ owner: slack }])
    expect(
      await asRw(A, `SELECT pg_get_userbyid(c.relowner)::text AS a_table, pg_get_userbyid(o.relowner)::text AS another, pg_get_userbyid(p.proowner)::text AS a_function, pg_get_userbyid(t.typowner)::text AS a_type
                        FROM pg_class c, pg_class o, pg_proc p, pg_type t
                       WHERE c.oid = 'reports.guest'::regclass AND o.oid = '"Odd ""name""".guest'::regclass AND p.oid = 'reports.mine()'::regprocedure AND t.oid = 'reports.mood'::regtype`),
    ).toEqual([{ a_table: slack, another: slack, a_function: slack, a_type: slack }])
    expect(
      await asRw(A, `SELECT pg_get_userbyid(c.collowner)::text AS a_collation, pg_get_userbyid(s.stxowner)::text AS statistics
                        FROM pg_collation c, pg_statistic_ext s
                       WHERE c.oid = 'sorted.plain'::regcollation AND s.stxname = 'guessed' AND s.stxnamespace = 'stats_only'::regnamespace`),
    ).toEqual([{ a_collation: slack, statistics: slack }])
    expect(await asRw(A, `SELECT has_schema_privilege($1, 'reports', 'CREATE') AS may, has_schema_privilege($1, 'Odd "name"', 'CREATE') AS may_not`, [slack])).toEqual([{ may: true, may_not: false }])
    await asRw(A, `DROP TABLE reports.guest, "Odd ""name""".guest; DROP FUNCTION reports.mine(); DROP TYPE reports.mood; DROP SCHEMA sorted, stats_only CASCADE; REVOKE ALL ON SCHEMA reports, "Odd ""name""" FROM ${slack}`)
    fs.rmSync(path.dirname(file), { recursive: true, force: true })
  })

  it('puts them in the dump command of the login that reads them', async () => {
    const readOnly = await provisionDirectAccess(A.id, 'READ_ONLY')
    const { credentials } = await getDirectAccessStatus(A.id)
    const command = (mode: string) => credentials.find((c) => c.mode === mode)!.pgDumpCommand
    expect(command('READ_ONLY')).toContain(`--schema="${A.schema}"`)
    expect(command('READ_ONLY')).not.toMatch(/plugin_slack|reports|Odd/)

    // As a shell runs it, on this server in place of the pooler.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-dump-'))
    const typed = command('READ_WRITE').replace(/^pg_dump "[^"]*"/, `pg_dump "${cluster.urlFor(A.rw, A.rwPassword, A.database)}"`)
    expect(typed).not.toBe(command('READ_WRITE'))
    execFileSync('bash', ['-c', typed], { cwd: dir, stdio: 'pipe' })
    const dumped = fs.readFileSync(path.join(dir, 'backup.sql'), 'utf8')
    for (const made of ['CREATE SCHEMA plugin_slack;', 'CREATE TABLE plugin_slack.events', 'CREATE SCHEMA reports;', 'CREATE SCHEMA "Odd ""name""";', `CREATE TABLE "${A.schema}".orders`]) expect(dumped).toContain(made)
    fs.rmSync(dir, { recursive: true, force: true })
    await revokeDirectAccess(A.id, 'READ_ONLY')
    expect(readOnly.pgDumpCommand).not.toMatch(/plugin_slack|reports|Odd/)
  })

  it('exports them with the project’s schema, as one file any PostgreSQL takes', async () => {
    expect(await ownSchemasToDump(A.id, 'backenly_backup')).toEqual({ schemas: ['Odd "name"', 'plugin_slack', 'reports'], held: [], unreadable: [] })
    mockExportOf = A.id
    const res = (await exportDatabase(new NextRequest(`http://localhost/api/projects/${A.id}/export/database?mode=full`))) as Response
    const text = await res.text()
    expect({ status: res.status, said: res.status === 200 ? null : text }).toEqual({ status: 200, said: null })
    expect(text).toContain('-- Your own schemas: "Odd \\"name\\"", "plugin_slack", "reports"\n')
    expect(text).not.toContain('NOT in this file')
    expect(text.trimEnd().endsWith(EXPORT_COMPLETE_LINE)).toBe(true)

    // Somewhere with none of these roles' grants and nothing of Backenly's.
    const elsewhere = 'exported_to'
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'own-export-')), 'export.sql')
    fs.writeFileSync(file, text)
    await asSuperuser(`CREATE DATABASE ${elsewhere}`)
    expect(cluster.psqlFile(cluster.url('postgres', elsewhere), file)).toMatchObject({ status: 0 })
    const rowsOf = (table: string, database: string) => asSuperuser<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`, [], database)
    for (const table of ['plugin_slack.events', 'reports.daily', `"${A.schema}".orders`]) {
      expect([table, await rowsOf(table, elsewhere)]).toEqual([table, await rowsOf(table, A.database)])
    }
    expect(await asSuperuser(`SELECT body FROM plugin_slack.events`, [], elsewhere)).toEqual([{ body: 'in the snapshot' }])
    expect(await asSuperuser(`SELECT to_regnamespace('"Odd ""name"""') IS NOT NULL AS there`, [], elsewhere)).toEqual([{ there: true }])
    fs.rmSync(path.dirname(file), { recursive: true, force: true })
  })

  it('never leaves out one that a session holds without saying so: the export is refused, and the snapshot of it failed', async () => {
    await as(A, slack, slackPassword, 'CREATE TABLE held (a int)')
    const open = await session(slack, slackPassword, A.database)
    await open.query('BEGIN; ALTER TABLE held ADD COLUMN b int')
    // Also one whose tables were all readable before: pg_dump would wait at it, and then take none.
    const alsoOpen = await session(A.rw, A.rwPassword, A.database)
    await alsoOpen.query('BEGIN; LOCK TABLE reports.daily IN ACCESS EXCLUSIVE MODE')

    mockExportOf = A.id
    const res = (await exportDatabase(new NextRequest(`http://localhost/api/projects/${A.id}/export/database?mode=full`))) as Response
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 503, body: { code: 'OWN_SCHEMAS_BUSY', error: expect.stringContaining('changing a table in plugin_slack, reports') } })

    const earlier = new Set((await listBackups(A.id)).map((b) => b.id))
    expect(await backupWorkspace(A.id)).toMatchObject({ success: true })
    const taken = (await listBackups(A.id)).filter((b) => !earlier.has(b.id)) as Array<{ status: string; error: string | null; ownSchemas?: string[] }>
    expect(taken.map((b) => ({ of: b.ownSchemas ?? 'the project', status: b.status })).sort((x, y) => String(x.of).localeCompare(String(y.of)))).toEqual([
      { of: ['Odd "name"'], status: 'completed' },
      { of: ['plugin_slack', 'reports'], status: 'failed' },
      { of: 'the project', status: 'completed' },
    ])
    expect(taken.find((b) => b.status === 'failed')?.error).toContain('plugin_slack')
    await open.query('ROLLBACK')
    await alsoOpen.query('ROLLBACK')
    // A lock that passes is waited for.
    await alsoOpen.query('BEGIN; LOCK TABLE reports.daily IN ACCESS EXCLUSIVE MODE')
    setTimeout(() => void alsoOpen.query('COMMIT').catch(() => {}), 1_500)
    expect(await ownSchemasToDump(A.id, 'backenly_backup')).toEqual({ schemas: ['Odd "name"', 'plugin_slack', 'reports'], held: [], unreadable: [] })
    // pg_dump waits at a sequence or a view with no limit, so those count as a table does.
    await asRw(A, 'CREATE SEQUENCE reports.counter; CREATE VIEW reports.seen AS SELECT 1 AS one')
    expect((await ownSchemasToDump(A.id, 'backenly_backup')).held).toEqual([])
    for (const lock of ['ALTER SEQUENCE reports.counter RENAME TO counted', 'LOCK TABLE reports.seen IN ACCESS EXCLUSIVE MODE']) {
      await alsoOpen.query(`BEGIN; ${lock}`)
      expect({ lock, held: (await ownSchemasToDump(A.id, 'backenly_backup')).held }).toEqual({ lock, held: ['reports'] })
      await alsoOpen.query('ROLLBACK')
    }
    await asRw(A, 'DROP SEQUENCE reports.counter; DROP VIEW reports.seen')
    await as(A, slack, slackPassword, 'DROP TABLE held')
  })

  it('never leaves them all out without saying so either: with no role that reads them, or with no answer', async () => {
    const failed = async () => {
      const earlier = new Set((await listBackups(A.id)).map((b) => b.id))
      expect(await backupWorkspace(A.id)).toMatchObject({ success: true })
      const taken = (await listBackups(A.id)).filter((b) => !earlier.has(b.id)) as Array<{ status: string; error: string | null; ownSchemas?: string[] }>
      return taken.filter((b) => b.ownSchemas).map((b) => ({ of: b.ownSchemas, status: b.status, error: b.error }))
    }
    const all = ['Odd "name"', 'plugin_slack', 'reports']
    const admin = cluster.url('postgres', A.database)

    // A server without the backup role, whose dumps run as the application.
    await asSuperuser(`ALTER DATABASE "${A.database}" SET backenly.backup_role = 'nobody_here'`)
    process.env.DATA_BACKUP_DATABASE_URL = cluster.url('backenly_app')
    await disconnectRegionalClients()
    try {
      expect(await failed()).toEqual([{ of: all, status: 'failed', error: expect.stringContaining('no backup role that can read them') }])
    } finally {
      await asSuperuser(`ALTER DATABASE "${A.database}" RESET backenly.backup_role`)
      process.env.DATA_BACKUP_DATABASE_URL = cluster.url('backenly_backup')
      await disconnectRegionalClients()
    }

    // It cannot be asked what may be dumped; then not even what there is, and the last snapshot says.
    const away: string[] = []
    const rename = async (name: string) => {
      await cluster.rows(admin, `ALTER FUNCTION public.${name}() RENAME TO ${name}_away`)
      away.push(name)
    }
    try {
      for (const name of ['backenly_own_schemas_readable', 'backenly_own_schemas']) {
        await rename(name)
        expect({ name, rows: await failed() }).toEqual({ name, rows: [{ of: all, status: 'failed', error: expect.stringContaining('could not be asked for them') }] })
      }
    } finally {
      for (const name of away) await cluster.rows(admin, `ALTER FUNCTION public.${name}_away() RENAME TO ${name}`)
    }
    expect(await failed()).toEqual([{ of: all, status: 'completed', error: null }])
  })

  it('keeps each project’s newest two of them, apart from the project schema’s, until none are taken any more', async () => {
    const old = (days: number) => new Date(Date.now() - days * 86_400_000)
    const row = (schemaName: string, createdAt: Date) =>
      prisma.workspaceBackup.create({ data: { projectId: B.id, filename: 'x.sql.gz', filePath: '', sizeBytes: BigInt(1), schemaName, status: 'completed', createdAt } as any, select: { id: true } })
    const left = async () => (await prisma.workspaceBackup.findMany({ where: { projectId: B.id }, select: { schemaName: true } })).map((r) => r.schemaName.slice(0, 4)).sort()
    for (const days of [1, 9, 10]) await row(B.schema, old(days))
    for (const days of [2, 9, 10]) await row('own: ["plugin_slack"]', old(days))
    await pruneOldBackups({ onlyProjectIds: new Set([B.id]) })
    expect(await left()).toEqual(['own:', 'own:', 'work', 'work'])
    // No snapshot of them in the last week: the project has none left to take.
    await prisma.workspaceBackup.updateMany({ where: { projectId: B.id, schemaName: { startsWith: 'own:' } }, data: { createdAt: old(12) } })
    await pruneOldBackups({ onlyProjectIds: new Set([B.id]) })
    expect(await left()).toEqual(['work', 'work'])
    await prisma.workspaceBackup.deleteMany({ where: { projectId: B.id } })
  })

  it('keeps what a role was granted on the project’s schema when that schema is restored', async () => {
    await asRw(A, `GRANT UPDATE (note) ON "${A.schema}".orders TO ${slack}; UPDATE "${A.schema}".orders SET note = 'after'`)
    expect(await restoreWorkspace(A.id)).toMatchObject({ success: true })
    expect(await as(A, slack, slackPassword, `SELECT note FROM "${A.schema}".orders WHERE total = 10`)).toEqual([{ note: 'first' }])
    await as(A, slack, slackPassword, `UPDATE "${A.schema}".orders SET note = 'by the plugin' WHERE total = 10`)
    expect(await refusal(() => as(A, slack, slackPassword, `UPDATE "${A.schema}".orders SET total = 0`))).toMatchObject({ code: '42501' })
  })

  it('restores the project’s schema under the foreign keys of its own schemas, and refuses to under anything else of theirs', async () => {
    const main = `"${A.schema}"`
    await asRw(A, `CREATE TABLE plugin_slack.notes (order_id int CONSTRAINT "of an order" REFERENCES ${main}.orders ON DELETE CASCADE); INSERT INTO plugin_slack.notes VALUES (1), (2)`)
    // One names an order the snapshot does not have.
    await asRw(A, `INSERT INTO ${main}.orders (id, total) VALUES (50, 1); INSERT INTO plugin_slack.notes VALUES (50)`)
    await asRw(A, `CREATE VIEW reports.totals AS SELECT total FROM ${main}.orders`)
    // PostgreSQL takes no unchecked key on a partitioned table, so that one cannot follow.
    await asRw(A, `CREATE TABLE plugin_slack.parted (order_id int REFERENCES ${main}.orders, at date) PARTITION BY RANGE (at); CREATE TABLE plugin_slack.parted_2026 PARTITION OF plugin_slack.parted FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')`)
    const table = async () => (await asRw<{ oid: number }>(A, `SELECT '${main}.orders'::regclass::oid AS oid`))[0].oid
    const before = await table()
    const refused = await restoreWorkspace(A.id)
    expect(refused).toMatchObject({ success: false, error: expect.stringContaining('view reports.totals') })
    expect(refused.error).toContain('on table plugin_slack.parted reads table orders')
    expect(refused.error).not.toMatch(/of an order|parted_2026/)
    expect(await table()).toBe(before)

    await asRw(A, 'DROP VIEW reports.totals; DROP TABLE plugin_slack.parted')
    expect(await restoreWorkspace(A.id)).toMatchObject({ success: true })
    expect(await table()).not.toBe(before)
    // The key is the restored table's: what it has is taken, what it has not is refused, and a delete there reaches it.
    await asRw(A, `INSERT INTO ${main}.orders (id, total) VALUES (99, 1); INSERT INTO plugin_slack.notes VALUES (99)`)
    expect(await refusal(() => asRw(A, 'INSERT INTO plugin_slack.notes VALUES (100)'))).toMatchObject({ code: '23503' })
    await asRw(A, `DELETE FROM ${main}.orders WHERE id IN (1, 99)`)
    expect(await asRw(A, 'SELECT order_id FROM plugin_slack.notes ORDER BY 1')).toEqual([{ order_id: 2 }, { order_id: 50 }])
    // Nothing of the schema it replaced is left, to be counted as the project's.
    expect(await asRw(A, `SELECT nspname::text AS name FROM pg_namespace WHERE nspname LIKE 'workspace\\_%'`)).toEqual([{ name: A.schema }])

    // One that cannot follow stops the restore whole.
    await asRw(A, `ALTER TABLE ${main}.orders ADD COLUMN code int UNIQUE; ALTER TABLE plugin_slack.notes ADD COLUMN code int CONSTRAINT by_code REFERENCES ${main}.orders (code)`)
    const now = await table()
    expect(await restoreWorkspace(A.id)).toMatchObject({ success: false, error: expect.stringContaining('by_code') })
    expect(await table()).toBe(now)
    await asRw(A, 'DROP TABLE plugin_slack.notes')
  })

  it('undoes a restore that something of theirs got in the way of after it began', async () => {
    const main = `"${A.schema}"`
    const table = async () => (await asRw<{ oid: number }>(A, `SELECT '${main}.orders'::regclass::oid AS oid`))[0].oid
    const before = await table()
    for (const [what, make, drop] of [
      ['view reports.late', `CREATE VIEW reports.late AS SELECT total FROM ${main}.orders`, 'DROP VIEW reports.late'],
      ['policy late on table reports.daily', `CREATE POLICY late ON reports.daily USING (EXISTS (SELECT 1 FROM ${main}.orders))`, 'DROP POLICY late ON reports.daily'],
      ['column at of table reports.typed', `CREATE TABLE reports.typed (at ${main}.orders)`, 'DROP TABLE reports.typed'],
    ]) {
      // Keeps the restore at its first step, once it has looked for such things.
      const gate = new Client({ connectionString: cluster.url('backenly_app', A.database) })
      await gate.connect()
      await gate.query(`BEGIN; GRANT USAGE ON SCHEMA ${main} TO backenly_backup; REVOKE USAGE ON SCHEMA ${main} FROM backenly_backup`)
      const restoring = restoreWorkspace(A.id)
      const waits = `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND application_name = 'psql' AND wait_event_type = 'Lock'`
      for (let i = 0; i < 400 && (await asSuperuser<{ n: number }>(waits, [A.database]))[0].n === 0; i++) await new Promise((r) => setTimeout(r, 50))
      await asRw(A, make)
      await gate.query('ROLLBACK')
      await gate.end()
      expect(await restoring).toEqual({ success: false, error: `The restored tables cannot take over from those that ${what} uses. Drop it, restore, then make it again. Nothing was changed.` })
      expect(await table()).toBe(before)
      await asRw(A, drop)
    }
    expect(await restoreWorkspace(A.id)).toMatchObject({ success: true })
  })

  it('restores a snapshot taken before a role its policies name was removed', async () => {
    const main = `"${A.schema}"`
    const passing = await createRole(A, 'passing', null)
    await asRw(A, `CREATE TABLE ${main}.guarded (id int); ALTER TABLE ${main}.guarded ENABLE ROW LEVEL SECURITY; CREATE POLICY theirs ON ${main}.guarded TO ${passing} USING (id > 0); CREATE POLICY shared ON ${main}.guarded TO ${passing}, ${slack} USING (id > 0)`)
    expect(await backupWorkspace(A.id)).toMatchObject({ success: true })
    expect(await asRw(A, `SELECT backenly.drop_role('passing') AS dropped`)).toEqual([{ dropped: true }])
    expect(await restoreWorkspace(A.id)).toMatchObject({ success: true })
    expect(await asRw(A, `SELECT policyname::text AS name, roles::text[] AS roles FROM pg_policies WHERE tablename = 'guarded' AND policyname NOT LIKE 'bkn%'`)).toEqual([{ name: 'shared', roles: [slack] }])
    await asRw(A, `DROP TABLE ${main}.guarded`)
  })

  // ── Refused again, revoked, deleted ───────────────────────────────────────

  it('leaves the login rows only, everywhere, when schema changes are refused again, and the roles as they were', async () => {
    await setSchemaChanges(A.id, false)
    for (const sql of ['CREATE SCHEMA again', 'CREATE TABLE reports.more (a int)', `SET ROLE ${slack}`, `SELECT backenly.create_role('again')`]) {
      expect({ sql, refusal: await refusal(() => asRw(A, sql)) }).toEqual({ sql, refusal: expect.objectContaining({ code: '42501' }) })
    }
    expect(await cluster.rows(cluster.url('regional_admin', A.database), 'SELECT public.backenly_direct_schema_change_holds($1) AS holds', [A.rw])).toEqual([{ holds: [] }])
    await asRw(A, `INSERT INTO reports.daily VALUES ('2026-12-17', 5); INSERT INTO plugin_slack.events (body) VALUES ('by the login')`)
    await as(A, slack, slackPassword, `INSERT INTO events (body) VALUES ('by the plugin')`)
    expect(await asRw(A, 'SELECT count(*)::int AS n FROM plugin_slack.events')).toEqual([{ n: 3 }])
    expect((await getDirectAccessStatus(A.id)).own?.roles.map((r) => r.name)).toContain('plugin_slack')
    // Each sync gives it what is new, and writes nothing on a table it already has: a plugin may be migrating that one.
    const written = async () => (await asSuperuser<{ by: string }>(`SELECT xmin::text AS by FROM pg_class WHERE oid = 'plugin_slack.events'::regclass`, [], A.database))[0].by
    const before = await written()
    await as(A, slack, slackPassword, 'CREATE SEQUENCE later_ids')
    await syncDirectAccessGrants(A.id)
    expect(await asRw(A, `SELECT nextval('plugin_slack.later_ids')::int AS id`)).toEqual([{ id: 1 }])
    expect(await written()).toBe(before)
    await as(A, slack, slackPassword, 'CREATE TABLE later (a int)')
    await syncDirectAccessGrants(A.id)
    await asRw(A, 'INSERT INTO plugin_slack.later VALUES (1)')
    // A plugin that keeps a transaction open on a new table holds up that table, and nothing Backenly does for the project.
    await as(A, slack, slackPassword, 'CREATE TABLE held (a int)')
    const open = await session(slack, slackPassword, A.database)
    await open.query('BEGIN; ALTER TABLE held ADD COLUMN b int')
    const reads = async () => (await asRw<{ may: boolean }>(A, `SELECT has_table_privilege('plugin_slack.held', 'SELECT') AS may`))[0].may
    expect(await within(20_000, syncDirectAccessGrants(A.id))).toBe('done')
    expect(await reads()).toBe(false)
    await open.query('ROLLBACK')
    await syncDirectAccessGrants(A.id)
    expect(await reads()).toBe(true)
    await as(A, slack, slackPassword, 'DROP TABLE later; DROP TABLE held; DROP SEQUENCE later_ids')
    await setSchemaChanges(A.id, true)
    await asRw(A, 'CREATE TABLE reports.more (a int); ALTER TABLE plugin_slack.events ADD COLUMN at timestamptz')
  })

  it('outlive the read-write login, and the next one manages them', async () => {
    await revokeDirectAccess(A.id, 'READ_WRITE')
    expect(await signsIn(A, slack, slackPassword)).toBe(true)
    // With no login of Backenly's left, the database is still listed for the pooler.
    expect(await cluster.rows(cluster.url('backenly_pooler_auth', 'backenly_pooler'), 'SELECT pool_size FROM backenly_pooler.databases() WHERE database = $1', [A.database])).toEqual([{ pool_size: allowance.connectionLimit }])
    const again = await provisionDirectAccess(A.id, 'READ_WRITE')
    A.rwPassword = again.password as string
    await setSchemaChanges(A.id, true)
    await asRw(A, `ALTER TABLE reports.daily ADD COLUMN note text; SET ROLE ${slack}; ALTER TABLE plugin_slack.events DROP COLUMN at; RESET ROLE`)
    expect(await createRole(A, 'plugin_slack', slackPassword)).toBe(slack)
  })

  it('verifies as the procedure declares it', async () => {
    for (const p of [A, B]) {
      const run = cluster.psqlFile(cluster.url('regional_admin', p.database), 'tools/managed-db/regional/sql/verify-project-db.sql', { allow_missing_extensions: 'true' })
      expect(run).toMatchObject({ status: 0 })
    }
    expect(cluster.psqlFile(cluster.url('regional_admin', 'backenly_pooler'), 'tools/managed-db/regional/sql/verify-pooler.sql')).toMatchObject({ status: 0 })
  })

  it('go with the project, however little of the deletion got done the first time', async () => {
    const roles = await ownRoleNames(databaseClient(HOME_REGION, B.database, B.id), B.database)
    expect(roles.length).toBeGreaterThan(1)
    await deleteProjectCompletely(B.id)
    expect(await asSuperuser('SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY($1)', [[...roles, B.rw]])).toEqual([{ n: 0 }])
    expect(await asSuperuser('SELECT count(*)::int AS n FROM pg_database WHERE datname = $1', [B.database])).toEqual([{ n: 0 }])
    expect(await signsIn(A, slack, slackPassword)).toBe(true)
  })

  // ── A self-hosted deployment ──────────────────────────────────────────────

  it('works on a self-hosted database: no pooler, its remote-access group joined without its read policy, and gone with the project', async () => {
    const database = 'self_hosted'
    const id = randomUUID()
    const schema = `workspace_${id}`
    const { rw, owner } = directAccessRoleNames(id)
    const secret = password()
    await asSuperuser(`CREATE DATABASE ${database}`)
    const own = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asSuperuser<T>(sql, params, database)
    // The PostgREST install defines it, before any of these.
    await own(`CREATE FUNCTION public.backenly_app_role() RETURNS text LANGUAGE sql AS $$ SELECT 'backenly_app'::text $$`)
    for (const file of ['scripts/sql/schema-drift-events.sql', 'scripts/sql/dedicated-database.sql', 'scripts/setup-direct-access.sql', 'scripts/sql/own-roles.sql', 'scripts/sql/own-roles.sql']) {
      expect({ file, ...cluster.psqlFile(cluster.url('postgres', database), file) }).toMatchObject({ file, status: 0 })
    }
    await own(`CREATE SCHEMA "${schema}"`)
    await own(`CREATE TABLE "${schema}".secrets (body text); ALTER TABLE "${schema}".secrets ENABLE ROW LEVEL SECURITY; INSERT INTO "${schema}".secrets VALUES ('a row')`)
    await own('SELECT public.backenly_direct_create_role($1, $2, $3, $4)', [rw, scramSha256Verifier(secret), schema, 'READ_WRITE'])
    await own('SELECT public.backenly_own_roles_configure(NULL, 20, 500)')
    await own('SELECT public.backenly_direct_set_schema_changes($1, true)', [rw])
    await own('SELECT public.backenly_direct_sync_schema($1, NULL, $2, $3)', [schema, rw, owner])

    const asLogin = <T = Record<string, unknown>>(login: string, pass: string, sql: string) => cluster.rows<T>(cluster.urlFor(login, pass, database), sql)
    const pluginPassword = password()
    const [{ role }] = await asLogin<{ role: string }>(rw, secret, `SELECT backenly.create_role('plugin', '${pluginPassword}', 'plugin') AS role`)
    await asLogin(role, pluginPassword, 'CREATE TABLE t (a int)')
    // pg_hba admits members of the group from outside; being one shows it no row.
    expect(await own(`SELECT pg_has_role($1, 'backenly_external', 'MEMBER') AS member, pg_has_role($1, 'backenly_external', 'USAGE') AS inherits`, [role])).toEqual([{ member: true, inherits: false }])
    await asLogin(rw, secret, `GRANT USAGE ON SCHEMA "${schema}" TO ${role}; GRANT SELECT ON "${schema}".secrets TO ${role}`)
    expect(await asLogin(role, pluginPassword, `SELECT count(*)::int AS n FROM "${schema}".secrets`)).toEqual([{ n: 0 }])

    expect(await own('SELECT public.backenly_own_remove_all() AS n')).toEqual([{ n: 1 }])
    expect(await own(`SELECT to_regnamespace('plugin') AS schema, (SELECT count(*)::int FROM pg_roles WHERE rolname = $1) AS roles`, [role])).toEqual([{ schema: null, roles: 0 }])
    // A project's own database is dropped whole, so there it refuses.
    expect(await refusal(() => cluster.rows(cluster.url('backenly_app', A.database), 'SELECT public.backenly_own_remove_all()'))).toMatchObject({ message: expect.stringContaining('dropped whole') })
  })

  it('gives nothing on a database that has not been told of it, and leaves the rest of a sync as it was', async () => {
    // As before this file was installed there: the sync finds no helper and goes on.
    await cluster.rows(cluster.url('postgres', A.database), 'ALTER FUNCTION public.backenly_own_roles_sync(text) RENAME TO backenly_own_roles_sync_away')
    try {
      await syncDirectAccessGrants(A.id)
      expect((await getDirectAccessStatus(A.id)).own).toBeNull()
      expect((await measureProjectDbSize(A.id)).onDiskBytes).toBeGreaterThan(BigInt(0))
      expect(await signsIn(A, A.rw, A.rwPassword)).toBe(true)
    } finally {
      await cluster.rows(cluster.url('postgres', A.database), 'ALTER FUNCTION public.backenly_own_roles_sync_away(text) RENAME TO backenly_own_roles_sync')
    }
    // Or has only the half of it a dump of schema public carries.
    await cluster.rows(cluster.url('postgres', A.database), 'ALTER TABLE backenly_meta.own_roles RENAME TO own_roles_away')
    try {
      expect((await getDirectAccessStatus(A.id)).own).toBeNull()
      expect((await measureProjectDbSize(A.id)).onDiskBytes).toBeGreaterThan(BigInt(0))
      expect(await ownSchemasToDump(A.id, 'backenly_backup')).toEqual({ schemas: [], held: [], unreadable: [] })
    } finally {
      await cluster.rows(cluster.url('postgres', A.database), 'ALTER TABLE backenly_meta.own_roles_away RENAME TO own_roles')
    }
  })
})

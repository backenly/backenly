/**
 * A REGION'S DATABASE INSTANCE, THROWN AWAY AFTERWARDS
 * ====================================================
 * A PostgreSQL 16 cluster of its own (initdb), taken through the regional
 * procedure itself (tools/managed-db/regional/bootstrap.sh) by an administrator
 * that is not a superuser, like the RDS master: the region's database, the
 * connection pooler's, and the template each project's own database is cloned
 * from. A cluster of its own because roles are cluster-wide and the procedure
 * makes backenly_app and the rest by their real names.
 *
 * tests/integration/regional-bootstrap.spec.ts is the suite about the procedure
 * and says what stock PostgreSQL cannot do that RDS can: create an event trigger
 * as anyone but a superuser. So the administrator's first run makes the roles
 * and stops there, and it holds SUPERUSER only for the runs that finish it.
 */

import { execFileSync, spawnSync } from 'child_process'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { Client } from 'pg'

import { generatePassword, scramSha256Verifier } from '@/tools/managed-db/regional/scram'

const ROOT = process.cwd()
const ADMIN = 'regional_admin'
const REGIONAL_DB = 'backenly_regional'
const suffix = process.platform === 'win32' ? '.exe' : ''

/** The PostgreSQL 16 binaries: PG_BINDIR, else the pg_config on PATH. Empty where there are none. */
export function postgresBinaries(): string {
  let dir = process.env.PG_BINDIR ?? ''
  if (!dir) {
    try {
      dir = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim()
    } catch {
      return ''
    }
  }
  return ['initdb', 'pg_ctl', 'psql', 'pg_dump'].every((tool) => fs.existsSync(path.join(dir, `${tool}${suffix}`))) ? dir : ''
}

export interface RegionalCluster {
  bin: string
  /** A connection string for one of the platform's roles, the administrator or the superuser. */
  url: (role: Role, database?: string) => string
  /** For any other login, with its password. */
  urlFor: (login: string, password: string, database: string) => string
  rows: <T = Record<string, unknown>>(connection: string, sql: string, params?: unknown[]) => Promise<T[]>
  /** A repository SQL file, run by psql, with any variables set. */
  psqlFile: (connection: string, file: string, variables?: Record<string, string>) => { status: number; output: string }
  stop: () => void
}

export type Role = 'postgres' | 'regional_admin' | 'backenly_app' | 'backenly_backup' | 'backenly_dbcreator' | 'backenly_pooler_auth'

const VARIABLE: Record<string, string> = {
  backenly_app: 'BACKENLY_APP_VERIFIER',
  backenly_backup: 'BACKENLY_BACKUP_VERIFIER',
  backenly_authenticator: 'BACKENLY_AUTHENTICATOR_VERIFIER',
  backenly_dbcreator: 'BACKENLY_DBCREATOR_VERIFIER',
  backenly_pooler_auth: 'BACKENLY_POOLER_AUTH_VERIFIER',
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))))
    })
  })
}

export async function startRegionalCluster(bin: string): Promise<RegionalCluster> {
  const exe = (name: string) => path.join(bin, `${name}${suffix}`)
  const version = execFileSync(exe('initdb'), ['--version'], { encoding: 'utf8' })
  if (!/\(PostgreSQL\) 16\./.test(version)) throw new Error(`The regional procedure needs PostgreSQL 16; initdb is ${version.trim()}`)

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'regional-cluster-'))
  const data = path.join(work, 'data')
  const passwords = Object.fromEntries(['postgres', ADMIN, ...Object.keys(VARIABLE)].map((role) => [role, generatePassword()]))
  const port = await freePort()
  // stdio ignored: on Windows the server inherits pg_ctl's handles, and a pipe
  // it holds open would keep this call waiting for as long as it runs.
  const pgCtl = (args: string[]) => execFileSync(exe('pg_ctl'), ['-D', data, ...args], { stdio: 'ignore', timeout: 120_000 })

  const pwfile = path.join(work, 'superuser-password')
  fs.writeFileSync(pwfile, passwords.postgres)
  execFileSync(exe('initdb'), ['-D', data, '-U', 'postgres', `--pwfile=${pwfile}`, '--auth=scram-sha-256', '-E', 'UTF8', '--locale=C', '--no-sync'], {
    stdio: 'ignore',
    timeout: 120_000,
  })
  fs.appendFileSync(
    path.join(data, 'postgresql.conf'),
    ['', `port = ${port}`, `listen_addresses = '127.0.0.1'`, `unix_socket_directories = ''`, `shared_preload_libraries = 'pg_stat_statements'`, 'fsync = off', 'synchronous_commit = off', 'full_page_writes = off', ''].join('\n'),
  )
  pgCtl(['-l', path.join(work, 'server.log'), '-w', '-t', '60', 'start'])

  const urlFor = (login: string, password: string, database: string) => `postgresql://${login}:${password}@127.0.0.1:${port}/${database}`
  const url = (role: Role, database = REGIONAL_DB) => urlFor(role, passwords[role], database)
  const rows = async <T = Record<string, unknown>>(connection: string, sql: string, params: unknown[] = []): Promise<T[]> => {
    const client = new Client({ connectionString: connection })
    client.on('error', () => {})
    await client.connect()
    try {
      return (await client.query(sql, params)).rows as T[]
    } finally {
      await client.end().catch(() => {})
    }
  }
  const superuser = (sql: string) => rows(url('postgres', 'postgres'), sql)

  const stop = () => {
    try {
      pgCtl(['-m', 'fast', '-w', 'stop'])
    } finally {
      fs.rmSync(work, { recursive: true, force: true })
    }
  }

  try {
    await superuser(`CREATE ROLE ${ADMIN} LOGIN CREATEROLE CREATEDB BYPASSRLS PASSWORD '${passwords[ADMIN]}'`)
    await superuser(`GRANT pg_monitor TO ${ADMIN}`)
    for (const role of ['pg_read_all_stats', 'pg_signal_backend', 'pg_stat_scan_tables']) await superuser(`GRANT ${role} TO ${ADMIN} WITH ADMIN OPTION`)
    await superuser(`CREATE DATABASE ${REGIONAL_DB} OWNER ${ADMIN}`)
    const vector = (await rows(url('postgres'), `SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)).length > 0

    const bootstrap = (mode: 'apply' | 'template', env: Record<string, string> = {}) => {
      const inherited = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^(PG|BACKENLY_|BOOTSTRAP_|DATABASE_URL|DIRECT_URL)/i.test(key)),
      ) as Record<string, string>
      const pathKey = Object.keys(inherited).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
      inherited[pathKey] = `${bin}${path.delimiter}${inherited[pathKey] ?? ''}`
      const script = path.join(ROOT, 'tools/managed-db/regional/bootstrap.sh').replace(/\\/g, '/')
      const result = spawnSync('bash', ['-c', 'exec bash "$0" 2>&1', script], {
        encoding: 'utf8',
        env: {
          ...inherited,
          NODE_ENV: 'test',
          DATABASE_URL: url('regional_admin'),
          EXPECT_DATABASE: REGIONAL_DB,
          BOOTSTRAP_MODE: mode,
          ...(vector ? {} : { BOOTSTRAP_REHEARSAL: 'true' }),
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 240_000,
      })
      return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
    }
    const verifiers = Object.fromEntries(Object.entries(VARIABLE).map(([role, variable]) => [variable, scramSha256Verifier(passwords[role])]))
    const first = bootstrap('apply', verifiers)
    if (!first.output.includes('step roles: applied')) throw new Error(`the first run did not make the roles:\n${first.output}`)
    await superuser(`ALTER ROLE ${ADMIN} SUPERUSER`)
    for (const mode of ['apply', 'template'] as const) {
      const run = bootstrap(mode)
      if (run.status !== 0) throw new Error(`BOOTSTRAP_MODE=${mode} failed:\n${run.output.slice(-4000)}`)
    }
    await superuser(`ALTER ROLE ${ADMIN} NOSUPERUSER`)
  } catch (err) {
    stop()
    throw err
  }

  return {
    bin,
    url,
    urlFor,
    rows,
    psqlFile: (connection, file, variables = {}) => {
      const result = spawnSync(
        exe('psql'),
        ['-X', '-q', '-v', 'ON_ERROR_STOP=1', ...Object.entries(variables).flatMap(([name, value]) => ['-v', `${name}=${value}`]), '-d', connection, '-f', path.isAbsolute(file) ? file : path.join(ROOT, file)],
        { encoding: 'utf8', env: { ...process.env, PGCONNECT_TIMEOUT: '10' }, timeout: 120_000 },
      )
      return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
    },
    stop,
  }
}

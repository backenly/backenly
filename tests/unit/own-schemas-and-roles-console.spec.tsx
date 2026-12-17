/**
 * @jest-environment jsdom
 */

/**
 * A project's own schemas and roles, in the console (lib/services/own-roles.ts):
 *
 *   - Connect → Postgres lists them once schema changes are allowed over the
 *     read-write login, with the one call that makes a role with a login and a
 *     schema. Before that it says nothing of them;
 *   - an admin removes a role there, told first what it does and to whom: its
 *     connections end and its tables stay, and so does a role that owns any,
 *     listed and unable to connect;
 *   - refused again, the roles made meanwhile are still listed, because they
 *     still connect, and the call that would now be refused is not shown;
 *   - Database → Snapshots offers a snapshot of those schemas as a download,
 *     never as a restore: a restore replays the project's own schema only, and
 *     says that these are not changed;
 *   - the console, the docs and what an agent is told name only functions that
 *     scripts/sql/own-roles.sql makes.
 */

import fs from 'fs'
import { act, fireEvent, render, screen, within } from '@testing-library/react'

jest.mock('@cloud/control-plane', () => ({ CLOUD_CONTROL_PLANE: true }))
import { DirectDatabasePanel } from '@/components/connect/DirectDatabasePanel'
import { DatabaseSnapshots } from '@/components/database/DatabaseSnapshots'
import { forgetProjectReads } from '@/lib/api/projects'
import { clearProjectRoleCache } from '@/lib/hooks/useProjectRole'

const OWNER = { success: true, data: { id: 'p1', name: 'shop', region: null, role: 'OWNER', canWrite: true, canAdminister: true } }
const HOST = 'ap-south-1.db.backenly.com'
const DB = 'p_0123456789abcdef0123456789abcdef'
const SLACK = {
  name: 'plugin_slack',
  role: 'bkn_role_0123456789ab_ba9876543210',
  canLogIn: true,
  createdAt: '2026-12-16T08:00:00.000Z',
  connections: 1,
  schemas: ['plugin_slack'],
}
const READERS = { name: 'readers', role: 'bkn_role_0123456789ab_0f1e2d3c4b5a', canLogIn: false, createdAt: '2026-12-16T09:00:00.000Z', connections: 0, schemas: [] }
const OWN = { roles: [SLACK, READERS], schemas: [{ name: 'plugin_slack', tables: 3, bytes: 24576 }, { name: 'reports', tables: 1, bytes: 8192 }], limit: 100 }

const status = (schemaChanges: 'allowed' | 'refused', own: unknown) => ({
  schema: 'workspace_p1',
  available: true,
  tenancy: 'dedicated',
  pooler: { host: HOST, sessionPort: 5432, transactionPort: 6543, guidance: [] },
  credentials: [
    {
      mode: 'READ_WRITE',
      roleName: 'bkn_rw_0123456789ab',
      password: null,
      passwordShown: 'once',
      host: HOST,
      port: 5432,
      transactionPort: 6543,
      database: DB,
      connectionString: `postgresql://bkn_rw_0123456789ab:[YOUR-PASSWORD]@${HOST}:5432/${DB}?sslmode=verify-full`,
      transactionConnectionString: `postgresql://bkn_rw_0123456789ab:[YOUR-PASSWORD]@${HOST}:6543/${DB}?sslmode=verify-full`,
      psqlCommand: 'psql',
      pgDumpCommand: 'pg_dump',
      createdAt: '2026-12-15T03:00:00.000Z',
      rotatedAt: null,
      schemaChanges,
    },
  ],
  connectionLimit: 20,
  own,
  pendingDriftEvents: 0,
})

const CALL = "SELECT backenly.create_role('plugin_slack', '<password>', 'plugin_slack');"
let current: unknown
let snapshots: unknown[]
let removal: { ok: boolean; status: number; body: unknown }
const calls: Array<{ method: string; url: string }> = []

beforeEach(() => {
  forgetProjectReads()
  clearProjectRoleCache()
  calls.length = 0
  snapshots = []
  removal = { ok: true, status: 200, body: { removed: true, stopped: false } }
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (method !== 'GET') calls.push({ method, url })
    if (url.startsWith('/api/projects/p1/database-access/roles')) {
      return Promise.resolve({ ok: removal.ok, status: removal.status, json: async () => removal.body })
    }
    const body = url === '/api/projects/p1' ? OWNER : url.startsWith('/api/projects/p1/backup') ? { success: true, data: snapshots, jobs: [] } : current
    return Promise.resolve({ ok: true, status: 200, json: async () => body })
  }) as unknown as typeof fetch
})

async function settle() {
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
}
async function renderPanel() {
  const rendered = render(<DirectDatabasePanel projectId="p1" />)
  await settle()
  return rendered
}
const pageText = () => (document.body.textContent ?? '').replace(/\s+/g, ' ')
const section = () => document.getElementById('postgres-own')?.closest('section') ?? null

it('lists what the project made, with the call that makes a role, once schema changes are allowed', async () => {
  current = status('allowed', OWN)
  await renderPanel()
  const text = (section()!.textContent ?? '').replace(/\s+/g, ' ')
  expect(text).toContain('Your schemas and roles')
  expect(text).toContain(CALL)
  expect(text).toContain('Schemas: plugin_slack (3 tables, 24.0 KB), reports (1 table, 8.0 KB)')
  expect(text).toContain(`${SLACK.role}Owns plugin_slack1 connection open`)
  expect(text).toContain(`${READERS.role}No login`)
  expect(within(section()!).getByRole('button', { name: 'Copy the SQL' })).toBeTruthy()
  expect(pageText()).toContain('It can make schemas and roles of your own too.')
})

it('shows the call before anything is made, and says nothing of any of it while schema changes are refused', async () => {
  current = status('allowed', { roles: [], schemas: [], limit: 100 })
  const first = await renderPanel()
  expect(section()!.textContent).toContain(CALL)
  expect(within(section()!).queryByRole('button', { name: 'Remove' })).toBeNull()
  first.unmount()

  current = status('refused', { roles: [], schemas: [], limit: 100 })
  const second = await renderPanel()
  expect(section()).toBeNull()
  expect(pageText()).not.toContain('create_role')
  second.unmount()

  // A database that can have none: a shared one, or one the SQL has not reached yet.
  current = status('allowed', null)
  await renderPanel()
  expect(section()).toBeNull()
})

it('still lists the roles made before schema changes were refused, without the call that would now be refused', async () => {
  current = status('refused', OWN)
  await renderPanel()
  const text = section()!.textContent ?? ''
  expect(text).toContain('The roles keep connecting, with the access you gave them.')
  expect(text).toContain('plugin_slack')
  expect(text).not.toContain('create_role')
  expect(within(section()!).getAllByRole('button', { name: 'Remove' })).toHaveLength(2)
})

it('removes a role once the admin has read what that does, and says so', async () => {
  current = status('allowed', OWN)
  await renderPanel()
  fireEvent.click(within(section()!).getAllByRole('button', { name: 'Remove' })[1])
  expect(calls).toEqual([])
  expect(pageText()).toContain('Remove readers?')
  expect(pageText()).toContain('Anything connected with it is disconnected immediately. Its tables and their rows stay, and your read-write login can still use them.')
  expect(pageText()).not.toContain('It stays in this list')

  current = status('allowed', { ...OWN, roles: [SLACK] })
  fireEvent.click(screen.getByRole('button', { name: 'Remove role' }))
  await settle()
  expect(calls).toEqual([{ method: 'DELETE', url: `/api/projects/p1/database-access/roles?role=${READERS.role}` }])
  expect(screen.getByRole('status').textContent).toBe('readers removed.')
  expect(section()!.textContent).not.toContain(READERS.role)
})

it('still says so when that was the last of them and schema changes are refused', async () => {
  current = status('refused', { ...OWN, roles: [READERS], schemas: [] })
  await renderPanel()
  fireEvent.click(within(section()!).getByRole('button', { name: 'Remove' }))
  current = status('refused', { ...OWN, roles: [], schemas: [] })
  fireEvent.click(screen.getByRole('button', { name: 'Remove role' }))
  await settle()
  expect(screen.getByRole('status').textContent).toBe('readers removed.')
})

it('says that a role which owns a schema stays, unable to connect, before and after', async () => {
  current = status('allowed', OWN)
  removal = { ok: true, status: 200, body: { removed: false, stopped: true } }
  await renderPanel()
  fireEvent.click(within(section()!).getAllByRole('button', { name: 'Remove' })[0])
  expect(pageText()).toContain('It stays in this list, unable to connect, until you drop its schema plugin_slack.')

  current = status('allowed', { ...OWN, roles: [{ ...SLACK, canLogIn: false, connections: 0 }, READERS] })
  fireEvent.click(screen.getByRole('button', { name: 'Remove role' }))
  await settle()
  expect(screen.getByRole('status').textContent).toBe('plugin_slack can no longer connect. It stays listed while it owns the schema plugin_slack.')
  expect(section()!.textContent).toContain(SLACK.role)
  expect(section()!.textContent).not.toContain('connection open')
})

it('says why a role was not removed, and keeps listing it', async () => {
  current = status('allowed', OWN)
  removal = { ok: false, status: 403, body: { error: 'Only a project admin can remove a role.' } }
  await renderPanel()
  fireEvent.click(within(section()!).getAllByRole('button', { name: 'Remove' })[0])
  fireEvent.click(screen.getByRole('button', { name: 'Remove role' }))
  await settle()
  expect(section()!.textContent).toContain('Only a project admin can remove a role.')
  expect(section()!.textContent).toContain(SLACK.role)
})

it('names only functions that exist, in the console, the docs and what an agent is told', () => {
  const made = [...fs.readFileSync('scripts/sql/own-roles.sql', 'utf8').matchAll(/^CREATE OR REPLACE (?:FUNCTION|VIEW) (backenly\.[a-z_]+)/gm)].map((m) => m[1])
  for (const file of ['components/connect/DirectDatabasePanel.tsx', 'app/docs/content.ts', 'lib/ai/brain/tools.ts']) {
    const named = [...fs.readFileSync(file, 'utf8').matchAll(/\bbackenly\.(?:[a-z]+(?:_[a-z]+)+|roles)\b/g)].map((m) => m[0])
    expect([file, named.length > 0, named.filter((name) => !made.includes(name))]).toEqual([file, true, []])
  }
})

describe('Database → Snapshots', () => {
  const PROJECT = { id: 's1', filename: 'a.sql.gz', sizeBytes: 2048, status: 'completed', error: null, createdAt: '2026-12-16T02:00:00.000Z' }
  const MADE = { ...PROJECT, id: 's2', filename: 'b.sql.gz', ownSchemas: ['plugin_slack', 'reports'] }

  it('offers a snapshot of them as a download and the project’s own schema’s as a restore', async () => {
    snapshots = [MADE, PROJECT]
    render(<DatabaseSnapshots projectId="p1" canWrite canAdminister />)
    await settle()
    expect(pageText()).toContain('Your own schemas: plugin_slack, reports')
    expect(screen.getAllByRole('button', { name: /Restore/ })).toHaveLength(1)
    expect(screen.getByRole('link', { name: /Download/ }).getAttribute('href')).toBe('/api/projects/p1/backup/s2/download')
    fireEvent.click(screen.getByRole('button', { name: /Restore/ }))
    expect(pageText()).toContain('leaves today\'s data in place. Schemas you made yourself are not changed.')
  })

  it('offers neither to a member who does not administer the project, nor a file that was not made', async () => {
    snapshots = [MADE, PROJECT]
    const member = render(<DatabaseSnapshots projectId="p1" canWrite />)
    await settle()
    expect(pageText()).toContain('Your own schemas: plugin_slack, reports')
    expect(screen.queryByRole('link', { name: /Download/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Restore/ })).toBeNull()
    member.unmount()

    snapshots = [{ ...MADE, status: 'failed', error: 'pg_dump stopped' }]
    render(<DatabaseSnapshots projectId="p1" canWrite canAdminister />)
    await settle()
    expect(screen.queryByRole('link', { name: /Download/ })).toBeNull()
    expect(pageText()).toContain('pg_dump stopped')
  })
})

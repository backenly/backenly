/**
 * @jest-environment jsdom
 */

/**
 * The note on Connect → Postgres says what a database login can see of other
 * projects. Production QA (2026-11-09, report 90): it said catalogs "can list
 * other projects' schema names". On Backenly Cloud a region's projects share one
 * PostgreSQL database, and PostgreSQL lets every login read that database's
 * catalogs, which hold far more than schema names: table and column names,
 * defaults, constraints, policies, view definitions, function code and row
 * counts. The note now lists them and says what to keep out of them. A
 * self-hosted deployment has one project, so there is no note there, only the
 * line that each login reaches this project's schema.
 *
 * Since 2026-11-16 it is one warning note titled "Other projects can see your
 * table definitions", shown to everyone (it is about what people write), while
 * the logins are shown to owners and admins.
 *
 * Since 2026-12-22 it appears only once the server has said the project's
 * database is shared. Before, anything short of "dedicated" counted as shared,
 * so a project with a database of its own showed the note while its logins
 * loaded, and kept it when they failed to load: it told the owner that every
 * project in the region could read their table definitions, which was false.
 * Owners and admins learn the answer from the logins' status, everyone else
 * from the project read, which the page passes in.
 */

import { act, render, screen } from '@testing-library/react'

let mockCloud = true
jest.mock('@cloud/control-plane', () => ({
  get CLOUD_CONTROL_PLANE() {
    return mockCloud
  },
}))
import { DirectDatabasePanel } from '@/components/connect/DirectDatabasePanel'
import { forgetProjectReads } from '@/lib/api/projects'
import { clearProjectRoleCache } from '@/lib/hooks/useProjectRole'

type Tenancy = 'shared' | 'dedicated'

const STATUS = { schema: 'workspace_p1', credentials: [], pendingDriftEvents: 0 }
const PROJECT = { id: 'p1', name: 'shop', region: null }
const OWNER = { ...PROJECT, role: 'OWNER', canWrite: true, canAdminister: true }
/** Writes tables, cannot see the logins, so the panel never asks for their status. */
const DEVELOPER = { ...PROJECT, role: 'DEVELOPER', canWrite: true, canAdminister: false }

/** How the logins' status answers: with these fields, never (still loading), or with an error. */
let statusAnswer: { tenancy?: Tenancy } | 'never' | 'error' = { tenancy: 'shared' }
let person: typeof OWNER | typeof DEVELOPER = OWNER

beforeEach(() => {
  mockCloud = true
  statusAnswer = { tenancy: 'shared' }
  person = OWNER
  forgetProjectReads()
  clearProjectRoleCache()
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    if (String(input).split('?')[0] === '/api/projects/p1') {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: person }) } as Response)
    }
    if (statusAnswer === 'never') return new Promise<Response>(() => {})
    if (statusAnswer === 'error') {
      return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'Internal error' }) } as Response)
    }
    const body = { ...STATUS, ...statusAnswer }
    return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response)
  }) as unknown as typeof fetch
})

/** `tenancy` is what the page passes from the project read: null until it answers. */
async function renderPanel(tenancy?: Tenancy | null) {
  render(<DirectDatabasePanel projectId="p1" tenancy={tenancy} />)
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
}

const TITLE = 'Other projects can see your table definitions'

/** The note's words as a reader sees them: the source's line breaks are single spaces. */
function noteText(): string {
  const note = screen.getByText(TITLE).parentElement
  return (note?.textContent ?? '').replace(/\s+/g, ' ')
}

/** Everything the panel says. */
const pageText = () => (document.body.textContent ?? '').replace(/\s+/g, ' ')

const askedForTheLogins = () =>
  (global.fetch as jest.Mock).mock.calls.some(([input]) => String(input).includes('/database-access'))

describe('on Backenly Cloud, a shared database', () => {
  it('lists what the shared catalogs show and what to keep out of them', async () => {
    await renderPanel()
    const text = noteText()
    expect(text).toContain(
      "Every project in Mumbai, from every account, shares one Postgres database, and any project's login can read its catalogs.",
    )
    expect(text).toContain(
      "They show every project's ID, the names and definitions of its tables, columns, constraints, policies, views and functions, and its row counts, yours included.",
    )
    expect(text).toContain('They show no row data.')
    expect(text).toContain('Keep secrets out of names, comments, defaults, policies, views and function code.')
  })

  it('no longer says catalogs list schema names only', async () => {
    await renderPanel()
    expect(noteText()).not.toMatch(/schema names, never their data/)
  })

  it('is said to a member who cannot see the logins, from the project read', async () => {
    person = DEVELOPER
    await renderPanel('shared')
    expect(askedForTheLogins()).toBe(false)
    expect(noteText()).toContain('shares one Postgres database')
  })
})

describe('on Backenly Cloud, nothing about other projects until the server says the database is shared', () => {
  it('while the logins are still loading', async () => {
    statusAnswer = 'never'
    await renderPanel()
    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it('when the logins cannot be loaded', async () => {
    statusAnswer = 'error'
    await renderPanel()
    expect(pageText()).toContain('Could not load database logins.')
    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it('on a project with a database of its own', async () => {
    statusAnswer = { tenancy: 'dedicated' }
    await renderPanel()
    expect(screen.queryByText(TITLE)).toBeNull()
    expect(pageText()).toContain("Each login reaches only this project's database, over TLS")
  })

  it('on a database of its own named by the project read, before the logins answer', async () => {
    statusAnswer = 'never'
    await renderPanel('dedicated')
    expect(screen.queryByText(TITLE)).toBeNull()
    expect(pageText()).toContain("Each login reaches only this project's database, over TLS")
  })

  it('to a member, on a database of its own', async () => {
    person = DEVELOPER
    await renderPanel('dedicated')
    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it('to a member, before the project read answers', async () => {
    person = DEVELOPER
    await renderPanel(null)
    expect(screen.queryByText(TITLE)).toBeNull()
  })
})

it('self-hosted, where the database holds one project, says nothing about other projects', async () => {
  mockCloud = false
  await renderPanel()
  expect(screen.queryByText(TITLE)).toBeNull()
  const text = pageText()
  expect(text).toContain("Each login reaches only this project's schema, over TLS.")
  expect(text).not.toMatch(/other projects|share one Postgres|catalogs/)
})

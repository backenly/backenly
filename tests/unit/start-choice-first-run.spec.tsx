/**
 * @jest-environment jsdom
 */
/**
 * The first run: the introduction (onboarding, 2026-12-02; designers'
 * DECISIONS D1, D14-D16, round 3 R1-R3, R8). It replaced the "Create your
 * first project" dialog.
 *
 * Asked once, of an owner or admin whose organization has no projects and
 * room on the plan: a full-viewport layer over the Projects page with five
 * screens, Welcome, Build, Approve, Check and Create, where the first project
 * is created (a name, the open region, one Create project; importing one
 * quiet link) beside the road ahead. The first run opens on Create, the one
 * screen it needs (2027-01-01); the others are a Back away. Creating, or
 * closing it with ×, records the answer (tours id `start-choice`) and it is
 * never asked again; Skip intro jumps to Create and records nothing. Nobody is asked who cannot create there or
 * where the plan has no room. `?intro=` opens it again for anyone, and people
 * who already have a project end it on "Back to projects".
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

jest.mock('@cloud/control-plane', () => ({ CLOUD_CONTROL_PLANE: true }))
// One router for every render, as Next gives: the page's list effect depends on it.
const mockRouter = { push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), back: jest.fn(), refresh: jest.fn() }
let mockSearch = ''
jest.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  useParams: () => ({}),
  usePathname: () => '/app/org/org-x',
  useSearchParams: () => new URLSearchParams(mockSearch),
}))
// The account frame fetches its own data; this test is about the page inside it.
jest.mock('@/components/shell/OrgShell', () => ({
  OrgShell: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
const mockTrack = jest.fn()
jest.mock('@/lib/product-analytics/client', () => ({ track: (...args: unknown[]) => mockTrack(...args) }))

import { ProjectsHome } from '@/components/projects/ProjectsHome'

const INTRO = 'Introduction'
const TODO = {
  id: 'p1', name: 'todo-list', description: null, userId: 'u1', projectStatus: 'PRIVATE', environment: 'production',
  region: 'ap-south-1', lastActivityAt: null, createdAt: '2026-11-16T00:00:00Z', updatedAt: '2026-11-16T00:00:00Z',
  metrics: { totalFunctions: 0, totalTables: 0, totalWorkspaces: 1, storageUsed: '0' },
}

let posted: unknown[] = []
let created: unknown[] = []

const answer = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, json: async () => body } as Response)

function stub({
  seen = ['console'],
  available = true,
  importApi = true,
  canCreate = { allowed: true } as { allowed: boolean; code?: string; error?: string },
  projects = [] as unknown[],
} = {}) {
  posted = []
  created = []
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split('?')[0]
    if (path === '/api/tours' && init?.method === 'POST') {
      posted.push(JSON.parse(String(init.body)))
      return answer({ saved: true })
    }
    if (path === '/api/projects' && init?.method === 'POST') {
      created.push(JSON.parse(String(init.body)))
      return answer({ success: true, data: { id: 'p-new' } })
    }
    if (path === '/api/import' && !importApi) return answer({ error: 'Not found' }, 404)
    const body =
      path === '/api/auth/me' ? { user: { id: 'u1', email: 'owner@example.test', name: 'Owner' } }
      : path === '/api/tours' ? { available, seen }
      : path === '/api/projects/can-create' ? canCreate
      : path === '/api/projects' ? { success: true, data: projects, count: projects.length }
      : path === '/api/billing/usage' ? { projectsUsed: projects.length, maxProjects: 1 }
      : path === '/api/projects/status' ? { success: true, data: [] }
      : path === '/api/import' ? { jobs: [] }
      : path === '/api/regions' ? { regions: [{ id: 'ap-south-1', open: true }] }
      : {}
    return answer(body)
  }) as unknown as typeof fetch
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve()
  })

// Each test its own organization: the page keeps the last list per organization.
let orgs = 0
async function renderPage(role = 'OWNER', id = `org-start-${++orgs}`) {
  const view = render(<ProjectsHome org={{ id, name: 'Acme', role }} />)
  await settle()
  return { id, ...view }
}

const intro = () => screen.queryByRole('dialog', { name: INTRO })
const press = async (name: string | RegExp) => {
  await act(async () => {
    fireEvent.click(within(intro()!).getByRole('button', { name }))
  })
  await settle()
}

beforeAll(() => {
  // What jsdom lacks and the layer's motion and plates ask for.
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  class Observer { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } }
  ;(window as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Observer
  ;(window as unknown as { ResizeObserver: unknown }).ResizeObserver = Observer
})

beforeEach(() => {
  localStorage.clear()
  mockSearch = ''
  window.history.replaceState(null, '', '/app/org/org-x')
  mockRouter.push.mockClear()
  mockTrack.mockClear()
})

const openAt = (step: string, more = '') => {
  mockSearch = `intro=${step}${more}`
  window.history.replaceState(null, '', `/app/org/org-x?${mockSearch}`)
}

it('opens for an owner of an empty organization on Create, over the page: one screen to a project', async () => {
  stub()
  await renderPage()
  const layer = intro()
  expect(layer).toBeInTheDocument()
  expect(layer).toHaveAttribute('aria-modal', 'true')
  expect(within(layer!).getByRole('heading', { level: 1, name: 'Name your first project.' })).toBeInTheDocument()
  // The first run does not close on Escape: closing it answers it for good.
  await act(async () => {
    fireEvent.keyDown(document, { key: 'Escape' })
  })
  expect(intro()).toBeInTheDocument()
  expect(posted).toEqual([])
  expect(mockTrack).toHaveBeenCalledWith('Onboarding Step Viewed', { step: 'create' })
})

it('Welcome is still the first of its screens', async () => {
  openAt('welcome')
  stub()
  await renderPage()
  const layer = intro()
  expect(
    within(layer!).getByRole('heading', { level: 1, name: 'Your agent builds the backend. Backenly keeps it healthy.' })
  ).toBeInTheDocument()
  // "Autonomous" stays, in the small line above the headline.
  expect(within(layer!).getByText('Welcome to Backenly, the autonomous backend for coding agents.')).toBeInTheDocument()
  // A two-sentence note, signed by the team (no names: the founder's call), with a way to write to us.
  expect(within(layer!).getByText('Team Backenly')).toBeInTheDocument()
  expect(within(layer!).queryByText(/Adarsh|Lakshmi|Founders/)).toBeNull()
  expect(within(layer!).getByRole('link', { name: /Write to us/ })).toHaveAttribute('href', '/app/support/new')
  // No accordions on screen 1: the limits sit beside their claims on later screens.
  expect(within(layer!).queryByRole('button', { expanded: true })).toBeNull()
  expect(within(layer!).queryByText(/won’t do/)).toBeNull()
  // The rail: the five screens in words, the current one marked, and its buttons.
  const rail = within(layer!).getByRole('navigation', { name: 'Steps' })
  // Each word is printed twice (a medium-weight copy holds its width); the first is enough.
  for (const word of ['Welcome', 'Build', 'Approve', 'Check', 'Create']) expect(within(rail).getAllByText(word).length).toBeGreaterThan(0)
  expect(within(rail).getAllByText('Welcome')[0].closest('li')).toHaveAttribute('aria-current', 'step')
  expect(within(layer!).getByRole('button', { name: 'Skip intro' })).toBeInTheDocument()
  expect(within(layer!).getByRole('button', { name: 'Continue' })).toBeEnabled()
  expect(posted).toEqual([])
})

it('walks Welcome, Build, Approve, Check, then Create, one history entry per screen', async () => {
  openAt('welcome')
  stub()
  const pushes = jest.spyOn(window.history, 'pushState')
  const { id } = await renderPage()
  const headline = (name: string) => screen.getByRole('heading', { level: 1, name })
  await press('Continue')
  expect(headline('Your agent builds on a preview copy.')).toBeInTheDocument()
  expect(window.location.search).toBe('?intro=build')
  await press('Continue')
  expect(headline('You decide when it goes live.')).toBeInTheDocument()
  expect(window.location.search).toBe('?intro=approve')
  await press('Continue')
  expect(headline('Then Backenly keeps it healthy.')).toBeInTheDocument()
  expect(window.location.search).toBe('?intro=check')
  await press('Continue')
  expect(window.location.search).toBe('?intro=create')
  // Every screen is a history entry: the browser's Back walks the same screens as the rail's.
  expect(pushes.mock.calls.map((c) => c[2])).toEqual([
    '/app/org/org-x?intro=build',
    '/app/org/org-x?intro=approve',
    '/app/org/org-x?intro=check',
    '/app/org/org-x?intro=create',
  ])
  pushes.mockRestore()

  const layer = intro()!
  expect(within(layer).getByRole('heading', { level: 1, name: 'Name your first project.' })).toBeInTheDocument()
  expect(within(layer).getByLabelText('Project name')).toBeInTheDocument()
  expect(within(layer).getByRole('button', { name: 'Create project' })).toBeDisabled()
  // Only the open region is shown, as a field: the closed ones are not shown or named at all.
  expect(within(layer).getByRole('group', { name: 'Region' })).toHaveTextContent(/Mumbai\s*ap-south-1/)
  expect(within(layer).queryByRole('radio')).toBeNull()
  expect(within(layer).queryByText(/Virginia|Oregon|Frankfurt|Singapore|open yet|open right now|Only Mumbai/)).toBeNull()
  expect(within(layer).getByText('Free includes 1 project. It pauses after 14 days without use.')).toBeInTheDocument()
  // The road ahead: Overview's next steps, with the connect command, before the project exists.
  const road = within(layer).getByRole('region', { name: 'Next, on your project page' })
  expect(within(road).getByText('Connect your agent')).toBeInTheDocument()
  expect(within(road).getByText('npx @backenly/mcp-server init')).toBeInTheDocument()
  expect(within(road).getByText('Ask it to build')).toBeInTheDocument()
  expect(within(road).getByText('Approve the merge')).toBeInTheDocument()
  // Importing is a link, not an option.
  expect(within(layer).getByRole('link', { name: 'Import it' })).toHaveAttribute('href', `/app/org/${id}/import`)
  expect(within(layer).queryByRole('button', { name: 'Skip intro' })).toBeNull()
  expect(posted).toEqual([])
})

it('with several regions open, Create offers those as a choice, and only those', async () => {
  stub({ seen: ['console', 'start-choice'] })
  const base = global.fetch as jest.Mock
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
    String(input).split('?')[0] === '/api/regions'
      ? answer({ regions: [{ id: 'ap-south-1', open: true }, { id: 'eu-central-1', open: true }] })
      : base(input, init)
  ) as unknown as typeof fetch
  mockSearch = 'intro=create'
  window.history.replaceState(null, '', '/app/org/org-x?intro=create')
  await renderPage()
  const regions = within(intro()!).getByRole('radiogroup', { name: 'Region' })
  expect(within(regions).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['ap-south-1', 'eu-central-1'])
  expect(within(regions).getByRole('radio', { name: /Mumbai/ })).toBeChecked()
  expect(within(intro()!).queryByText(/Virginia|Oregon|Singapore|open yet/)).toBeNull()
})

it('?intro=project, the round-2 name, still opens Create', async () => {
  mockSearch = 'intro=project'
  window.history.replaceState(null, '', '/app/org/org-x?intro=project')
  stub({ seen: ['console', 'start-choice'] })
  await renderPage()
  expect(within(intro()!).getByRole('heading', { level: 1, name: 'Name your first project.' })).toBeInTheDocument()
})

it('Skip intro goes to Create and records nothing', async () => {
  openAt('welcome')
  stub()
  await renderPage()
  await press('Skip intro')
  expect(screen.getByRole('heading', { level: 1, name: 'Name your first project.' })).toBeInTheDocument()
  expect(posted).toEqual([])
})

it('creating the project records the answer and opens the new project, as the first run', async () => {
  stub()
  await renderPage()
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'task-tracker' } })
  })
  await press('Create project')
  expect(created).toEqual([expect.objectContaining({ name: 'task-tracker', region: 'ap-south-1' })])
  // Nothing went live ahead of an approval that nobody gave.
  expect(created[0]).not.toHaveProperty('authorizeFirstBuild')
  expect(posted).toEqual([{ tourId: 'start-choice' }])
  expect(mockRouter.push).toHaveBeenCalledWith('/app/projects/p-new')
  expect(mockTrack).toHaveBeenCalledWith('Project Create Started', { placement: 'first-run' })
  expect(mockTrack).toHaveBeenCalledWith('Project Created', expect.objectContaining({ project_id: 'p-new' }))
  expect(mockTrack).toHaveBeenCalledWith('Onboarding Step Completed', { step: 'create', seconds: expect.any(Number) })
})

describe('letting the first build go live', () => {
  const box = () => within(intro()!).getByRole('checkbox', { name: /Let my agent put the first build live/ })

  it('is offered unticked, says what stays as it was, and is sent only when the person ticks it', async () => {
    stub()
    await renderPage()
    expect(box()).not.toBeChecked()
    expect(box().closest('label')).toHaveTextContent('recorded in History and can be rolled back. After that, changes wait for your approval.')
    expect(within(intro()!).getByText('Approve the merge')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(box())
      fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'task-tracker' } })
    })
    // The road ahead follows the answer.
    expect(within(intro()!).queryByText('Approve the merge')).toBeNull()
    await press('Create project')
    expect(created).toEqual([expect.objectContaining({ name: 'task-tracker', authorizeFirstBuild: true })])
  })
})

describe('a create that began in an agent’s sign-in', () => {
  const create = async () => {
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'task-tracker' } })
    })
    await press('Create project')
  }

  it('goes back to the approval screen once the project exists', async () => {
    openAt('create', `&next=${encodeURIComponent('/mcp/authorize?req=abc.def')}`)
    stub()
    await renderPage()
    await create()
    expect(mockRouter.push).toHaveBeenCalledWith('/mcp/authorize?req=abc.def')
  })

  it.each(['https://evil.example/mcp/authorize?req=x', '//evil.example', '/app/settings', '/mcp/authorize/../../auth/logout?req=x'])(
    'CONTROL: does not follow %s',
    async (next) => {
      openAt('create', `&next=${encodeURIComponent(next)}`)
      stub()
      await renderPage()
      await create()
      expect(mockRouter.push).toHaveBeenCalledWith('/app/projects/p-new')
    },
  )
})

it('closing it is an answer: recorded, and not asked again on the next visit', async () => {
  stub()
  const { id, unmount } = await renderPage()
  await press('Close and go to projects')
  expect(posted).toEqual([{ tourId: 'start-choice' }])
  await waitFor(() => expect(intro()).toBeNull())
  unmount()

  // Even before the server's record is read back, this browser remembers.
  await renderPage('OWNER', id)
  expect(intro()).toBeNull()
})

it.each([
  ['it was answered before', {}, { seen: ['console', 'start-choice'] }],
  ['the tours record is not available', {}, { available: false }],
  ['the organization has projects', {}, { projects: [TODO] }],
  ['the plan has no room', {}, { canCreate: { allowed: false, code: 'PLAN_LIMIT_EXCEEDED', error: 'Free includes 1 project.' } }],
  ['the person cannot create projects here', { role: 'DEVELOPER' }, {}],
])('CONTROL: never opens by itself when %s', async (_why, who: { role?: string }, setup) => {
  stub(setup)
  await renderPage(who.role ?? 'OWNER')
  expect(intro()).toBeNull()
})

it('without the import API, Create has no import link', async () => {
  stub({ importApi: false })
  await renderPage()
  expect(screen.getByLabelText('Project name')).toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Import it' })).toBeNull()
})

it('with no projects, the page itself offers New project once and the introduction', async () => {
  stub({ seen: ['console', 'start-choice'] })
  await renderPage()
  expect(intro()).toBeNull()
  expect(screen.getByRole('heading', { name: 'No projects yet' })).toBeInTheDocument()
  // One New project: the header does not repeat the page's.
  expect(screen.getAllByRole('button', { name: 'New project' })).toHaveLength(1)
  const read = screen.getByRole('link', { name: 'Read the introduction' })
  expect(read).toHaveAttribute('href', '?intro=welcome')
  await act(async () => {
    fireEvent.click(read)
  })
  await settle()
  expect(intro()).toBeInTheDocument()
  expect(window.location.search).toBe('?intro=welcome')
})

it('a member is told who can create, with no New project', async () => {
  stub({ seen: ['console', 'start-choice'] })
  await renderPage('DEVELOPER')
  expect(screen.getByText('Ask an owner or admin to create one.')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'New project' })).toBeNull()
})

it('?intro= replays it for people with a project: no Create, the last Continue goes back, Escape closes', async () => {
  mockSearch = 'intro=check'
  window.history.replaceState(null, '', '/app/org/org-x?intro=check')
  stub({ projects: [TODO], canCreate: { allowed: false, code: 'PLAN_LIMIT_EXCEEDED' } })
  await renderPage()
  const layer = intro()!
  expect(within(layer).getByRole('heading', { level: 1, name: 'Then Backenly keeps it healthy.' })).toBeInTheDocument()
  expect(within(within(layer).getByRole('navigation', { name: 'Steps' })).queryAllByText('Create')).toHaveLength(0)
  expect(within(layer).getByRole('button', { name: 'Back to projects' })).toBeInTheDocument()
  await act(async () => {
    fireEvent.keyDown(document, { key: 'Escape' })
  })
  await settle()
  await waitFor(() => expect(intro()).toBeNull())
  expect(window.location.search).toBe('')
  // A replay records nothing.
  expect(posted).toEqual([])
})

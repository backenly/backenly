/**
 * @jest-environment jsdom
 */
/**
 * Settings → Security offered "Security managed by your migrations" with a
 * Save button on every project, and saving always answered 503: "This
 * project's database does not support customer-managed security yet". The
 * setting's read says when the database cannot take it (`available: false`),
 * and the page shows the choice as not available instead of offering it. The
 * server's refusal stays (tests/integration/customer-managed-security-app.spec.ts).
 */
import { act, render, screen } from '@testing-library/react'
import ProjectSettingsPage from '@/app/app/projects/[id]/settings/page'
import { forgetProjectReads } from '@/lib/api/projects'
import { clearProjectRoleCache } from '@/lib/hooks/useProjectRole'

const projectId = 'p-security'
jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p-security' }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}))

let securityMode: Record<string, unknown> = {}

const project = {
  id: projectId,
  name: 'shopqa',
  description: null,
  userId: 'u1',
  environment: 'production',
  region: null,
  apiBaseUrl: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  role: 'OWNER',
  canWrite: true,
  canAdminister: true,
  organizationId: null,
}

const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body } as Response)

beforeEach(() => {
  forgetProjectReads()
  clearProjectRoleCache()
  window.history.replaceState(null, '', `/app/projects/${projectId}/settings`)
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const path = String(input).split('?')[0]
    if (path === `/api/projects/${projectId}`) return ok({ success: true, data: project })
    if (path === `/api/projects/${projectId}/security-mode`) return ok(securityMode)
    if (path === `/api/projects/${projectId}/rpc`) return ok({ enabled: false, customerManaged: false, effective: false })
    return Promise.resolve({ ok: false, status: 404, json: async () => ({ success: false }) } as Response)
  }) as unknown as typeof fetch
})

const settle = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve() })

const migrationsChoice = () => screen.getByRole('radio', { name: /Security managed by your migrations/ })

it('shows customer-managed security as not available on a database that cannot take it', async () => {
  securityMode = { mode: 'managed', databaseAgrees: null, available: false }
  render(<ProjectSettingsPage />)
  await settle()
  expect(migrationsChoice()).toBeDisabled()
  expect(screen.getByText(/Not available on this project yet/)).toBeInTheDocument()
  expect(screen.getByRole('radio', { name: /Security managed by Backenly/ })).toBeChecked()
})

it('offers it where the database can take it', async () => {
  securityMode = { mode: 'managed', databaseAgrees: true, available: true }
  render(<ProjectSettingsPage />)
  await settle()
  expect(migrationsChoice()).toBeEnabled()
  expect(screen.queryByText(/Not available on this project yet/)).toBeNull()
})

it('keeps the way back for a project already on it, whatever its database says', async () => {
  securityMode = { mode: 'customer', databaseAgrees: null, available: false }
  render(<ProjectSettingsPage />)
  await settle()
  expect(migrationsChoice()).toBeChecked()
  expect(screen.getByRole('radio', { name: /Security managed by Backenly/ })).toBeEnabled()
})

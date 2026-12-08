/**
 * @jest-environment jsdom
 */
/**
 * A refused account deletion says why.
 *
 * DELETE /api/auth/delete-account answers a refusal with its reason (409
 * "Account has too many projects to delete automatically. Contact support.",
 * app/api/auth/delete-account/route.ts), and Settings showed only "Failed to
 * delete account" and closed the dialog. The reason is shown in the dialog,
 * which stays open.
 */
import { act, fireEvent, render, screen } from '@testing-library/react'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), back: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/app/settings',
  useSearchParams: () => new URLSearchParams(),
}))
// The page is under test, not the console's shell around it.
jest.mock('@/components/shell/OrgShell', () => ({ OrgShell: ({ children }: { children: React.ReactNode }) => children }))
jest.mock('@/components/shell/ConsoleChrome', () => ({ Avatar: () => null, usePlanName: () => 'Free' }))
jest.mock('@/components/app/DeploymentRecoverySection', () => ({ DeploymentRecoverySection: () => null }))
jest.mock('@cloud/control-plane', () => ({ CLOUD_CONTROL_PLANE: true }))

const EMAIL = 'ada@example.test'
const REASON = 'Account has too many projects to delete automatically. Contact support.'

function json(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response
}

beforeEach(() => {
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split('?')[0]
    if (path.endsWith('/auth/me')) return json(200, { user: { id: 'u1', email: EMAIL, name: 'Ada', projectsCount: 1 } })
    if (path.endsWith('/auth/delete-account') && init?.method === 'DELETE') return json(409, { error: REASON })
    return json(404, {})
  }) as unknown as typeof fetch
})

const settle = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve() })

it('shows the server’s reason in the dialog, which stays open', async () => {
  const SettingsPage = require('@/app/app/settings/page').default
  render(<SettingsPage />)
  await settle()
  fireEvent.click(screen.getByRole('tab', { name: /Danger zone/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: EMAIL } })
  fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))
  await settle()

  expect(screen.getByText(REASON)).toBeInTheDocument()
  expect(screen.queryByText('Failed to delete account')).toBeNull()
  // Still open, with what was typed, so the person can read the reason and cancel.
  expect(screen.getByRole('heading', { name: 'Delete account' })).toBeInTheDocument()
  expect(screen.getByRole('textbox')).toHaveValue(EMAIL)
})

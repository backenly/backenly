/**
 * @jest-environment jsdom
 */
/**
 * API keys (Connect → API since 2026-11-16): a preview key whose branch was merged or discarded never
 * answers again. Production QA (2026-11-09) found five such keys listed as
 * live, "expiring" in February 2027; they then said "Ended with branch" but
 * were still listed among the live keys (production audit, 2026-12-05). They
 * are now said on one line below the live keys, and not counted with them.
 */
import { act, render, screen } from '@testing-library/react'
import { ClientKeysPanel } from '@/components/hub/ClientKeysPanel'

jest.mock('next/navigation', () => ({ useParams: () => ({ id: 'p1' }) }))

const nextYear = new Date().getUTCFullYear() + 1

const key = (id: string, name: string, branch: { id: string; name: string; status: string } | null) => ({
  id, name, key: 'proj_live_ab12…', keyPrefix: 'proj_live_ab12', kind: 'publishable', role: 'client',
  permissions: ['read', 'write'], capabilities: [], serviceRole: false, branchId: branch?.id ?? null, branch,
  projectId: 'p1', lastUsed: null, createdAt: '2026-11-09T10:00:00.000Z', expiresAt: `${nextYear}-02-07T10:00:00.000Z`,
  rateLimit: 1000, rateLimitWindow: 3600, clientWindow: { limit: 300, windowSeconds: 10, perAddress: true },
  requestCount: 0, resetAt: null,
})

beforeEach(() => {
  global.fetch = jest.fn(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({
        apiKeys: [
          key('k1', 'scratch key', { id: 'b1', name: 'scratch', status: 'discarded' }),
          key('k2', 'staging key', { id: 'b2', name: 'live', status: 'active' }),
        ],
      }),
    } as Response),
  ) as unknown as typeof fetch
})

it('lists live keys as rows and says a closed branch’s keys on one line', async () => {
  render(<ClientKeysPanel />)
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
  const row = (name: string) => screen.getByText(name).closest('li') as HTMLElement
  expect(row('staging key')).toHaveTextContent(String(nextYear))
  // The ended key is not a row among the live ones, and its far-off expiry is not shown.
  expect(screen.queryAllByRole('listitem').map((li) => li.textContent)).toEqual([expect.stringContaining('staging key')])
  expect(screen.getByText(/1 preview key ended with its branch: scratch key \(discarded\)\. They no longer answer\./)).toBeInTheDocument()
  expect(document.body).not.toHaveTextContent('Ended with branch')
})

/**
 * @jest-environment jsdom
 */
/**
 * The Storage page's bar measures what uploads are checked against.
 *
 * The plan's storage is pooled across every project of the account, and an
 * upload is refused when the pool is full (lib/services/storageQuota.ts). The
 * bar set this project's bytes against the account's whole limit, so a project
 * holding 10 MB showed "10 MB of 1 GB" while the account's other projects had
 * filled it and uploads were refused (production audit, 2026-12-05, C6). It
 * now says the pool's figure, "across all your projects", with this project's
 * own beside it.
 */
import { act, render, screen } from '@testing-library/react'
import { StorageWorkbench } from '@/components/storage/StorageWorkbench'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

const PROJECT = '00000000-0000-4000-8000-000000000021'
const MB = 1024 * 1024
const GB = 1024 * MB
let quotaAnswer: Record<string, string> | null

beforeEach(() => {
  quotaAnswer = { used: String(950 * MB), limit: String(GB), projectUsed: String(10 * MB) }
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const path = String(input).split('?')[0]
    const body =
      path === '/api/storage/files' ? { success: true, total: 0, files: [] }
      : path === '/api/storage/buckets' ? { buckets: [{ id: 'b1', name: 'photos', isPublic: false, accessPolicy: 'private', uploads: 'server_only', fileCount: 1, totalSize: 10 * MB }] }
      : path === '/api/storage/stats' ? { stats: { totalFiles: 1, totalSize: 10 * MB, buckets: [{ name: 'photos', fileCount: 1, totalSize: 10 * MB }] } }
      : path === '/api/storage/quota' ? quotaAnswer
      : path.startsWith('/api/projects/') ? { success: true, data: { id: path.split('/')[3], name: 'shop', role: 'OWNER', canWrite: true, canAdminister: true, storageLimit: GB } }
      : {}
    if (body === null) return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'Failed to fetch quota' }) } as Response)
    return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response)
  }) as unknown as typeof fetch
})

async function renderWorkbench() {
  window.history.replaceState(null, '', `/app/projects/${PROJECT}/storage`)
  render(<StorageWorkbench projectId={PROJECT} />)
  await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve() })
}

it('sets the account’s pooled bytes against the plan’s limit, with this project’s share beside them', async () => {
  await renderWorkbench()
  expect(screen.getByText(/950\.0 MB of 1 GB/)).toBeInTheDocument()
  expect(screen.getByText('across all your projects', { exact: false })).toBeInTheDocument()
  expect(screen.getByText('10.0 MB in this project')).toBeInTheDocument()
  expect(screen.getByRole('meter', { name: 'Storage used' })).toHaveAttribute('aria-valuenow', '93')
  expect(screen.getAllByText('Nearly full').length).toBeGreaterThan(0)
})

it('says the uploads are blocked when the pool is full, though this project holds little', async () => {
  quotaAnswer = { used: String(GB), limit: String(GB), projectUsed: String(10 * MB) }
  await renderWorkbench()
  expect(screen.getByText('Full. Uploads are blocked.')).toBeInTheDocument()
})

it('claims no limit while the pool cannot be read', async () => {
  quotaAnswer = null
  await renderWorkbench()
  expect(screen.getByText('10.0 MB used')).toBeInTheDocument()
  expect(screen.queryByRole('meter', { name: 'Storage used' })).toBeNull()
})

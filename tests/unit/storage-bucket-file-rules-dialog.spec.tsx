/**
 * @jest-environment jsdom
 */
/**
 * The Storage page lets a person see and change which files a bucket takes:
 * its types (MIME types, image/* for a family, none for any) and its largest
 * file (production audit, 2026-12-05, S2). What is typed is checked before it
 * is sent, and only what changed is sent.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { StorageWorkbench } from '@/components/storage/StorageWorkbench'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

const PROJECT = '00000000-0000-4000-8000-000000000031'
const RULES = {
  allowedTypes: ['image/jpeg', 'image/png'],
  allowedExtensions: ['.jpg', '.jpeg', '.png'],
  maxFileSizeBytes: 10 * 1024 * 1024,
  maxFileSizeMb: 10,
}
let patches: Array<{ url: string; body: unknown }>

beforeEach(() => {
  patches = []
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split('?')[0]
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body))
      patches.push({ url: path, body })
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ bucket: { id: 'b1', name: 'photos' } }) } as Response)
    }
    const body =
      path === '/api/storage/files' ? { success: true, total: 0, files: [] }
      : path === '/api/storage/buckets' ? { buckets: [{ id: 'b1', name: 'photos', isPublic: false, accessPolicy: 'private', uploads: 'server_only', rules: RULES, fileCount: 0, totalSize: 0 }] }
      : path === '/api/storage/stats' ? { stats: { totalFiles: 0, totalSize: 0, buckets: [{ name: 'photos', fileCount: 0, totalSize: 0 }] } }
      : path.startsWith('/api/projects/') ? { success: true, data: { id: path.split('/')[3], name: 'shop', role: 'OWNER', canWrite: true, canAdminister: true } }
      : {}
    return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response)
  }) as unknown as typeof fetch
})

async function settle() {
  await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve() })
}

async function openFileRules() {
  window.history.replaceState(null, '', `/app/projects/${PROJECT}/storage?bucket=photos`)
  render(<StorageWorkbench projectId={PROJECT} />)
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Actions for bucket photos' }))
  fireEvent.click(screen.getByRole('menuitem', { name: /File rules/ }))
  return screen.getByRole('dialog')
}

it('shows the bucket’s rules, and sends only the size when only the size changes', async () => {
  const dialog = await openFileRules()
  const [types, size] = within(dialog).getAllByRole('textbox') as HTMLInputElement[]
  expect(types.value).toBe('image/jpeg, image/png')
  expect(size.value).toBe('10')
  expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()

  fireEvent.change(size, { target: { value: '25' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
  await settle()
  expect(patches).toEqual([{ url: '/api/storage/buckets/b1', body: { maxFileSizeMb: 25 } }])
})

it('sends new types, and says the extension list goes with them', async () => {
  const dialog = await openFileRules()
  const [types] = within(dialog).getAllByRole('textbox') as HTMLInputElement[]
  fireEvent.change(types, { target: { value: 'image/*, application/pdf' } })
  expect(within(dialog).getByText(/also takes only files named \.jpg \.jpeg \.png/)).toBeInTheDocument()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
  await settle()
  expect(patches).toEqual([{ url: '/api/storage/buckets/b1', body: { allowedTypes: ['image/*', 'application/pdf'] } }])
})

it('checks what is typed before anything is sent', async () => {
  const dialog = await openFileRules()
  const [types, size] = within(dialog).getAllByRole('textbox') as HTMLInputElement[]
  fireEvent.change(types, { target: { value: 'images, application/pdf' } })
  expect(within(dialog).getByText(/Not a MIME type: images/)).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
  fireEvent.change(types, { target: { value: 'image/*' } })
  fireEvent.change(size, { target: { value: '5000' } })
  expect(within(dialog).getByText(/at most 2,048/)).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
  expect(patches).toEqual([])
})

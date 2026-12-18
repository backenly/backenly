/**
 * @jest-environment jsdom
 */
/**
 * The Storage page shows who may upload into the bucket in view, and a person
 * who may change the project's settings changes it there: "Signed-in users of
 * your app", "Only users listed in a table" or "Only your server". A bucket
 * says who may upload into it (lib/storage/upload-access.ts); the agent changes
 * it with storage set_uploads, and the console with this.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { StorageWorkbench } from '@/components/storage/StorageWorkbench'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  // The open bucket and file live in the URL (?bucket=, ?file=).
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

const PROJECT = '00000000-0000-4000-8000-000000000002'
// The console keeps one role answer per project for the life of the page, so the viewer has a project of their own.
const VIEWERS_PROJECT = '00000000-0000-4000-8000-000000000003'
// The bucket in view, with the rule the server holds for it now.
let uploadsNow = 'server_only'
let policyNow = 'public_read'
// Whether the project's own migrations manage its security, as the server says.
let ownPolicies = false
const bucketNow = () => ({ id: 'b1', name: 'photos', isPublic: policyNow === 'public_read', accessPolicy: policyNow, uploads: uploadsNow, fileCount: 0, totalSize: 0 })

let role: { role: string; canWrite: boolean; canAdminister: boolean }
let patches: Array<{ url: string; body: unknown }>

beforeEach(() => {
  role = { role: 'OWNER', canWrite: true, canAdminister: true }
  patches = []
  uploadsNow = 'server_only'
  policyNow = 'public_read'
  ownPolicies = false
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split('?')[0]
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body))
      patches.push({ url: path, body })
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ bucket: { ...bucketNow(), ...body } }) } as Response)
    }
    const body =
      path === '/api/storage/files' ? { success: true, total: 0, files: [] }
      : path === '/api/storage/buckets' ? { buckets: [bucketNow()], ownPolicies }
      : path === '/api/storage/stats' ? { stats: { totalFiles: 0, totalSize: 0, buckets: [{ name: 'photos', fileCount: 0, totalSize: 0 }] } }
      : path.startsWith('/api/projects/') ? { success: true, data: { id: path.split('/')[3], name: 'shop', ...role } }
      : {}
    return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response)
  }) as unknown as typeof fetch
})

async function settle() {
  await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve() })
}

async function renderWorkbench(projectId = PROJECT) {
  window.history.replaceState(null, '', `/app/projects/${projectId}/storage?bucket=photos`)
  render(<StorageWorkbench projectId={projectId} />)
  await settle()
}

it('says who may upload into the bucket in view, and changes it to signed-in users', async () => {
  await renderWorkbench()
  fireEvent.click(screen.getByRole('button', { name: 'Upload access: Your server' }))
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByText('Who can upload to')).toBeInTheDocument()
  const server = within(dialog).getByRole('radio', { name: /Only your server/ })
  const signedIn = within(dialog).getByRole('radio', { name: /Signed-in users of your app/ })
  expect(server).toBeChecked()
  expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()

  fireEvent.click(signedIn)
  expect(within(dialog).getByText('Anyone who signs up for your app can then add files to this bucket.')).toBeInTheDocument()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
  await settle()
  expect(patches).toEqual([{ url: '/api/storage/buckets/b1', body: { uploads: 'signed_in' } }])
})

it('limits uploads to the users listed in a table, once the table and its column are named', async () => {
  await renderWorkbench()
  fireEvent.click(screen.getByRole('button', { name: 'Upload access: Your server' }))
  const dialog = screen.getByRole('dialog')
  fireEvent.click(within(dialog).getByRole('radio', { name: /Only users listed in a table/ }))
  const save = within(dialog).getByRole('button', { name: 'Save' })
  // A list is not one until it names both, by names a table and a column can have.
  expect(save).toBeDisabled()
  fireEvent.change(within(dialog).getByLabelText('Table'), { target: { value: 'admins' } })
  expect(save).toBeDisabled()
  fireEvent.change(within(dialog).getByLabelText('Column'), { target: { value: 'user id' } })
  expect(save).toBeDisabled()
  expect(within(dialog).getByText(/letters, digits and underscores/)).toBeInTheDocument()

  fireEvent.change(within(dialog).getByLabelText('Column'), { target: { value: 'user_id' } })
  expect(within(dialog).queryByText(/letters, digits and underscores/)).toBeNull()
  expect(within(dialog).getByText(/Only users with a row in admins can then add files to this bucket/)).toBeInTheDocument()
  expect(save).toBeEnabled()
  fireEvent.click(save)
  await settle()
  expect(patches).toEqual([{ url: '/api/storage/buckets/b1', body: { uploads: 'listed:admins.user_id' } }])
})

it('says which table a bucket’s uploaders are listed in, and opens on that list', async () => {
  uploadsNow = 'listed:admins.user_id'
  await renderWorkbench()
  fireEvent.click(screen.getByRole('button', { name: 'Upload access: Users listed in admins' }))
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByRole('radio', { name: /Only users listed in a table/ })).toBeChecked()
  expect(within(dialog).getByLabelText('Table')).toHaveValue('admins')
  expect(within(dialog).getByLabelText('Column')).toHaveValue('user_id')
  // Nothing to save until something differs, and naming another column is a change.
  const save = within(dialog).getByRole('button', { name: 'Save' })
  expect(save).toBeDisabled()
  fireEvent.change(within(dialog).getByLabelText('Column'), { target: { value: 'member_id' } })
  expect(save).toBeEnabled()
  fireEvent.click(save)
  await settle()
  expect(patches).toEqual([{ url: '/api/storage/buckets/b1', body: { uploads: 'listed:admins.member_id' } }])
})

it('offers it in the bucket’s menu beside read access', async () => {
  await renderWorkbench()
  fireEvent.click(screen.getByRole('button', { name: 'Actions for bucket photos' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Upload access…' }))
  expect(within(screen.getByRole('dialog')).getByRole('radio', { name: /Only your server/ })).toBeChecked()
})

it('shows a viewer who may upload, and offers no way to change it', async () => {
  role = { role: 'VIEWER', canWrite: false, canAdminister: false }
  await renderWorkbench(VIEWERS_PROJECT)
  expect(screen.getByText('Upload access: Your server')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Upload access: Your server' })).toBeNull()
})

describe('the project’s own SQL policies', () => {
  const open = async (button: string) => {
    await renderWorkbench()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for bucket photos' }))
    fireEvent.click(screen.getByRole('menuitem', { name: button }))
    return screen.getByRole('dialog')
  }
  const policies = { name: /Your SQL policies/ }

  it('are not offered where Backenly manages the security', async () => {
    expect(within(await open('Upload access…')).queryByRole('radio', policies)).toBeNull()
  })

  it.each([
    ['Upload access…', { uploads: 'policies' }, /INSERT and DELETE policies/],
    ['Read access…', { accessPolicy: 'policies' }, /a SELECT policy/],
  ])('can be chosen under %s where its migrations do, and it says what they must allow first', async (button, change, warning) => {
    ownPolicies = true
    const dialog = await open(button)
    fireEvent.click(within(dialog).getByRole('radio', policies))
    expect(within(dialog).getByText(warning)).toBeInTheDocument()
    expect(within(dialog).queryByText(/aren’t asked/)).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await settle()
    expect(patches).toEqual([{ url: '/api/storage/buckets/b1', body: change }])
  })

  it.each(['Upload access…', 'Read access…'])('left on a bucket once Backenly manages the security are said not to be asked (%s)', async (button) => {
    uploadsNow = 'policies'
    policyNow = 'policies'
    const dialog = await open(button)
    expect(within(dialog).getByRole('radio', policies)).toBeChecked()
    expect(within(dialog).getByText(/your policies aren’t asked/)).toBeInTheDocument()
  })
})

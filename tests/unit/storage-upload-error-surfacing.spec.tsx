/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { uploadFile } from '@/lib/api/storage'
import { StorageWorkbench } from '@/components/storage/StorageWorkbench'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

const PROJECT = '00000000-0000-4000-8000-000000000010'

interface MockResponse {
  status: number
  body: string
}

function installMockXhr(handler: (formData: FormData | null) => MockResponse) {
  const attempts: string[] = []

  class MockXMLHttpRequest {
    status = 0
    responseText = ''
    upload = { addEventListener: jest.fn() }
    private listeners: Record<string, Array<() => void>> = {}

    addEventListener(event: string, cb: () => void) {
      this.listeners[event] = this.listeners[event] ?? []
      this.listeners[event].push(cb)
    }

    open() {}
    setRequestHeader() {}

    send(body?: Document | XMLHttpRequestBodyInit | null) {
      const formData = body instanceof FormData ? body : null
      const file = formData?.get('file')
      if (file instanceof File) {
        attempts.push(file.name)
      }
      const res = handler(formData)
      this.status = res.status
      this.responseText = res.body
      for (const cb of this.listeners.load ?? []) {
        cb()
      }
    }
  }

  Object.defineProperty(window, 'XMLHttpRequest', {
    writable: true,
    configurable: true,
    value: MockXMLHttpRequest,
  })
  Object.defineProperty(global, 'XMLHttpRequest', {
    writable: true,
    configurable: true,
    value: MockXMLHttpRequest,
  })

  return attempts
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  })
}

beforeEach(() => {
  localStorage.clear()
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const path = String(input).split('?')[0]
    const body =
      path === '/api/storage/files'
        ? { success: true, total: 0, files: [] }
        : path === '/api/storage/buckets'
          ? {
              buckets: [
                {
                  id: 'b1',
                  name: 'clips',
                  isPublic: false,
                  accessPolicy: 'private',
                  uploads: 'server_only',
                  fileCount: 0,
                  totalSize: 0,
                },
              ],
            }
          : path === '/api/storage/stats'
            ? { stats: { totalFiles: 0, totalSize: 0, buckets: [{ name: 'clips', fileCount: 0, totalSize: 0 }] } }
            : path.startsWith('/api/projects/')
              ? { success: true, data: { id: PROJECT, name: 'demo', role: 'OWNER', canWrite: true, canAdminister: true } }
              : {}
    return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response)
  }) as unknown as typeof fetch
})

describe('PR 1: upload error surfacing & multi-file resilience', () => {
  it('uploadFile surfaces server message from { success: false, message, code }', async () => {
    const serverMessage =
      'File extension ".mov" is not allowed in this bucket. Allowed extensions: .jpg, .jpeg, .png, .gif, .webp, .pdf, .txt, .csv'
    installMockXhr(() => ({
      status: 400,
      body: JSON.stringify({ success: false, message: serverMessage, code: 'EXTENSION_NOT_ALLOWED' }),
    }))

    const file = new File(['video'], 'clip.mov', { type: 'video/quicktime' })
    await expect(uploadFile({ file, bucketId: 'b1', projectId: PROJECT })).rejects.toThrow(serverMessage)
  })

  it('uploadFile falls back to error.error when message is absent', async () => {
    installMockXhr(() => ({
      status: 403,
      body: JSON.stringify({ error: 'Access denied' }),
    }))

    const file = new File(['img'], 'a.png', { type: 'image/png' })
    await expect(uploadFile({ file, bucketId: 'b1', projectId: PROJECT })).rejects.toThrow('Access denied')
  })

  it('continues uploading remaining files in a multi-file batch and shows the refused file reason', async () => {
    const serverMessage = 'File extension ".mov" is not allowed in this bucket.'
    const attempts = installMockXhr((formData) => {
      const file = formData?.get('file')
      if (file instanceof File && file.name.endsWith('.mov')) {
        return {
          status: 400,
          body: JSON.stringify({ success: false, message: serverMessage, code: 'EXTENSION_NOT_ALLOWED' }),
        }
      }
      return {
        status: 200,
        body: JSON.stringify({
          success: true,
          file: { id: 'f2', name: 'photo.png', url: '/f2', size: '3' },
        }),
      }
    })

    window.history.replaceState(null, '', `/app/projects/${PROJECT}/storage?bucket=clips`)
    const { container } = render(<StorageWorkbench projectId={PROJECT} />)
    await settle()

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    const badFile = new File(['video'], 'clip.mov', { type: 'video/quicktime' })
    const goodFile = new File(['png'], 'photo.png', { type: 'image/png' })

    fireEvent.change(fileInput, { target: { files: [badFile, goodFile] } })
    await settle()

    expect(attempts).toEqual(['clip.mov', 'photo.png'])
    expect(screen.getByText(`clip.mov: ${serverMessage}`)).toBeInTheDocument()
  })
})

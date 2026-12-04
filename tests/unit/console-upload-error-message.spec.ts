/**
 * @jest-environment jsdom
 */
/**
 * A console upload that is refused says why.
 *
 * Production audit (2026-12-05, C6): the console's upload read `error.error`
 * from the answer, while /api/storage/upload answers a refusal as
 * `{ success: false, message, code }`. A blocked type, a file over the
 * bucket's limit or a full quota all showed "Failed to upload file".
 */
jest.mock('@/lib/api/client', () => ({
  apiRequest: jest.fn(),
  getCurrentProjectId: async () => 'project-1',
}))

import { uploadFile } from '@/lib/api/storage'

/** An XMLHttpRequest that answers every send with one status and body. */
function answerWith(status: number, responseText: string) {
  class FakeXhr {
    status = 0
    responseText = ''
    upload = { addEventListener: () => {} }
    private listeners: Record<string, Array<() => void>> = {}
    addEventListener(type: string, fn: () => void) {
      ;(this.listeners[type] ||= []).push(fn)
    }
    open() {}
    setRequestHeader() {}
    send() {
      this.status = status
      this.responseText = responseText
      for (const fn of this.listeners.load ?? []) fn()
    }
  }
  ;(globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr
}

const file = () => new File(['x'.repeat(10)], 'photo.png', { type: 'image/png' })

it.each([
  [413, { success: false, code: 'FILE_TOO_LARGE', message: "File size (12.00MB) exceeds bucket's maximum allowed size (10MB)" }],
  [400, { success: false, code: 'EXTENSION_NOT_ALLOWED', message: 'File extension ".json" is not allowed in this bucket.' }],
  [413, { success: false, code: 'QUOTA_EXCEEDED', message: 'Storage quota exceeded. Used: 1024 MB / 1024 MB.' }],
])('a %s refusal shows the server’s own words', async (status, body) => {
  answerWith(status, JSON.stringify(body))
  await expect(uploadFile({ file: file(), bucketId: 'b1' })).rejects.toThrow(body.message)
})

it('a tenant refusal, which answers { error }, still shows its words', async () => {
  answerWith(403, JSON.stringify({ error: 'You do not have access to this project' }))
  await expect(uploadFile({ file: file(), bucketId: 'b1' })).rejects.toThrow('You do not have access to this project')
})

it('an answer that is not JSON still says the upload failed', async () => {
  answerWith(502, '<html>Bad gateway</html>')
  await expect(uploadFile({ file: file(), bucketId: 'b1' })).rejects.toThrow('Failed to upload file')
})

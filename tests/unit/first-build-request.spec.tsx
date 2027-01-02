/**
 * @jest-environment jsdom
 */

/**
 * The first build's own API, asked from its page
 * (components/workspace/FirstBuildRequest.tsx): the address is the project's
 * real one, the request is the one an app would make (the publishable key, no
 * cookies, no referrer so it counts as the project's traffic), and what came
 * back is what is shown.
 */

import { act, fireEvent, render, screen } from '@testing-library/react'

const mockTrack = jest.fn()
jest.mock('@/lib/product-analytics/client', () => ({ track: (...args: unknown[]) => mockTrack(...args) }))
jest.mock('@/lib/api/projects', () => ({ getProject: async () => ({ restBaseUrl: 'https://api.test/api/v2/p1' }) }))

import { FirstBuildRequest } from '@/components/workspace/FirstBuildRequest'

const URL_ = 'https://api.test/api/v2/p1/tasks?limit=1'
let answer: () => Promise<Response>

const reply = (status: number, body: string) => async () => ({ ok: status < 400, status, text: async () => body }) as Response

beforeEach(() => {
  mockTrack.mockClear()
  answer = reply(200, '[]')
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input)
    if (url === '/api/projects/p1/anon-key') return Promise.resolve({ ok: true, status: 200, json: async () => ({ anonKey: 'proj_live_test' }) } as Response)
    return answer()
  }) as unknown as typeof fetch
})

const settle = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })

async function send() {
  render(<FirstBuildRequest projectId="p1" table="tasks" />)
  await settle()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Send a test request' }))
  })
  await settle()
}

it('shows the address and asks for nothing until it is told to', async () => {
  render(<FirstBuildRequest projectId="p1" table="tasks" />)
  await settle()
  expect(screen.getByText(URL_, { exact: false })).toBeInTheDocument()
  expect(global.fetch).not.toHaveBeenCalled()
})

it('sends the request an app would, and says what an empty answer means', async () => {
  await send()
  const [url, init] = (global.fetch as jest.Mock).mock.calls[1]
  expect(url).toBe(URL_)
  expect(init).toMatchObject({ headers: { 'x-api-key': 'proj_live_test' }, credentials: 'omit', referrerPolicy: 'no-referrer' })
  expect(screen.getByRole('status')).toHaveTextContent(/^Answered200 in \d+ ms\. No rows: nobody is signed in, or the table is empty\.$/)
  expect(screen.getByText(`curl "${URL_}" -H "x-api-key: proj_live_test"`)).toBeInTheDocument()
  expect(mockTrack).toHaveBeenCalledWith('Test Request Sent', { project_id: 'p1', outcome: 'success' })
})

it('a refusal is shown as one, with its body and no line to copy', async () => {
  answer = reply(403, '{"message":"permission denied"}')
  await send()
  expect(screen.getByRole('status')).toHaveTextContent('The API answered, and refused this request.')
  expect(screen.getByText('{"message":"permission denied"}')).toBeInTheDocument()
  expect(screen.queryByText(/^curl /)).toBeNull()
  expect(mockTrack).toHaveBeenCalledWith('Test Request Sent', { project_id: 'p1', outcome: 'error' })
})

it('no answer at all is said as that', async () => {
  answer = async () => {
    throw new TypeError('Failed to fetch')
  }
  await send()
  expect(screen.getByRole('status')).toHaveTextContent('No answer. Check your connection and try again.')
})

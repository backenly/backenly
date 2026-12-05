/**
 * @jest-environment jsdom
 */
/**
 * The Auth page's user drawer lists the devices the person is signed in on
 * (components/auth/UserSessions.tsx), read-only, in place of a "Sign-in logs"
 * link to Monitoring filtered by an email no log line carries.
 */
import fs from 'fs'
import path from 'path'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { UserSessions } from '@/components/auth/UserSessions'
import { deviceOf, methodWords } from '@/components/auth/sessions-api'

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString()
let answer: { status: number; body: unknown } = { status: 200, body: { sessions: [] } }

beforeEach(() => {
  global.fetch = jest.fn(async () => ({ ok: answer.status < 400, status: answer.status, json: async () => answer.body }) as Response) as unknown as typeof fetch
})

const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })

it('lists each device with when it was signed in, how, and when it ends', async () => {
  answer = {
    status: 200,
    body: {
      sessions: [
        { id: 's1', signedInAt: minutesAgo(120), method: 'password', refreshedAt: minutesAgo(5), endsAt: null, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
        { id: 's2', signedInAt: minutesAgo(30), method: 'otp', refreshedAt: null, endsAt: '2027-01-04T00:00:00.000Z', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' },
      ],
    },
  }
  render(<UserSessions projectId="p1" userId="u1" />)
  await settle()
  expect(global.fetch).toHaveBeenCalledWith('/api/auth/users/u1/sessions', expect.anything())
  expect(screen.getByText('Chrome on macOS')).toBeInTheDocument()
  expect(screen.getByText('Safari on iOS')).toBeInTheDocument()
  const lines = screen.getAllByText(/^Signed in/).map((el) => el.textContent).filter((t) => t !== 'Signed in on')
  expect(lines[0]).toMatch(/with a password · Refreshed .* · No end date$/)
  expect(lines[1]).toMatch(/with an emailed code or link · Ends /)
  // Read-only: nothing in it signs anyone out.
  expect(screen.queryByRole('button')).toBeNull()
})

it('says when the person is signed in nowhere', async () => {
  answer = { status: 200, body: { sessions: [] } }
  render(<UserSessions projectId="p1" userId="u1" />)
  await settle()
  expect(screen.getByText(/No device right now/)).toBeInTheDocument()
})

it('says when the sessions could not be read, and reads again on Try again', async () => {
  answer = { status: 500, body: { error: 'Could not read this user’s sessions.' } }
  render(<UserSessions projectId="p1" userId="u1" />)
  await settle()
  expect(screen.getByText(/Could not read this user’s sessions/)).toBeInTheDocument()
  answer = { status: 200, body: { sessions: [] } }
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await settle()
  expect(screen.getByText(/No device right now/)).toBeInTheDocument()
})

it('names devices and sign-in methods in words', () => {
  expect(deviceOf(null)).toBe('Unknown device')
  expect(deviceOf('curl/8.4.0')).toBe('curl')
  expect(deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0')).toBe('Edge on Windows')
  expect(methodWords('oauth')).toBe('a sign-in provider')
  expect(methodWords(null)).toBeNull()
})

it('the drawer shows the sessions and no longer links to an empty Monitoring view', () => {
  const pane = fs.readFileSync(path.join(process.cwd(), 'components', 'auth', 'UsersPane.tsx'), 'utf8')
  expect(pane).toContain('<UserSessions projectId={projectId} userId={user.id} />')
  expect(pane).not.toContain('Sign-in logs')
  expect(pane).not.toContain('view=logs&type=auth')
})

/**
 * @jest-environment jsdom
 */
/**
 * THE HUMAN CHECK SAYS WHEN IT CANNOT RUN (components/site/TurnstileWidget.tsx)
 * =========================================================================
 * Cloudflare's script is blocked for some visitors, and the form beside it then
 * could not be sent with nothing on the page to say why. Pinned here: a blocked,
 * hanging or failing check shows a message and another try, a check that works
 * shows nothing, and a second try really asks for the script again.
 */
import { act, fireEvent, render, screen } from '@testing-library/react'

process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = 'test-site-key'
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { TurnstileWidget, TURNSTILE_LOAD_TIMEOUT_MS } = require('@/components/site/TurnstileWidget')

const script = () => document.getElementById('cf-turnstile-script') as HTMLScriptElement | null
const message = () => screen.queryByRole('alert')
const flush = () => act(async () => {})

let options: Record<string, (value?: unknown) => void>
const api = {
  render: jest.fn((_el: HTMLElement, opts: any) => {
    options = opts
    return `widget-${api.render.mock.calls.length}`
  }),
  remove: jest.fn(),
  reset: jest.fn(),
}
async function scriptArrives() {
  await act(async () => {
    window.turnstile = api
    window.onloadTurnstileCallback!()
  })
}

beforeEach(async () => {
  jest.useFakeTimers()
  jest.clearAllMocks()
})
afterEach(async () => {
  // Leave no half-loaded script behind for the next test.
  if (script() && !window.turnstile) await act(async () => { script()!.dispatchEvent(new Event('error')) })
  script()?.remove()
  jest.useRealTimers()
})

// The module remembers a script that loaded, so the tests that need it missing come first.
it('says so when the script is blocked, and asks for it again on Try again', async () => {
  const onToken = jest.fn()
  render(<TurnstileWidget onToken={onToken} />)
  const first = script()!
  expect(first.src).toContain('challenges.cloudflare.com')
  expect(message()).toBeNull()

  await act(async () => { first.dispatchEvent(new Event('error')) })
  expect(message()!.textContent).toContain('could not load')
  expect(onToken).toHaveBeenLastCalledWith(null)

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await flush()
  expect(message()).toBeNull()
  expect(script()).not.toBeNull()
  expect(script()).not.toBe(first)
})

it('says so when the script never answers, and clears the message if it arrives late', async () => {
  const onToken = jest.fn()
  const view = render(<TurnstileWidget onToken={onToken} />)
  await act(async () => { jest.advanceTimersByTime(TURNSTILE_LOAD_TIMEOUT_MS - 1) })
  expect(message()).toBeNull()
  await act(async () => { jest.advanceTimersByTime(1) })
  expect(message()).not.toBeNull()

  await scriptArrives()
  expect(message()).toBeNull()
  expect(api.render).toHaveBeenCalledTimes(1)
  act(() => options.callback('token-1'))
  expect(onToken).toHaveBeenLastCalledWith('token-1')
  view.unmount()
  expect(api.remove).toHaveBeenCalledWith('widget-1')
})

it('shows nothing extra when the check works, and stays quiet past the timeout', async () => {
  const onToken = jest.fn()
  render(<TurnstileWidget onToken={onToken} />)
  await flush()
  act(() => options.callback('token-2'))
  await act(async () => { jest.advanceTimersByTime(TURNSTILE_LOAD_TIMEOUT_MS * 2) })
  expect(message()).toBeNull()
  expect(onToken).toHaveBeenLastCalledWith('token-2')
  expect(onToken).not.toHaveBeenCalledWith(null)
})

it('reports a check that errors, and a token from its own retry clears the message', async () => {
  const onToken = jest.fn()
  render(<TurnstileWidget onToken={onToken} />)
  await flush()
  act(() => options['error-callback']('300010'))
  expect(message()).not.toBeNull()
  expect(onToken).toHaveBeenLastCalledWith(null)
  act(() => options.callback('token-3'))
  expect(message()).toBeNull()

  act(() => options['error-callback']('300010'))
  const before = api.render.mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await flush()
  expect(api.render).toHaveBeenCalledTimes(before + 1)
})

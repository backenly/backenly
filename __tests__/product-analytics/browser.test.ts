/**
 * @jest-environment jsdom
 */
/**
 * PRODUCT ANALYTICS IN THE BROWSER (lib/product-analytics, lib/consent.ts)
 * =======================================================================
 * The promise on the cookie card is "Analytics only if you agree". What keeps
 * it, pinned here:
 *
 *   - without a yes (no choice, a no, an older version's yes) track() sends
 *     nothing and keeps nothing for later;
 *   - with a yes, events wait in memory for the provider and are dropped if the
 *     yes is withdrawn before it arrives;
 *   - an account is identified by id and plan, never by name or email;
 *   - an error's words are sent only from pages whose errors cannot quote a
 *     customer's data;
 *   - withdrawing consent removes Mixpanel's cookies and storage too;
 *   - the friction watchers report element roles, never text, and never watch
 *     form fields.
 */
import { CONSENT_COOKIE, clearAnalyticsStorage, saveConsent } from '@/lib/consent'
import {
  __resetAnalyticsForTests,
  identifyAccount,
  MAX_PENDING,
  registerAnalyticsSink,
  resetAnalyticsIdentity,
  track,
  trackErrorShown,
  type AnalyticsSink,
} from '@/lib/product-analytics/client'
import { rememberPage } from '@/lib/product-analytics/surface'
import { describeTarget, watchAlerts, watchClientErrors, watchDeadClicks, watchRageClicks } from '@/lib/product-analytics/friction'

function clearCookies() {
  for (const part of document.cookie.split('; ')) {
    const name = part.split('=')[0]
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`
  }
}

function sink() {
  const calls: Array<[string, ...unknown[]]> = []
  const target: AnalyticsSink = {
    track: (event, properties) => calls.push(['track', event, properties]),
    identify: (userId, traits) => calls.push(['identify', userId, traits]),
    reset: () => calls.push(['reset']),
  }
  return { target, calls }
}

function goTo(path: string) {
  window.history.replaceState(null, '', path)
}

const PROJECT = 'cm3x9k2l80000abcd1234efgh'

beforeEach(() => {
  clearCookies()
  window.localStorage.clear()
  window.sessionStorage.clear()
  __resetAnalyticsForTests()
  goTo('/')
})

describe('consent gates every event', () => {
  it('sends nothing without a choice, and keeps nothing for later', () => {
    const { target, calls } = sink()
    track('Signup Started', { method: 'email' })
    registerAnalyticsSink(target)
    saveConsent(true)
    expect(calls).toEqual([])
  })

  it('sends nothing after a no', () => {
    saveConsent(false)
    const { target, calls } = sink()
    registerAnalyticsSink(target)
    track('Signup Started', { method: 'email' })
    identifyAccount({ id: 'user_123456' })
    expect(calls).toEqual([])
  })

  it('does not honour a yes given under consent version 1, before Mixpanel was asked about', () => {
    document.cookie = `${CONSENT_COOKIE}=${encodeURIComponent(JSON.stringify({ version: 1, analytics: true }))}; Path=/`
    const { target, calls } = sink()
    registerAnalyticsSink(target)
    track('Signup Started', { method: 'email' })
    expect(calls).toEqual([])
  })

  it('sends after a yes, with undeclared properties dropped', () => {
    saveConsent(true)
    const { target, calls } = sink()
    registerAnalyticsSink(target)
    track('Project Created', { project_id: PROJECT, region: 'ap-south-1', name: 'Payroll' } as never)
    expect(calls).toEqual([['track', 'Project Created', { project_id: PROJECT, region: 'ap-south-1' }]])
  })

  it('stays silent on the founder console', () => {
    saveConsent(true)
    const { target, calls } = sink()
    registerAnalyticsSink(target)
    goTo('/admin/users/abc')
    track('Signed Out')
    expect(calls).toEqual([])
  })

  it('holds early events in memory for the provider, at most MAX_PENDING', () => {
    saveConsent(true)
    for (let i = 0; i < MAX_PENDING + 10; i++) track('Signed Out')
    const { target, calls } = sink()
    registerAnalyticsSink(target)
    expect(calls).toHaveLength(MAX_PENDING)
  })

  it('drops held events when the yes is withdrawn before the provider arrives', () => {
    saveConsent(true)
    track('Signed Out')
    saveConsent(false)
    const { target, calls } = sink()
    registerAnalyticsSink(target)
    expect(calls).toEqual([])
  })
})

describe('identity', () => {
  it('identifies by account id and plan, never name or email, once per account', () => {
    saveConsent(true)
    const { target, calls } = sink()
    registerAnalyticsSink(target)
    const account = {
      id: 'user_123456',
      email: 'jane@example.com',
      name: 'Jane',
      tier: 'BUILDER',
      provider: 'google',
      createdAt: '2026-11-02T10:00:00.000Z',
      projectsCount: 2,
      emailVerified: true,
    }
    identifyAccount(account)
    identifyAccount(account)
    expect(calls).toEqual([
      [
        'identify',
        'user_123456',
        { plan: 'pro', provider: 'google', signed_up_on: '2026-11-02', projects: 2, email_verified: true },
      ],
    ])
    expect(JSON.stringify(calls)).not.toMatch(/jane/i)
  })

  it('forgets the account on sign-out, so the next one is identified afresh', () => {
    saveConsent(true)
    const { target, calls } = sink()
    registerAnalyticsSink(target)
    identifyAccount({ id: 'user_123456', tier: 'SANDBOX' })
    resetAnalyticsIdentity()
    identifyAccount({ id: 'user_123456', tier: 'SANDBOX' })
    expect(calls.map((call) => call[0])).toEqual(['identify', 'reset', 'identify'])
  })
})

describe('errors shown', () => {
  it("sends an error's words from sign-in, redacted", () => {
    saveConsent(true)
    const { target, calls } = sink()
    registerAnalyticsSink(target)
    goTo('/auth/login')
    trackErrorShown('alert', 'No account for jane@example.com')
    expect(calls[0][2]).toMatchObject({ surface: 'auth', section: 'login', kind: 'alert', message: 'No account for [email]' })
  })

  it('sends only that an error appeared in the database section', () => {
    saveConsent(true)
    const { target, calls } = sink()
    registerAnalyticsSink(target)
    const path = `/app/projects/${PROJECT}/database`
    goTo(path)
    rememberPage(path, { surface: 'console', section: 'database', route: '/app/projects/[id]/database', projectId: PROJECT })
    trackErrorShown('alert', 'Key (email)=(jane@example.com) already exists')
    expect(calls[0][2]).toEqual({ surface: 'console', section: 'database', route: '/app/projects/[id]/database', kind: 'alert' })
  })
})

describe('withdrawing consent', () => {
  it("removes Mixpanel's cookie and its local and session storage, and nothing of Backenly's", () => {
    document.cookie = 'mp_0123abcd_mixpanel=%7B%7D; Path=/'
    window.localStorage.setItem('mp_0123abcd_mixpanel', '{}')
    window.localStorage.setItem('__mpq_0123abcd_ev', '[]')
    window.localStorage.setItem('__mp_opt_in_out_0123abcd', '1')
    window.sessionStorage.setItem('mp_tab_id_0123abcd', 'x')
    window.localStorage.setItem('auth-token', 'kept')
    clearAnalyticsStorage()
    expect(document.cookie).not.toContain('mp_')
    expect(Object.keys(window.localStorage)).toEqual(['auth-token'])
    expect(Object.keys(window.sessionStorage)).toEqual([])
  })
})

describe('friction watchers', () => {
  afterEach(() => {
    jest.useRealTimers()
    document.body.innerHTML = ''
  })

  it('describes a clicked element by role or tag and its data-analytics-id, never its words', () => {
    document.body.innerHTML = '<div data-analytics-id="create-table"><button aria-label="Delete customers">Delete customers</button></div>'
    const button = document.querySelector('button')!
    expect(describeTarget(button)).toEqual({ target: 'button', target_id: 'create-table' })
  })

  it('reports three quick clicks on one spot once, and ignores clicks in a form field', () => {
    document.body.innerHTML = '<button>Go</button><input />'
    const onRage = jest.fn()
    const stop = watchRageClicks(onRage)
    const button = document.querySelector('button')!
    for (let i = 0; i < 4; i++) button.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }))
    const input = document.querySelector('input')!
    for (let i = 0; i < 4; i++) input.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 50 }))
    stop()
    expect(onRage).toHaveBeenCalledTimes(1)
    expect(onRage.mock.calls[0][0]).toBe(button)
  })

  it('reports a click after which nothing changed, and not one that changed the page', async () => {
    jest.useFakeTimers()
    document.body.innerHTML = '<button id="dead">Nothing</button><button id="live">Something</button>'
    const onDead = jest.fn()
    const stop = watchDeadClicks(onDead, { waitMs: 500 })

    document.getElementById('dead')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    jest.advanceTimersByTime(600)
    expect(onDead).toHaveBeenCalledTimes(1)

    const live = document.getElementById('live')!
    live.addEventListener('click', () => document.body.appendChild(document.createElement('p')))
    live.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve() // MutationObserver callbacks run as microtasks
    jest.advanceTimersByTime(600)
    stop()
    expect(onDead).toHaveBeenCalledTimes(1)
  })

  it('reports each message an alert shows once', async () => {
    const onAlert = jest.fn()
    const stop = watchAlerts(onAlert)
    const alert = document.createElement('p')
    alert.setAttribute('role', 'alert')
    alert.textContent = 'The project could not be created.'
    document.body.appendChild(alert)
    await Promise.resolve()
    alert.textContent = 'The project could not be created.'
    await Promise.resolve()
    alert.textContent = 'Try again in a moment.'
    await Promise.resolve()
    stop()
    expect(onAlert.mock.calls.map((call) => call[1])).toEqual(['The project could not be created.', 'Try again in a moment.'])
  })

  it('reports each distinct script error once, up to a cap', () => {
    const onError = jest.fn()
    const stop = watchClientErrors(onError, { max: 2 })
    const fire = (message: string) => window.dispatchEvent(new ErrorEvent('error', { message, error: new TypeError(message) }))
    fire('a is undefined')
    fire('a is undefined')
    fire('b is undefined')
    fire('c is undefined')
    window.dispatchEvent(new ErrorEvent('error', { message: 'Script error.' }))
    stop()
    expect(onError.mock.calls).toEqual([
      ['TypeError', 'a is undefined'],
      ['TypeError', 'b is undefined'],
    ])
  })
})

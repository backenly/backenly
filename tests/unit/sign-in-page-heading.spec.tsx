/**
 * @jest-environment node
 */
/**
 * The sign-in page's first HTML names it.
 *
 * The audit's crawl (5 Dec) read /login, which opens /auth/login, with no h1
 * and the site's general title, "Backenly | The Autonomous Backend Platform".
 * The page's form reads the query string (useSearchParams), so on a
 * prerendered route Next.js renders it in the browser, and the first HTML is
 * the closest Suspense fallback
 * (node_modules/next/dist/docs/01-app/03-api-reference/04-functions/use-search-params.md,
 * "Prerendering"). That fallback was a bare loading screen. Here the form
 * suspends as it does in a prerender, and the HTML must carry the page's own
 * heading; the route's layout gives it a title of its own. The password reset
 * page had the same fallback.
 */
import { renderToString } from 'react-dom/server'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), back: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/auth/login',
  // A prerender has no query string yet: the hook suspends the form.
  useSearchParams: () => {
    throw new Promise(() => {})
  },
}))

const LoginPage = require('@/app/auth/login/page').default
const ForgotPasswordPage = require('@/app/auth/forgot-password/page').default

/** Text with every tag removed, applied until nothing changes. */
function textOf(html: string): string {
  let text = html
  let before: string
  do {
    before = text
    text = text.replace(/<[^>]*>/g, '')
  } while (text !== before)
  return text.trim()
}

function headings(html: string): string[] {
  return [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/g)].map((m) => textOf(m[1]))
}

describe('the first HTML of the sign-in pages', () => {
  it('sign-in carries its heading before the form is rendered', () => {
    expect(headings(renderToString(<LoginPage />))).toEqual(['Sign in to Backenly'])
  })

  it('password reset carries its heading too', () => {
    expect(headings(renderToString(<ForgotPasswordPage />))).toEqual(['Reset your password'])
  })
})

describe('their titles', () => {
  it('are their own, not the site title', () => {
    expect(require('@/app/auth/login/layout').metadata.title).toBe('Sign in')
    expect(require('@/app/auth/forgot-password/layout').metadata.title).toBe('Reset your password')
  })
})

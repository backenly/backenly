import type { Metadata } from 'next'

// The page is a client component, so its title is set here: "Sign in | Backenly"
// through the root layout's template, rather than the site's general title.
export const metadata: Metadata = {
  title: 'Sign in',
}

export default function SignInLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}

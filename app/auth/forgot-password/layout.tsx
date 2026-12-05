import type { Metadata } from 'next'

// The page is a client component, so its title is set here: "Reset your
// password | Backenly" through the root layout's template.
export const metadata: Metadata = {
  title: 'Reset your password',
}

export default function ResetPasswordLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}

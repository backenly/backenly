'use client'

/**
 * OrgShell: the account-level frame (IA restructure §5).
 *
 * Projects, Usage, Members, Billing, then Help (Support and the docs), with
 * Settings and the plan at the foot, in the same frame as the project
 * workspace (ConsoleFrame) so the two levels read as one product. The bar here
 * carries no project switcher and no environment, because there is no project
 * in scope: brand, the account, search, and the account menu.
 */

import { type ReactNode } from 'react'
import { usePathname } from 'next/navigation'
import { BookOpen, Compass, FolderKanban, Gauge, Users, CreditCard, LifeBuoy, Settings } from 'lucide-react'
import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import { useOrgHrefs } from '@cloud/org-routing'
import {
  AccountMenu,
  AccountScope,
  BrandHome,
  ConsoleBar,
  ConsoleFrame,
  Crumb,
  MobileNavButton,
  NavGroup,
  NavItem,
  SearchTrigger,
  SidebarNav,
  SidebarPlan,
} from './ConsoleChrome'

/**
 * Members and Billing are Cloud surfaces: their pages and APIs live in the
 * private overlay, so a public build that listed them would offer a menu item
 * routing to a page it does not contain. CLOUD_CONTROL_PLANE is a build-time
 * constant that is true exactly when those files are present. It gates
 * PRESENTATION only; every access decision stays server-side.
 *
 * Backenly Cloud scopes Projects, Usage, Members and Billing to an
 * organization (/app/org/[orgId]...), so their hrefs come from `useOrgHrefs`
 * and their active row matches both shapes.
 */
const ORG_ROOT = /^\/app\/org\/[^/]+\/?$/
const ORG_MEMBERS = /^\/app\/org\/[^/]+\/members/
const ORG_USAGE = /^\/app\/org\/[^/]+\/usage/
const ORG_BILLING = /^\/app\/org\/[^/]+\/billing/

const NAV = [
  { id: 'projects', title: 'Projects',          icon: FolderKanban, match: (p: string) => p === '/app' || p === '/app/' || ORG_ROOT.test(p) },
  // Usage is a billing-cycle surface: it reads /api/billing/usage (overlay-only)
  // and renders consumption against plan ceilings. A self-hosted deployment has
  // no billing cycle and no ceilings — every self-host entitlement is null —
  // so the page could only ever show bars against infinity, and in the public
  // build it showed "Could not load usage data" because its endpoint is absent.
  ...(CLOUD_CONTROL_PLANE
    ? ([
        { id: 'usage',    title: 'Usage',             icon: Gauge,        match: (p: string) => p.startsWith('/app/usage') || ORG_USAGE.test(p) },
        { id: 'members',  title: 'Members',           icon: Users,        match: (p: string) => p.startsWith('/app/members') || ORG_MEMBERS.test(p) },
        { id: 'billing',  title: 'Billing', icon: CreditCard,   match: (p: string) => p.startsWith('/app/billing') || ORG_BILLING.test(p) },
      ] as const)
    : ([] as const)),
  // HIDDEN 2026-07-19 — referral program parked for now. Backend (signup ?ref=,
  // /api/referral, credit grants) still works; to restore, add a row here with
  // the Gift icon, and REFERRAL_HIDDEN in app/app/referral/page.tsx.
] as const

/**
 * Where to get help, kept together and in the same place on every account
 * page. Support is Cloud-gated for the same reason as Usage: behind the form
 * is Backenly's support team, which a self-hosted deployment does not have.
 * Cases belong to the person, not an organization, so its href is static.
 * The docs are public on Backenly Cloud; a self-hosted build serves no /docs
 * (middleware sends marketing paths to /app), so it links to backenly.com's.
 * Introduction (onboarding, 2026-12-02) opens the introduction again on this
 * organization's Projects page (`?intro=welcome`); it is Cloud's, since what it
 * says (regions, the Free plan) is Cloud's.
 */
const HELP = [
  ...(CLOUD_CONTROL_PLANE
    ? ([{ id: 'support', title: 'Support', icon: LifeBuoy, href: '/app/support', external: false, match: (p: string) => p.startsWith('/app/support') }] as const)
    : ([] as const)),
  {
    id: 'docs',
    title: 'Documentation',
    icon: BookOpen,
    href: CLOUD_CONTROL_PLANE ? '/docs' : 'https://backenly.com/docs',
    external: true,
    match: () => false,
  },
] as const

export function OrgShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? ''
  const orgHrefs = useOrgHrefs()
  // Settings is the organization's own (name, owner, deletion) when there is
  // an organization, the way Vercel's team sidebar does it; the person's own
  // account settings stay in the avatar menu. A self-hosted build has no
  // organizations, so it keeps the account page.
  const orgBase = orgHrefs.projects.startsWith('/app/org/') ? orgHrefs.projects : null
  const settingsHref = orgBase ? `${orgBase}/settings` : '/app/settings'
  const settingsActive = orgBase ? pathname.startsWith(`${orgBase}/settings`) : pathname.startsWith('/app/settings')
  // Org-scoped surfaces take their hrefs from the org-routing seam.
  const hrefOf = (item: (typeof NAV)[number]) => orgHrefs[item.id as keyof typeof orgHrefs]

  const bar = (
    <ConsoleBar>
      <MobileNavButton />
      <BrandHome />
      <Crumb />
      {/* The same scope chip the project bar shows: the organization (a
          switcher on Cloud) and the account's real plan. */}
      <AccountScope />
      <div className="ml-auto flex items-center gap-1.5">
        <SearchTrigger />
        <AccountMenu />
      </div>
    </ConsoleBar>
  )

  const sidebar = (
    <SidebarNav
      footer={
        <>
          <SidebarPlan billingHref={orgHrefs.billing} />
          <ul>
            <NavItem href={settingsHref} icon={Settings} label="Settings" active={settingsActive} />
          </ul>
        </>
      }
    >
      <NavGroup first>
        {NAV.map((item) => (
          <NavItem key={item.id} href={hrefOf(item)} icon={item.icon} label={item.title} active={item.match(pathname)} />
        ))}
      </NavGroup>
      <NavGroup label="Help">
        {HELP.map((item) => (
          <NavItem
            key={item.id}
            href={item.href}
            icon={item.icon}
            label={item.title}
            active={item.match(pathname)}
            external={item.external}
          />
        ))}
        {CLOUD_CONTROL_PLANE && (
          <NavItem href={`${orgHrefs.projects}?intro=welcome`} icon={Compass} label="Introduction" active={false} />
        )}
      </NavGroup>
    </SidebarNav>
  )

  return (
    <ConsoleFrame bar={bar} sidebar={sidebar} drawerLabel="Account navigation">
      {children}
    </ConsoleFrame>
  )
}

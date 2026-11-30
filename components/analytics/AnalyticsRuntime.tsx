'use client'

import { Suspense, useEffect, useRef } from 'react'
import { useParams, usePathname } from 'next/navigation'
import { sharedRead } from '@/lib/client/shared-read'
import { identifyAccount, track, trackErrorShown } from '@/lib/product-analytics/client'
import {
  describeTarget,
  watchAlerts,
  watchClientErrors,
  watchDeadClicks,
  watchRageClicks,
} from '@/lib/product-analytics/friction'
import {
  describePath,
  isUntrackedPath,
  messageAllowedOn,
  rememberPage,
  whereNow,
} from '@/lib/product-analytics/surface'

/**
 * What product analytics records on every page, without any page asking:
 *
 *   - a page view on each navigation, with the page's surface, section and
 *     route template (lib/product-analytics/surface.ts), and the project id on
 *     a project's pages;
 *   - on the console, the signed-in account's id and plan, so a journey can be
 *     followed across visits (never its name or email address);
 *   - rage clicks, dead clicks, uncaught script errors, and the error messages
 *     the page shows (lib/product-analytics/friction.ts); an error's words only
 *     where they cannot quote a customer's data (messageAllowedOn below).
 *
 * Mounted by the Cloud overlay's analytics mount, which app/layout.tsx renders
 * only inside <ConsentGate>: before a yes in Cookie preferences, after a no and
 * under Global Privacy Control this component does not exist, and every track()
 * would refuse anyway. A self-hosted install never mounts it.
 */
function Runtime() {
  const pathname = usePathname()
  const params = useParams()
  const lastViewed = useRef<string | null>(null)

  useEffect(() => {
    if (!pathname || isUntrackedPath(pathname)) return
    const page = describePath(pathname, (params ?? {}) as Record<string, string | string[]>)
    rememberPage(pathname, page)
    // One view per navigation: params get a new identity on re-renders that are not navigations.
    if (lastViewed.current === pathname) return
    lastViewed.current = pathname

    track('Page Viewed', {
      surface: page.surface,
      section: page.section,
      route: page.route,
      ...(page.projectId ? { project_id: page.projectId } : {}),
    })

    // The console is only reachable signed in, and its own chrome reads the
    // same profile (useMe in components/shell/ConsoleChrome.tsx): sharedRead
    // joins that request rather than making another.
    if (page.surface === 'console') {
      sharedRead('/api/auth/me')
        .then((res) => {
          const account = res.ok ? res.data?.user : null
          if (account?.id) identifyAccount(account)
        })
        .catch(() => {})
    }
  }, [pathname, params])

  // Attached at once, not when the provider arrives: its script loads after this
  // mounts, and track() holds the first events in memory until it does.
  useEffect(() => {
    const report = (event: 'Rage Click' | 'Dead Click') => (element: Element) => {
      if (isUntrackedPath(window.location.pathname)) return
      track(event, { ...whereNow(), ...describeTarget(element) })
    }
    const stopRage = watchRageClicks(report('Rage Click'))
    const stopDead = watchDeadClicks(report('Dead Click'))
    const stopErrors = watchClientErrors((name, message) => {
      const where = whereNow()
      track('Client Error', { ...where, error_name: name, ...(messageAllowedOn(where) ? { message } : {}) })
    })
    const stopAlerts = watchAlerts((_alert, text) => trackErrorShown('alert', text))
    return () => {
      stopRage()
      stopDead()
      stopErrors()
      stopAlerts()
    }
  }, [])

  return null
}

export function AnalyticsRuntime() {
  // useParams can suspend under cacheComponents; a boundary keeps that from
  // ever holding up the page this sits beside.
  return (
    <Suspense fallback={null}>
      <Runtime />
    </Suspense>
  )
}

export default AnalyticsRuntime

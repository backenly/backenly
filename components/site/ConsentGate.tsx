'use client'

import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { analyticsAllowed, clearAnalyticsStorage, CONSENT_EVENT } from '@/lib/consent'

function subscribe(onChange: () => void) {
  window.addEventListener(CONSENT_EVENT, onChange)
  return () => window.removeEventListener(CONSENT_EVENT, onChange)
}

/**
 * Renders the analytics initializer (app/layout.tsx wraps the Cloud mount in
 * this) only once analytics are allowed, so before a choice, after "Reject
 * all", and under Global Privacy Control, neither Amplitude's nor Mixpanel's
 * code loads.
 *
 * Withdrawing consent after analytics started clears both providers' cookies
 * and storage and reloads the page, so the SDKs already in memory go with it.
 * Identifiers left from before this choice existed are cleared too, and so is
 * a yes from an older consent version (lib/consent.ts CONSENT_VERSION), which
 * reads as no choice.
 */
export function ConsentGate({ children }: { children: ReactNode }) {
  const allowed = useSyncExternalStore(subscribe, () => analyticsAllowed(), () => false)
  const started = useRef(false)

  useEffect(() => {
    if (allowed) {
      started.current = true
      return
    }
    clearAnalyticsStorage()
    if (started.current) window.location.reload()
  }, [allowed])

  return allowed ? <>{children}</> : null
}

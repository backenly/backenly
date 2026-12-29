'use client'

/**
 * Cloudflare Turnstile widget.
 *
 * Renders nothing at all when NEXT_PUBLIC_TURNSTILE_SITE_KEY is unset, so the
 * signup form is unchanged until the keys exist. The server mirrors this: it
 * only enforces once TURNSTILE_SECRET_KEY is present. Both halves have to be
 * configured for the gate to close, and neither half breaks on its own.
 *
 * For the large majority of visitors this is a non-interactive check — no image
 * grids, no "select all the buses". It renders a small status strip and clears
 * itself.
 *
 * Some visitors never get it at all: an ad blocker, a company network or a VPN
 * stops Cloudflare's script, and the widget used to stay an empty space beside a
 * form that could not be sent. So a check that fails to load, or reports an
 * error, says so here and offers another try. A slow one that does arrive clears
 * the message by itself.
 */

import { useEffect, useRef, useState } from 'react'

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: Record<string, unknown>) => string
      remove: (id: string) => void
      reset: (id?: string) => void
    }
    onloadTurnstileCallback?: () => void
  }
}

const SCRIPT_ID = 'cf-turnstile-script'
const SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onloadTurnstileCallback'

export const TURNSTILE_SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || ''
export const isTurnstileEnabled = Boolean(TURNSTILE_SITE_KEY)

/** How long the check may take to appear before the visitor is told it has not. */
export const TURNSTILE_LOAD_TIMEOUT_MS = 10_000

interface TurnstileWidgetProps {
  /** Receives the solve token, or null when it expires / errors out. */
  onToken: (token: string | null) => void
  /** Rendered inside an auth card, so dark is the only sensible default. */
  theme?: 'dark' | 'light' | 'auto'
  className?: string
}

let scriptLoad: Promise<void> | null = null

/** Load Cloudflare's script once, however many widgets ask. A failed load is forgotten, so the next ask tries again. */
function loadTurnstile(): Promise<void> {
  if (window.turnstile) return Promise.resolve()
  scriptLoad ??= new Promise<void>((resolve, reject) => {
    window.onloadTurnstileCallback = () => resolve()
    const script = document.createElement('script')
    script.id = SCRIPT_ID
    script.src = SCRIPT_SRC
    script.async = true
    script.defer = true
    script.onerror = () => {
      forgetScript()
      reject(new Error('The Turnstile script did not load'))
    }
    document.head.appendChild(script)
  })
  return scriptLoad
}

function forgetScript() {
  document.getElementById(SCRIPT_ID)?.remove()
  scriptLoad = null
}

export function TurnstileWidget({ onToken, theme = 'dark', className }: TurnstileWidgetProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // Held in a ref so re-renders of the parent never re-run the render effect —
  // remounting the widget mid-solve is what causes duplicate-token errors.
  const onTokenRef = useRef(onToken)
  onTokenRef.current = onToken

  useEffect(() => {
    if (!isTurnstileEnabled) return
    let mounted = true
    let widgetId: string | null = null
    const fail = () => {
      if (!mounted) return
      setFailed(true)
      onTokenRef.current(null)
    }
    const slow = window.setTimeout(fail, TURNSTILE_LOAD_TIMEOUT_MS)

    loadTurnstile()
      .then(() => {
        if (!mounted || !containerRef.current || !window.turnstile) return
        widgetId = window.turnstile.render(containerRef.current, {
          sitekey: TURNSTILE_SITE_KEY,
          theme,
          size: 'flexible',
          callback: (token: string) => {
            setFailed(false)
            onTokenRef.current(token)
          },
          'expired-callback': () => onTokenRef.current(null),
          // Cloudflare retries by itself after an error; a later token clears the message.
          'error-callback': fail,
        })
        window.clearTimeout(slow)
        setFailed(false)
      })
      .catch(() => {
        window.clearTimeout(slow)
        fail()
      })

    return () => {
      mounted = false
      window.clearTimeout(slow)
      if (widgetId && window.turnstile) {
        try {
          window.turnstile.remove(widgetId)
        } catch {
          // Widget already torn down by a navigation — nothing to clean up.
        }
      }
    }
  }, [theme, attempt])

  if (!isTurnstileEnabled) return null

  const retry = () => {
    // A script still hanging would keep every later try waiting on it.
    if (!window.turnstile) forgetScript()
    setFailed(false)
    setAttempt((n) => n + 1)
  }

  return (
    <div className={className}>
      <div ref={containerRef} />
      {failed && (
        <div role="alert" className="rounded-lg border border-amber-300/25 bg-amber-300/[0.06] px-4 py-3 text-[13px] leading-[1.55] text-amber-100">
          <p>
            The security check could not load. An ad blocker, VPN or network filter may be blocking
            challenges.cloudflare.com. Allow it for this page, or switch networks, then try again.
          </p>
          <button
            type="button"
            onClick={retry}
            className="mt-2 rounded-[3px] font-medium text-white underline decoration-white/40 underline-offset-4 hover:decoration-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            Try again
          </button>
        </div>
      )}
    </div>
  )
}

/** Reset the active widget so a new token can be issued after a failed submit. */
export function resetTurnstile() {
  try {
    window.turnstile?.reset()
  } catch {
    // No widget mounted.
  }
}

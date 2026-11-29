/**
 * Signals that someone is stuck, read from the page without reading what it says.
 *
 *   rage clicks    three or more clicks on one spot within a second: the thing
 *                  under the pointer did not respond the way the person expected
 *   dead clicks    a click on something that looks clickable, after which the
 *                  page did not change at all within a second
 *   script errors  an uncaught exception or rejected promise, which can leave a
 *                  page half-working without anything on screen saying so
 *
 * What a click reports is the clicked element's role or tag and, where a
 * developer marked it, its data-analytics-id: never its text, its label, its
 * value or the text around it. Form fields are skipped entirely, so nothing
 * here can observe typing. Script errors pass their message on, and
 * lib/product-analytics/sanitize.ts redacts it before it leaves the browser.
 *
 * Each watcher returns its own teardown, and none of them sends anything: they
 * call back, and components/analytics/AnalyticsRuntime.tsx decides what to
 * record, through the consent-checked track().
 */

const INTERACTIVE = [
  'a[href]',
  'button',
  'summary',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
].join(', ')

/** Where clicking is how a person types, selects or focuses: never watched. */
const FIELDS = 'input, textarea, select, option, label, [contenteditable=""], [contenteditable="true"]'

/** Clicks whose effect happens outside this page, so an unchanged page is expected. */
const LEAVES_THE_PAGE = 'a[target="_blank"], a[download], a[href^="mailto:"], a[href^="tel:"], [data-analytics-ignore]'

const ROLE = /^[a-z]{1,24}$/
const TAG = /^[a-z][a-z0-9-]{0,31}$/

export interface ClickTarget {
  /** The element's ARIA role, or its tag when it has none. */
  target: string
  /** The nearest data-analytics-id, when a developer marked the control. */
  target_id?: string
}

/** What was clicked, without a word of what it says. */
export function describeTarget(element: Element): ClickTarget {
  const control = element.closest(INTERACTIVE) ?? element
  const role = control.getAttribute('role')
  const tag = control.tagName.toLowerCase()
  const target = role && ROLE.test(role) ? role : TAG.test(tag) ? tag : 'element'
  const marked = element.closest('[data-analytics-id]')?.getAttribute('data-analytics-id')
  return marked ? { target, target_id: marked } : { target }
}

function inField(element: Element): boolean {
  return element.closest(FIELDS) !== null
}

function hasSelection(): boolean {
  try {
    return (window.getSelection()?.toString() ?? '').length > 0
  } catch {
    return false
  }
}

export interface RageClickOptions {
  clicks?: number
  withinMs?: number
  /** How far apart, in CSS pixels, clicks can land and still be "the same spot". */
  radius?: number
}

export function watchRageClicks(
  onRage: (element: Element) => void,
  { clicks = 3, withinMs = 1000, radius = 30 }: RageClickOptions = {},
): () => void {
  let recent: Array<{ at: number; x: number; y: number }> = []
  let lastReport = -Infinity

  const onClick = (event: MouseEvent) => {
    const element = event.target instanceof Element ? event.target : null
    if (!element || inField(element)) return
    const at = Date.now()
    recent = recent.filter(
      (click) => at - click.at <= withinMs && Math.hypot(click.x - event.clientX, click.y - event.clientY) <= radius,
    )
    recent.push({ at, x: event.clientX, y: event.clientY })
    if (recent.length < clicks || at - lastReport <= withinMs) return
    // A triple click that selects a paragraph is reading, not rage.
    if (hasSelection()) return
    lastReport = at
    recent = []
    onRage(element)
  }

  document.addEventListener('click', onClick, { capture: true })
  return () => document.removeEventListener('click', onClick, { capture: true })
}

function looksClickable(element: Element): boolean {
  if (element.closest(INTERACTIVE)) return true
  try {
    return window.getComputedStyle(element).cursor === 'pointer'
  } catch {
    return false
  }
}

export interface DeadClickOptions {
  /** How long the page has to change before the click counts as dead. */
  waitMs?: number
}

export function watchDeadClicks(
  onDead: (element: Element) => void,
  { waitMs = 1000 }: DeadClickOptions = {},
): () => void {
  let observing: { observer: MutationObserver; timer: number } | null = null

  const onClick = (event: MouseEvent) => {
    const element = event.target instanceof Element ? event.target : null
    // One click watched at a time: a second click during the wait is its own signal (a rage click), not a new test.
    if (!element || observing || inField(element) || element.closest(LEAVES_THE_PAGE)) return
    if (!looksClickable(element)) return

    const href = window.location.href
    const focused = document.activeElement
    let changed = false
    const observer = new MutationObserver(() => {
      changed = true
    })
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
    const timer = window.setTimeout(() => {
      observer.disconnect()
      observing = null
      const unchanged = !changed && window.location.href === href && document.activeElement === focused
      if (unchanged && element.isConnected) onDead(element)
    }, waitMs)
    observing = { observer, timer }
  }

  document.addEventListener('click', onClick, { capture: true })
  return () => {
    document.removeEventListener('click', onClick, { capture: true })
    if (observing) {
      observing.observer.disconnect()
      window.clearTimeout(observing.timer)
      observing = null
    }
  }
}

export interface AlertOptions {
  /** The most error messages reported per page load. */
  max?: number
}

/**
 * Error messages as the page announces them. Every error display in the console
 * is an element with role="alert" (components/console/states.tsx and the forms'
 * own), which is how a screen reader hears it, so watching that role finds them
 * all without each form reporting for itself. Each distinct message an element
 * shows is reported once.
 *
 * This reads the alert's text, and only the alert's: AnalyticsRuntime decides
 * whether the text may be sent at all on the current page.
 */
export function watchAlerts(
  onAlert: (element: Element, text: string) => void,
  { max = 20 }: AlertOptions = {},
): () => void {
  const lastShown = new WeakMap<Element, string>()
  let reported = 0

  const consider = (alert: Element) => {
    if (reported >= max) return
    const text = (alert.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (!text || lastShown.get(alert) === text) return
    lastShown.set(alert, text)
    reported++
    onAlert(alert, text)
  }

  // Cheap on a busy page: each mutation looks UP from its target for an alert
  // whose text changed, and only newly added subtrees are searched DOWN.
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement
      const enclosing = target?.closest('[role="alert"]')
      if (enclosing) consider(enclosing)
      for (const added of Array.from(mutation.addedNodes)) {
        if (!(added instanceof Element)) continue
        if (added.matches('[role="alert"]')) consider(added)
        for (const inner of Array.from(added.querySelectorAll('[role="alert"]'))) consider(inner)
      }
    }
  })
  observer.observe(document.body, { subtree: true, childList: true, characterData: true })
  // An alert already on the page when this starts (a server-rendered error) counts too.
  for (const existing of Array.from(document.querySelectorAll('[role="alert"]'))) consider(existing)
  return () => observer.disconnect()
}

export interface ClientErrorOptions {
  /** The most distinct errors reported per page load: a loop that throws must not become a flood. */
  max?: number
}

/** Uncaught errors and unhandled rejections, each distinct one reported once. */
export function watchClientErrors(
  onError: (name: string, message: string) => void,
  { max = 5 }: ClientErrorOptions = {},
): () => void {
  const seen = new Set<string>()

  const report = (name: string, message: string) => {
    const key = `${name}:${message}`
    if (seen.has(key) || seen.size >= max) return
    seen.add(key)
    onError(name, message)
  }

  const nameOf = (error: unknown) =>
    error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,47}$/.test(error.name) ? error.name : 'Error'

  const onWindowError = (event: ErrorEvent) => {
    // "Script error." is a cross-origin script's error with its details withheld: nothing to learn from.
    if (!event.error && (!event.message || /^Script error\.?$/.test(event.message))) return
    report(nameOf(event.error), String(event.error?.message ?? event.message ?? ''))
  }
  const onRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason
    report(nameOf(reason), reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '')
  }

  window.addEventListener('error', onWindowError)
  window.addEventListener('unhandledrejection', onRejection)
  return () => {
    window.removeEventListener('error', onWindowError)
    window.removeEventListener('unhandledrejection', onRejection)
  }
}

/**
 * The one door product analytics events leave through.
 *
 * Product code calls track('Project Created', { project_id }). This file:
 *
 *   1. asks lib/consent.ts first, on every call. Without an explicit yes in
 *      Cookie preferences the call returns there: nothing is queued, stored or
 *      sent, and Global Privacy Control counts as no. There is deliberately no
 *      path around this check;
 *   2. stays silent on the founder console (/admin), as Amplitude does;
 *   3. holds each property to the kind lib/product-analytics/events.ts gives it
 *      (lib/product-analytics/sanitize.ts), dropping whatever is undeclared or
 *      does not fit;
 *   4. hands what is left to the sink the Cloud overlay registered.
 *
 * The sink is the provider (Mixpanel, in Backenly Cloud). A self-hosted install
 * registers none, so every call there ends at step 4 with nothing to call.
 *
 * Events fired while consent is given but before the provider's script has
 * finished loading wait in memory (never in storage), at most MAX_PENDING of
 * them, and are dropped if consent is withdrawn before the provider arrives.
 *
 * Browser-only, and safe to import from code that also renders on the server:
 * every function returns at once when there is no window.
 */

import { analyticsAllowed } from '@/lib/consent'
import {
  EVENTS,
  TRAITS,
  type AnalyticsValue,
  type EventName,
  type EventProperties,
  type Plan,
} from './events'
import { checkProperties } from './sanitize'
import { isUntrackedPath, messageAllowedOn, whereNow } from './surface'

export interface AnalyticsSink {
  track(event: EventName, properties: Record<string, AnalyticsValue>): void
  /** Ties what follows to an account id, with that account's traits. */
  identify(userId: string, traits: Record<string, AnalyticsValue>): void
  /** Forgets the account: what follows is a new, anonymous visitor. */
  reset(): void
}

export const MAX_PENDING = 50

let sink: AnalyticsSink | null = null
let pending: Array<(target: AnalyticsSink) => void> = []
let identifiedAs: string | null = null

const inBrowser = () => typeof window !== 'undefined'

function deliver(run: (target: AnalyticsSink) => void): void {
  if (!inBrowser() || !analyticsAllowed()) return
  if (sink) {
    try {
      run(sink)
    } catch {
      // A provider failing must never break the page that reported to it.
    }
    return
  }
  if (pending.length < MAX_PENDING) pending.push(run)
}

/**
 * Connect a provider. Returns the disconnect. Called by the Cloud overlay's
 * mount, which itself renders only inside <ConsentGate>.
 */
export function registerAnalyticsSink(next: AnalyticsSink): () => void {
  sink = next
  const waiting = pending
  pending = []
  if (analyticsAllowed()) for (const run of waiting) deliver(run)
  return () => {
    if (sink === next) sink = null
  }
}

type Args<E extends EventName> = {} extends EventProperties<E>
  ? [properties?: EventProperties<E>]
  : [properties: EventProperties<E>]

/** Record that something happened. A no-op without consent. */
export function track<E extends EventName>(event: E, ...args: Args<E>): void {
  if (!inBrowser() || !analyticsAllowed()) return
  if (isUntrackedPath(window.location.pathname)) return
  const checked = checkProperties(EVENTS[event], (args[0] ?? {}) as Record<string, unknown>)
  if (!checked) {
    if (process.env.NODE_ENV !== 'production') {
      console.warn(`[analytics] "${event}" was not sent: a required property is missing or does not fit the plan`)
    }
    return
  }
  deliver((target) => target.track(event, checked))
}

/**
 * An error the person was shown. Its words go only from pages where they cannot
 * quote a customer's data (surface.ts messageAllowedOn), and then redacted.
 */
export function trackErrorShown(
  kind: 'toast' | 'alert' | 'boundary',
  message?: string | null,
  code?: string | null,
): void {
  if (!inBrowser()) return
  const where = whereNow()
  track('Error Shown', {
    ...where,
    kind,
    ...(message && messageAllowedOn(where) ? { message } : {}),
    ...(code ? { code } : {}),
  })
}

/** The fields of the signed-in profile (lib/auth/platform-profile.ts) that analytics reads. */
export interface AnalyticsAccount {
  id: string
  tier?: string | null
  provider?: string | null
  createdAt?: string | Date | null
  projectsCount?: number | null
  emailVerified?: boolean | null
}

/** Internal plan codes (AGENTS.md: SANDBOX, BUILDER, SCALE) as the plan names people see. */
export function planOf(tier: string | null | undefined): Plan {
  switch ((tier ?? '').toUpperCase()) {
    case 'SANDBOX':
    case 'FREE':
      return 'free'
    case 'BUILDER':
    case 'PRO':
      return 'pro'
    case 'SCALE':
    case 'ENTERPRISE':
      return 'enterprise'
    default:
      return 'other'
  }
}

function dayOf(value: string | Date | null | undefined): string | undefined {
  if (!value) return undefined
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString().slice(0, 10)
}

/**
 * Tie this browser's events to the signed-in account: its id and a few facts
 * about it. Never its name or email address. Once per account per page load.
 */
export function identifyAccount(account: AnalyticsAccount): void {
  if (!inBrowser() || !analyticsAllowed() || !account?.id || identifiedAs === account.id) return
  const traits = checkProperties(TRAITS, {
    plan: planOf(account.tier),
    provider: account.provider ?? undefined,
    signed_up_on: dayOf(account.createdAt),
    projects: account.projectsCount ?? undefined,
    email_verified: account.emailVerified ?? undefined,
  })
  if (!traits) return
  identifiedAs = account.id
  const userId = account.id
  deliver((target) => target.identify(userId, traits))
}

/** Forget the account in this browser, after signing out or deleting it. */
export function resetAnalyticsIdentity(): void {
  identifiedAs = null
  deliver((target) => target.reset())
}

/** Test seam: forget the sink, the queue and the identity. */
export function __resetAnalyticsForTests(): void {
  sink = null
  pending = []
  identifiedAs = null
}

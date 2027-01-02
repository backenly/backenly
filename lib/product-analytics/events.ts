/**
 * Backenly's product analytics tracking plan: every event the web app may send,
 * and every property each event may carry.
 *
 * WHAT IT IS FOR
 *
 * Seeing where people get stuck between landing on backenly.com and having a
 * backend their agent built: which pages bring them, where sign-up fails, how
 * many create a project, how many connect an agent, what errors they meet on
 * the way and where they click on things that do nothing.
 *
 * WHAT KEEPS IT HONEST
 *
 * Nothing here runs without consent. lib/product-analytics/client.ts drops every
 * call unless the visitor said yes in Cookie preferences (lib/consent.ts), and
 * Global Privacy Control counts as no. There is no "anonymous" or "essential"
 * fallback that sends these events anyway: a no is a no.
 *
 * Nothing reaches a provider unless it is declared below. Every property has a
 * kind, and client.ts checks each value against its kind at the moment it is
 * sent: an undeclared property is dropped, an enum value outside its list is
 * dropped, an id that does not look like an opaque id is dropped, and free text
 * passes through redact() first. So a call site cannot send a typed value, a
 * row from a customer's database or an email address by accident, whatever it
 * passes. The privacy policy's Analytics section describes exactly this list;
 * change the two together.
 *
 * Vendor-neutral and public: the Cloud overlay decides which provider receives
 * these (lib/cloud/analytics-mount), and a self-hosted install has none, so
 * every call is a no-op there.
 */

export type AnalyticsValue = string | number | boolean | null

type Optional = { optional?: true }

/** One of a fixed list of values. */
type EnumSpec<V extends string = string> = { kind: 'enum'; values: readonly V[] } & Optional
/** An opaque database id (a cuid or uuid): never a name, never an email. */
type IdSpec = { kind: 'id' } & Optional
/** A lowercase word from Backenly's own code: a route segment, a command id. */
type SlugSpec = { kind: 'slug' } & Optional
/** A machine-readable error code from Backenly's API, such as TOTP_REQUIRED. */
type CodeSpec = { kind: 'code' } & Optional
/** A route template such as /app/projects/[id]/database: no query, no hash. */
type RouteSpec = { kind: 'route' } & Optional
/** Human-readable text, redacted and shortened before it leaves the browser. */
type TextSpec = { kind: 'text' } & Optional
/** A whole, non-negative number. */
type CountSpec = { kind: 'count' } & Optional
type FlagSpec = { kind: 'flag' } & Optional
/** A calendar date, YYYY-MM-DD. */
type DateSpec = { kind: 'date' } & Optional

export type PropertySpec =
  | EnumSpec
  | IdSpec
  | SlugSpec
  | CodeSpec
  | RouteSpec
  | TextSpec
  | CountSpec
  | FlagSpec
  | DateSpec

const oneOf = <const V extends readonly string[]>(values: V) => ({ kind: 'enum', values }) as const
const id = { kind: 'id' } as const
const slug = { kind: 'slug' } as const
const code = { kind: 'code' } as const
const route = { kind: 'route' } as const
const text = { kind: 'text' } as const
const count = { kind: 'count' } as const
const flag = { kind: 'flag' } as const
const date = { kind: 'date' } as const
const optional = <S extends PropertySpec>(spec: S) => ({ ...spec, optional: true }) as const

/* ── Shared vocabularies ─────────────────────────────────────────────────── */

/** Where in the product a page sits (lib/product-analytics/surface.ts decides). */
export const SURFACES = ['marketing', 'auth', 'console', 'agent_authorize', 'other'] as const
export type Surface = (typeof SURFACES)[number]

export const AUTH_METHODS = [
  'email',
  'password',
  'magic_link',
  'email_code',
  'google',
  'github',
  'replit',
  'enterprise',
  /** An OAuth provider the page cannot name: a failed callback lands on /auth/login?error= without saying which. */
  'oauth',
] as const
export type AuthMethod = (typeof AUTH_METHODS)[number]

/**
 * Why something the person tried did not work, in words that compare across
 * forms. The API's own code, when it sent one, rides alongside as `code`.
 */
export const FAILURE_REASONS = [
  'invalid_input',
  'already_exists',
  'not_found',
  'challenge_failed',
  'rate_limited',
  'not_allowed',
  'needs_verification',
  'needs_second_factor',
  'limit_reached',
  'network',
  'server',
  'unknown',
] as const
export type FailureReason = (typeof FAILURE_REASONS)[number]

export const PLANS = ['free', 'pro', 'enterprise', 'other'] as const
export type Plan = (typeof PLANS)[number]

export const BILLING_PERIODS = ['monthly', 'annual'] as const

/**
 * The steps between signing up and a working backend, in order. `account` is
 * the one screen that names the organization and the first project; `create`
 * is the project alone, in an organization that exists.
 */
export const ONBOARDING_STEPS = ['account', 'create', 'approve_connection', 'connect', 'build', 'approve', 'live'] as const
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number]

/** Where a visitor met a page's chrome: the context every page-level event carries. */
const where = { surface: oneOf(SURFACES), section: slug, route } as const

/* ── The plan ────────────────────────────────────────────────────────────── */

export const EVENTS = {
  // ── Recorded by components/analytics/AnalyticsRuntime.tsx on every page ──
  /** A page was shown. Marketing pages carry their real path (public content); every other page its route template. */
  'Page Viewed': { ...where, project_id: optional(id) },
  /** Three or more clicks on the same spot within a second: something did not respond the way the person expected. */
  'Rage Click': { ...where, target: slug, target_id: optional(slug) },
  /** A click on something that looks clickable, after which nothing on the page changed. */
  'Dead Click': { ...where, target: slug, target_id: optional(slug) },
  /** An error message the person saw, with names and values removed. */
  'Error Shown': { ...where, kind: oneOf(['toast', 'alert', 'boundary'] as const), message: optional(text), code: optional(code) },
  /** A script error the person may not have seen, but that can leave a page half-working. */
  'Client Error': { ...where, error_name: slug, message: optional(text) },

  // ── Sign-up and sign-in ──
  'Signup Started': { method: oneOf(AUTH_METHODS) },
  /** The emailed code was sent (or sent again): people who stop here are stuck waiting for, or looking for, the email. */
  'Signup Code Sent': { resend: flag },
  'Signup Completed': { method: oneOf(AUTH_METHODS) },
  'Signup Failed': {
    method: oneOf(AUTH_METHODS),
    step: oneOf(['form', 'code'] as const),
    reason: oneOf(FAILURE_REASONS),
    code: optional(code),
  },
  'Signin Started': { method: oneOf(AUTH_METHODS) },
  'Signin Completed': { method: oneOf(AUTH_METHODS) },
  'Signin Failed': { method: oneOf(AUTH_METHODS), reason: oneOf(FAILURE_REASONS), code: optional(code) },
  'Email Verified': {},
  'Signed Out': {},

  // ── Getting to a working backend ──
  /** A step of the first run was on screen. */
  'Onboarding Step Viewed': { step: oneOf(ONBOARDING_STEPS), project_id: optional(id) },
  /** The step was finished, and how long it was on screen. */
  'Onboarding Step Completed': { step: oneOf(ONBOARDING_STEPS), seconds: count, project_id: optional(id) },
  /** The page was left with the step unfinished: where people give up. */
  'Onboarding Step Left': { step: oneOf(ONBOARDING_STEPS), seconds: count, project_id: optional(id) },
  /** A first request was sent to the project's API from its page, and whether it was answered. Never what it returned. */
  'Test Request Sent': { project_id: id, outcome: oneOf(['success', 'error'] as const) },
  'Project Create Started': { placement: slug },
  'Project Created': { project_id: id, region: optional(slug) },
  'Project Create Failed': { reason: oneOf(FAILURE_REASONS), code: optional(code) },
  /** The instructions for connecting a coding agent were shown. */
  'Agent Setup Viewed': { placement: slug, project_id: optional(id) },
  'Agent Client Selected': { client: slug, placement: slug, project_id: optional(id) },
  /** An MCP key for the agent was made: the command now carries a real key. */
  'Agent Key Created': { client: slug, placement: slug, project_id: optional(id) },
  'Agent Key Failed': { placement: slug, reason: oneOf(FAILURE_REASONS), code: optional(code) },
  /** A setup command, config block, prompt or key was copied: the step right before the agent connects. */
  'Agent Setup Copied': {
    what: slug,
    placement: slug,
    client: optional(slug),
    transport: optional(slug),
    project_id: optional(id),
  },
  /** Test connection was pressed, and what it found. */
  'Agent Connection Tested': {
    outcome: oneOf(['success', 'error'] as const),
    placement: slug,
    client: optional(slug),
    project_id: optional(id),
  },
  /** The console saw the project's agent connect. */
  'Agent Connected': { placement: slug, project_id: optional(id) },
  'API Key Created': { project_id: optional(id) },
  'API Key Copied': { project_id: optional(id) },
  'API Key Revoked': { project_id: optional(id) },
  'Table Created': { project_id: id },
  /** A read-only query was run from the console. Never the query itself. */
  'Query Run': { project_id: id, outcome: oneOf(['success', 'error'] as const), rows: optional(count) },

  // ── Finding their way ──
  'Command Palette Opened': { ...where },
  'Command Run': { command: slug },

  // ── Plans ──
  /** A plan's button was pressed (Start free, Get Pro, Talk to us). */
  'Plan Selected': { plan: oneOf(PLANS), placement: slug, billing_period: optional(oneOf(BILLING_PERIODS)) },
  'Checkout Started': { plan: oneOf(PLANS), billing_period: optional(oneOf(BILLING_PERIODS)) },
  'Checkout Completed': { plan: optional(oneOf(PLANS)) },
  'Checkout Cancelled': { plan: optional(oneOf(PLANS)) },
  'Startup Application Submitted': {},
  'Startup Application Failed': { reason: oneOf(FAILURE_REASONS) },
} as const satisfies Record<string, Record<string, PropertySpec>>

/**
 * What is known about a signed-in account, attached to its profile. The account
 * id itself is the identity; its name and email address are never sent.
 */
export const TRAITS = {
  plan: oneOf(PLANS),
  provider: optional(slug),
  signed_up_on: optional(date),
  projects: optional(count),
  email_verified: optional(flag),
} as const satisfies Record<string, PropertySpec>

/* ── Types derived from the plan ─────────────────────────────────────────── */

export type EventName = keyof typeof EVENTS

type ValueOf<S> = S extends { kind: 'enum'; values: readonly (infer V)[] }
  ? V
  : S extends { kind: 'count' }
    ? number
    : S extends { kind: 'flag' }
      ? boolean
      : string

type Shape<D> = {
  [K in keyof D as D[K] extends { optional: true } ? never : K]: ValueOf<D[K]>
} & {
  [K in keyof D as D[K] extends { optional: true } ? K : never]?: ValueOf<D[K]> | null
}

export type EventProperties<E extends EventName> = Shape<(typeof EVENTS)[E]>
export type Traits = Shape<typeof TRAITS>

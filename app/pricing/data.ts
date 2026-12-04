import { Bot, Database, KeyRound, Layers, LifeBuoy, Radio, ShieldCheck, UploadCloud, Zap, type LucideIcon } from 'lucide-react'
import { PRO_INCLUDED, proUsagePriceRows, type OverageAxis } from '@/lib/pricing/catalog'

/**
 * The plans, the comparison table and the questions on /pricing.
 *
 * Moved out of the page (a client component) so the server can read them too:
 * the page renders them, its Markdown copy (./markdown.ts) states them, and
 * the layout publishes the questions as structured data. One definition, so
 * the three cannot disagree about a price or a limit.
 */

/** ROUTES.supportEmail. A literal, because SiteShell is a client module and server code importing it receives a reference, not the string. */
export const SUPPORT_EMAIL = 'support@backenly.com'

export type PlanItem = { text: string; note?: string | null }

export type Plan = {
  name: 'Free' | 'Pro' | 'Enterprise'
  summary: string
  cta: string
  ctaHref?: string
  highlighted?: boolean
  listTitle: string
  items: PlanItem[]
}

export const ENTERPRISE_MAIL = `mailto:${SUPPORT_EMAIL}?subject=Backenly%20Enterprise`

/** Pro billed yearly: $240 a year, which is $20 a month. */
export const PRO_MONTHLY = '$25'
export const PRO_YEARLY_TOTAL = '$240'
export const PRO_YEARLY_MONTHLY = '$20'

export type Cadence = 'monthly' | 'yearly'

/** A plan's price as its card shows it, for the cadence picked: the figure, its unit, and the line under it. */
export function planPrice(name: Plan['name'], cadence: Cadence): { price: string; unit: string | null; note: string } {
  const yearly = cadence === 'yearly'
  return {
    price: name === 'Free' ? '$0' : name === 'Pro' ? (yearly ? PRO_YEARLY_MONTHLY : PRO_MONTHLY) : 'Custom',
    unit: name === 'Enterprise' ? null : '/month',
    note:
      name === 'Free'
        ? 'Free forever. No credit card.'
        : name === 'Pro'
          ? yearly
            ? `Billed yearly at ${PRO_YEARLY_TOTAL}, or ${PRO_MONTHLY} month to month`
            : `Or ${PRO_YEARLY_MONTHLY} a month, billed yearly`
          : 'Annual agreement, invoiced',
  }
}

/**
 * The three plans. Pro's metered amounts come from lib/pricing/catalog.ts, and
 * the rate past each one is shown only in a build that publishes usage pricing
 * and only once the catalog publishes that axis's rate.
 */
export function plansFor(published: boolean): Plan[] {
  const pro = new Map(proUsagePriceRows().map((r) => [r.axis, r]))
  const then = (axis: OverageAxis) => {
    const rate = pro.get(axis)?.rate
    return published && rate ? `then ${rate}` : null
  }

  return [
    {
      name: 'Free',
      summary: 'For prototypes and first experiments.',
      cta: 'Start free',
      listTitle: 'Includes',
      items: [
        { text: '1 live project' },
        { text: '50,000 monthly active users' },
        { text: '512 MB Postgres database' },
        { text: '1 GB file storage' },
        { text: '200 AI credits a month' },
        { text: 'Unlimited API requests' },
        { text: 'Self-healing every minute', note: 'Never capped and never metered' },
        { text: 'Community support' },
      ],
    },
    {
      name: 'Pro',
      summary: 'For products with real users, agencies and small teams.',
      cta: 'Get Pro',
      highlighted: true,
      listTitle: 'Everything in Free, plus',
      items: [
        { text: 'Unlimited projects' },
        { text: `${PRO_INCLUDED.mau.toLocaleString('en-US')} monthly active users`, note: then('mau') },
        { text: `${PRO_INCLUDED.dbGib} GB Postgres database`, note: then('db_bytes') },
        { text: `${PRO_INCLUDED.fileGib} GB file storage`, note: then('file_bytes') },
        { text: '3,000 AI credits a month' },
        { text: `${PRO_INCLUDED.fnRuns / 1_000_000}M function runs a month`, note: then('fn_runs') },
        { text: 'Event triggers, outbound webhooks and custom domains' },
        { text: '5 team seats with project-level access' },
        { text: 'Restore points kept for 30 days' },
        { text: '30 days of logs and email support' },
      ],
    },
    {
      name: 'Enterprise',
      summary: 'For companies that need custom limits, isolation and an SLA.',
      cta: 'Talk to us',
      ctaHref: ENTERPRISE_MAIL,
      listTitle: 'Everything in Pro, plus',
      items: [
        { text: 'Custom limits and a custom AI credit pool' },
        { text: 'Single sign-on (OIDC)' },
        { text: 'Custom guardrail policies for your compliance requirements' },
        { text: '90 days of logs' },
        { text: 'Dedicated support with a 12-hour SLA' },
        { text: 'Help with onboarding and migration' },
        { text: 'Invoiced billing that works with procurement' },
      ],
    },
  ]
}

/**
 * One cell of the comparison: a value, a yes/no, or an included amount with the
 * rate past it underneath ("100,000 included / then $0.003 per MAU").
 */
export type Cell = string | boolean | { value: string; then?: string | null }
export type MatrixRow = { label: string; hint?: string; cells: readonly [Cell, Cell, Cell] }
export type MatrixGroup = { icon: LucideIcon; title: string; rows: MatrixRow[] }

/**
 * The plan comparison. Free and Enterprise state the Plan rows the product
 * enforces (Cloud overlay prisma/seed-billing.ts). Pro's metered quantities and
 * their rates come from lib/pricing/catalog.ts, the catalog that also prices the
 * usage, so the page cannot state a rate the product does not charge. A rate
 * appears only in a build that publishes usage pricing, and only once the
 * catalog publishes that axis's rate.
 */
export function comparisonGroups(published: boolean): MatrixGroup[] {
  const pro = new Map(proUsagePriceRows().map((r) => [r.axis, r]))
  const metered = (axis: OverageAxis): Cell => {
    const row = pro.get(axis)!
    return { value: `${row.included} included`, then: published && row.rate ? `then ${row.rate}` : null }
  }
  const groups: MatrixGroup[] = [
    {
      icon: Layers,
      title: 'Plan',
      rows: [
        { label: 'Price', cells: ['$0 forever', { value: '$25 per month', then: 'or $240 per year' }, 'Annual agreement'] },
        { label: 'Projects', cells: ['1', 'Unlimited', 'Unlimited'] },
        { label: 'Team seats', cells: ['2', '5, with project-level access', 'Custom'] },
      ],
    },
    {
      icon: Database,
      title: 'Database',
      rows: [
        { label: 'Postgres database', hint: 'Shared by every project on your account', cells: ['512 MB', metered('db_bytes'), 'Custom'] },
        { label: 'API requests', hint: 'No per-request fee on any plan. Each key has a rate limit, listed in the docs under Settings', cells: ['Unlimited', 'Unlimited', 'Unlimited'] },
        { label: 'Daily backups', cells: ['7 days kept', '7 days kept', '7 days kept'] },
        { label: 'Direct Postgres access and pg_dump export', cells: [true, true, true] },
        // How long a change's restore point is kept follows log retention
        // (lib/changes/policy.ts). Whether a given change can still be restored
        // is decided per change, so this is retention, not a promise.
        { label: 'Schema change restore points kept', hint: 'Each change shows whether the state before it can still be restored', cells: ['7 days', '30 days', '90 days'] },
        // Every plan lists every published version and restores from History; how
        // far back a restore reaches is the row above. The Plan rows' rollback and
        // history fields gate only APIs the console no longer calls.
        { label: 'Deployment history and rollback', cells: ['Full history', 'Full history', 'Full history'] },
      ],
    },
    {
      icon: KeyRound,
      title: 'Auth',
      rows: [
        { label: 'Monthly active users', cells: ['50,000', metered('mau'), 'Custom'] },
        { label: 'Email, password and social sign-in', cells: [true, true, true] },
      ],
    },
    {
      icon: UploadCloud,
      title: 'Storage',
      rows: [
        { label: 'File storage', cells: ['1 GB', metered('file_bytes'), 'Custom'] },
        { label: 'Egress', cells: ['5 GB', metered('egress_bytes'), 'Custom'] },
      ],
    },
    {
      icon: Radio,
      title: 'Realtime',
      rows: [
        { label: 'Concurrent connections', cells: ['25', '1,000', 'Custom'] },
        { label: 'Database changes, presence and broadcast', cells: [true, true, true] },
      ],
    },
    {
      icon: Zap,
      title: 'Functions and events',
      rows: [
        { label: 'Function runs', cells: ['10,000 per month', metered('fn_runs'), 'Custom'] },
        { label: 'Event triggers', cells: [false, 'Unlimited', 'Unlimited'] },
        { label: 'Outbound webhooks', cells: [false, true, true] },
        { label: 'Custom domains', cells: [false, true, true] },
      ],
    },
    {
      icon: Bot,
      title: 'AI and agents',
      rows: [
        {
          label: 'AI credits',
          hint: 'One credit is 1,000 tokens of Backenly’s own model usage',
          cells: ['200 per month', '3,000 per month', 'Custom pool'],
        },
        { label: 'Build over MCP with your own agent', hint: 'The typed tools never use credits', cells: ['No charge', 'No charge', 'No charge'] },
        { label: 'Self-healing', hint: 'Checks every minute and repairs what is safe', cells: ['Never metered', 'Never metered', 'Never metered'] },
      ],
    },
  ]
  if (published) {
    groups.push({
      icon: ShieldCheck,
      title: 'Billing protection',
      rows: [
        {
          label: 'Usage past the included amounts',
          cells: ['Hard caps, never billed', { value: 'Prepaid, only up to your spend limit', then: 'Off by default: every quota is a hard cap' }, 'Per contract'],
        },
        {
          label: 'Spend limit',
          hint: 'Paid in advance. Only an owner can raise it; agents and API keys can only read it',
          cells: [false, { value: '$50, $100, $250 or your own', then: 'Emails at 50%, 80% and 100%' }, 'Per contract'],
        },
      ],
    })
  }
  groups.push({
    icon: LifeBuoy,
    title: 'Platform and support',
    rows: [
      { label: 'Log retention', cells: ['7 days', '30 days', '90 days'] },
      { label: 'Single sign-on (OIDC)', cells: [false, false, true] },
      { label: 'Support', cells: ['Community', 'Email', 'Dedicated, 12-hour SLA'] },
    ],
  })
  return groups
}

export const PRICING_FAQ = [
  {
    q: 'Can I start without a credit card?',
    a: 'Yes. The Free plan creates one permanent live project with enough capacity to validate a real backend.',
  },
  {
    q: 'Can I self-host Backenly instead of paying?',
    a: 'Yes. The platform is open source under Apache-2.0 and free to self-host. You bring the servers, the Postgres, and an AI provider key (Claude or OpenAI) if you want the natural-language build tools. The self-healing loop itself needs no model. The plans on this page are Backenly Cloud, where we run the infrastructure and handle backups and upgrades. It is the same codebase either way, and pg_dump moves your data between the two.',
  },
  {
    q: 'What counts as an AI credit?',
    a: 'One credit is 1,000 tokens of Backenly’s own model usage. Credits are spent only when Backenly runs its own model for you: the natural-language MCP tool (backend_chat), including the model-driven steps inside that turn, such as the architect and function generation. The dashboard assistant answers questions free, the typed MCP tools cost nothing, and self-healing never uses credits.',
  },
  {
    q: 'Does driving the backend from my coding agent cost credits?',
    a: 'Almost never. It depends on which tool your agent calls. The typed MCP tools (create_table, add_column, set_rls, generate_types, run_query and the rest) compile straight to SQL with no model call, so they are free on every plan: your agent supplies the reasoning and you pay your own provider. The exception is the natural-language tools, backend_chat and generate_function, where Backenly runs its own model for you. Those use credits, and you are billed only the tokens the call used. An agent that sticks to the typed tools uses no credits.',
  },
  {
    q: 'Does self-healing spend my credits?',
    a: 'No. Detection and repair are deterministic: probes find drift, and each finding maps to a typed repair that compiles to SQL, with no model in the repair path. When the loop cannot fix something and escalates it to you, a model may write the diagnosis you read; we pay for that, not your credits. Every plan, Free included, gets the same loop: a check every minute, repairs for everything it can do safely, no per-window cap and no monthly limit. Healing is never metered, so your backend keeps repairing itself after you reach a quota. Plans differ on capacity (projects, users, storage, AI credits), not on self-healing.',
  },
  {
    q: 'Are database, auth, storage and realtime paid add-ons?',
    a: 'No. They are included on every plan. Paid plans raise capacity, keep restore points longer, and add support and advanced controls.',
  },
  {
    q: 'Am I locked in? Can I get my data out?',
    a: 'You are not locked in, and your data can always leave. Your backend is standard PostgreSQL and it stays yours. Every plan, Free included, gets a read-only connection string (psql, TablePlus, any BI tool), an optional read-write one, and one-click pg_dump exports that restore on any Postgres: RDS, Neon, your own server. The platform is open source too, so you can also move to a self-hosted Backenly. Schema, data, constraints and indexes all leave with you, at any time, with no exit fee.',
  },
  {
    q: 'Can I cancel anytime?',
    a: 'Yes. Paid access continues until the end of the billing period, then the account returns to the Free plan.',
  },
]

/** Shown only in a build that publishes usage pricing. */
export const USAGE_FAQ = {
  q: 'What happens when I go past what Pro includes?',
  a: 'Nothing is billed unless you choose it. Pro’s quotas are shared by every project on your account, and your spend limit is off by default, so each quota is a hard cap. Set a limit ($50, $100, $250 or your own) and pay it in advance. Usage then continues at the rates in the table, never past that limit, with emails at 50%, 80% and 100%. Each month’s usage is drawn from what you paid and the rest carries over. Projects, API requests, self-healing, the typed MCP tools, deploys and rollbacks are never billed.',
}

/** The questions the page shows: the usage one only in a build that publishes usage pricing. */
export function pricingFaq(published: boolean): { q: string; a: string }[] {
  return [...PRICING_FAQ, ...(published ? [USAGE_FAQ] : [])]
}

/** The page's own words around the plans, shared with its Markdown copy. */
export const PRICING_PAGE = {
  title: 'Pricing',
  lede: 'Start free. You pay for capacity; self-healing is on every plan and never metered.',
  billing: {
    title: 'How billing works',
    body: 'What you pay for, and what you never pay for, on every plan.',
    selfHealing: {
      title: 'Self-healing is never metered',
      body: 'The same check every minute on every plan, Free included, with no cap and no credits spent.',
    },
    noSurprise: (published: boolean) => ({
      title: 'No surprise bills',
      body: published
        ? 'Every quota is a hard cap unless you set a spend limit, paid in advance.'
        : 'Every quota is a hard cap. Nothing is billed past what your plan includes.',
    }),
    tools: {
      title: 'Your agent’s tools are free',
      body: 'The typed MCP tools compile straight to SQL with no model call, so they never use AI credits.',
    },
    selfHost: {
      title: 'Self-host for free',
      body: 'Apache-2.0. The same code on your own servers; pg_dump moves your data either way.',
    },
  },
  compare: {
    title: 'Every limit, side by side',
    // Non-breaking hyphens (U+2011): a phone never ends a line on "sign-" or "12-".
    lede: (published: boolean) =>
      published
        ? 'Pro’s quotas are shared by every project on your account. Past a quota, nothing is billed unless you set a spend limit and pay it in advance. Usage then continues at the rates shown, never past that limit.'
        : 'Enterprise adds custom limits, single sign‑on, onboarding and migration help, and a 12‑hour SLA.',
  },
  faq: { title: 'Questions about plans and billing', close: 'Anything else, ask the people who run it.' },
} as const

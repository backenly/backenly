'use client'

/**
 * Console Kit: the primitives every dashboard surface composes from.
 *
 * Rebuilt 2026-09-30 with the console redesign. The language is set out in
 * components/console/tokens.ts; this file turns it into components. Every
 * export that existed before the rebuild keeps its name and props, so a
 * section that composed from the old kit picks up the new language without
 * being touched.
 *
 * The short version of the language:
 *   – Panels are a hairline and one tonal step, never a drop shadow. Only
 *     floating layers (menus, dialogs) carry elevation.
 *   – Headings are sentence case. There are no uppercase tracked eyebrows.
 *   – Status is a coloured dot beside neutral text.
 *   – Mono is machine text only (code, ids, keys). Numbers are tabular Geist.
 *   – White is the primary action. Violet is focus, links and the canvas edge.
 *   – Sizes are px. The root font-size is 13px (see console/tokens.ts).
 */

import {
  Fragment,
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  forwardRef,
  type ReactNode,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import Link from 'next/link'
import { Check, ChevronDown, ChevronRight, Copy, Eye, EyeOff, Info, MoreHorizontal, X, type LucideIcon } from 'lucide-react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import {
  CANVAS,
  EDGE,
  FLOAT,
  FOCUS,
  FOCUS_INSET,
  GRID_HEAD,
  PAGE_GUTTER,
  PAGE_WIDTH,
  PLATE,
  RAIL,
  RAISE,
  ROW_HOVER,
  RULE,
  R_CONTROL,
  R_PANEL,
  R_TAG,
  T_LEDE,
  T_META,
  T_PAGE,
  T_SECTION,
  WELL,
} from '@/components/console/tokens'
import { undoSentence, type Undoable } from '@/components/console/undo'

type IconLike = LucideIcon | ComponentType<{ className?: string; strokeWidth?: number }>

// ─── Tokens ──────────────────────────────────────────────────────────────────
// Class recipes for sections that style their own markup. Reach for these
// before writing a new hex value.

export const KIT = {
  bg:          CANVAS,               // the canvas every page renders on
  surface:     PLATE,                // a grouped panel inside the canvas
  surfaceAlt:  'bg-white/[0.035]',
  surfaceSoft: 'bg-white/[0.02]',

  // Dense-surface rungs for full-height instruments, dark → light:
  //   well #08090a · rail #0a0b0d · canvas #0c0d0f · gridHead #0e0f11
  //   · surface #0f1012 · rowHover #121316 · popover #141518
  well:        WELL,
  rail:        RAIL,
  gridHead:    GRID_HEAD,
  rowHover:    ROW_HOVER,

  // Tailwind only compiles class names it can read literally, so the hover
  // variants are spelled out. `rowHoverGroup` repaints a sticky (opaque) cell
  // in step with its `group/row`.
  rowHoverOn:    'hover:bg-[#121316]',
  rowHoverGroup: 'group-hover/row:bg-[#121316]',

  border:      EDGE,
  borderHover: 'hover:border-white/[0.14]',
  borderStrong:'border-white/[0.12]',
  hairline:    RULE,
  divide:      'divide-white/[0.06]',

  // Panels no longer carry a drop shadow; the hairline and the tonal step do
  // the work. Kept as a key so older call sites still compile.
  inset:       '',
  // The ONLY elevation, for floating layers.
  pop:         FLOAT,

  text:        'text-zinc-50',
  textMute:    'text-zinc-300',
  textDim:     'text-zinc-400',
  textFaint:   'text-faint',

  radius:      R_PANEL,
  radiusSm:    R_CONTROL,
  radiusXs:    R_TAG,

  accent:      '#a78bfa',
  accentSolid: 'bg-violet-400',
  accentBg:    'bg-white/[0.06]',
  accentBorder:'border-white/[0.14]',
  accentText:  'text-violet-300',
} as const

// ─── Card ────────────────────────────────────────────────────────────────────

interface KitCardProps {
  children: ReactNode
  className?: string
  /** When true, applies hover state (use for interactive cards) */
  interactive?: boolean
}

export function KitCard({ children, className = '', interactive = false }: KitCardProps) {
  return (
    <div
      className={`relative ${PLATE} border ${EDGE} ${R_PANEL} ${
        interactive ? 'transition-colors duration-150 hover:border-white/[0.14]' : ''
      } ${className}`}
    >
      {children}
    </div>
  )
}

export function KitCardHeader({
  title,
  description,
  actions,
  className = '',
}: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <div className={`flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b ${RULE} px-4 py-3 ${className}`}>
      <div className="min-w-0">
        <h3 className="text-[13px] font-medium leading-[20px] tracking-[-0.006em] text-zinc-100">{title}</h3>
        {description && <p className="mt-0.5 text-[12px] leading-[17px] text-faint">{description}</p>}
      </div>
      {actions && <div className="flex flex-shrink-0 items-center gap-2">{actions}</div>}
    </div>
  )
}

export function KitCardBody({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`p-4 ${className}`}>{children}</div>
}

// ─── Section labels & titles ─────────────────────────────────────────────────

/**
 * A quiet group label: 12px, sentence case. It used to be an uppercase
 * tracked micro-label; those are gone from the console by rule.
 */
export function SectionLabel({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <p className={`text-[12px] font-medium leading-[16px] text-faint ${className}`}>{children}</p>
}

export function SectionTitle({
  title,
  description,
  actions,
  className = '',
}: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <div className={`mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between ${className}`}>
      <div className="min-w-0">
        <h2 className={T_SECTION}>{title}</h2>
        {description && (
          <p className="mt-1 max-w-[68ch] text-[13px] leading-[20px] text-zinc-400 [text-wrap:pretty]">{description}</p>
        )}
      </div>
      {actions && <div className="flex flex-shrink-0 items-center gap-2">{actions}</div>}
    </div>
  )
}

// ─── Status ──────────────────────────────────────────────────────────────────

export type StatusTone = 'operational' | 'managed' | 'paused' | 'attention' | 'failed' | 'beta' | 'neutral'

// Status is monochrome: brightness carries it, never hue. White asks for the
// person (waiting, failed), mid grey is normal (live), dim is quiet.
const DOT: Record<StatusTone, string> = {
  operational: 'bg-zinc-300',
  managed:     'bg-zinc-500',
  paused:      'bg-zinc-600',
  attention:   'bg-zinc-50',
  failed:      'bg-zinc-50',
  beta:        'bg-violet-300',
  neutral:     'bg-zinc-600',
}

// Grey text for calm states; a white, medium label only where the state asks
// for action, so the eye lands on what needs it.
const DOT_TEXT: Record<StatusTone, string> = {
  operational: 'text-zinc-300',
  managed:     'text-zinc-400',
  paused:      'text-faint',
  attention:   'font-medium text-zinc-50',
  failed:      'font-medium text-zinc-50',
  beta:        'text-violet-200',
  neutral:     'text-zinc-400',
}

/** A status: a dot and a plain label. `pulse` only for a genuinely live stream. */
export function StatusDot({
  tone = 'neutral',
  label,
  pulse = false,
  className = '',
}: {
  tone?: StatusTone
  label?: ReactNode
  pulse?: boolean
  className?: string
}) {
  return (
    <span className={`inline-flex items-center gap-1.5 text-[12px] leading-[16px] ${DOT_TEXT[tone]} ${className}`}>
      <span className="relative flex h-[7px] w-[7px] flex-shrink-0 items-center justify-center" aria-hidden>
        {pulse && (
          <span className={`absolute inline-flex h-full w-full rounded-full opacity-60 motion-safe:animate-ping ${DOT[tone]}`} />
        )}
        <span className={`relative inline-flex h-[6px] w-[6px] rounded-full ${DOT[tone]}`} />
      </span>
      {label}
    </span>
  )
}

/**
 * Kept for older call sites (RuntimeStatusBar is no longer used by a page).
 * An agent status band: heading, sentence, trailing status and actions.
 */
interface RuntimeStatusBarProps {
  icon: IconLike
  title: string
  description: string
  status?: { label: string; tone?: 'operational' | 'managed' | 'paused' | 'attention' | 'failed' | 'beta' }
  actions?: ReactNode
}

export function RuntimeStatusBar({ title, description, status, actions }: RuntimeStatusBarProps) {
  return (
    <KitCard className="mb-4">
      <div className="flex items-center justify-between gap-6 px-5 py-4">
        <div className="min-w-0">
          {status && <StatusDot tone={status.tone ?? 'operational'} label={status.label} />}
          <h2 className={`mt-2 ${T_SECTION}`}>{title}</h2>
          <p className="mt-1 max-w-xl text-[13px] leading-[20px] text-zinc-400">{description}</p>
        </div>
        {actions && <div className="flex flex-shrink-0 items-center gap-2">{actions}</div>}
      </div>
    </KitCard>
  )
}

// ─── Stat tile / grid ────────────────────────────────────────────────────────

interface StatTileProps {
  icon?: IconLike
  label: string
  value: ReactNode
  /** Optional small delta line (e.g. "+12% · 24h") */
  delta?: { value: number; suffix?: string }
  /**
   * Semantic tone for the numeral; defaults to neutral white. The hue names
   * are older call sites' words: status is monochrome, so `emerald` (good)
   * is mid grey and `amber` (attention) is white.
   */
  tone?: 'violet' | 'emerald' | 'sky' | 'amber' | 'neutral'
  loading?: boolean
}

const TONE_TEXT = {
  violet:  'text-violet-200',
  emerald: 'text-zinc-300',
  sky:     'text-zinc-100',
  amber:   'text-zinc-50',
  neutral: 'text-zinc-50',
} as const

const TONE_ICON = {
  violet:  'text-violet-300/80',
  emerald: 'text-zinc-300',
  sky:     'text-zinc-400',
  amber:   'text-zinc-50',
  neutral: 'text-zinc-500',
} as const

export function StatTile({ label, value, delta, tone = 'neutral', loading }: StatTileProps) {
  return (
    <div className={`${PLATE} border ${EDGE} ${R_PANEL} px-4 py-3.5`}>
      <p className="text-[12px] leading-[16px] text-faint">{label}</p>
      <div className="mt-2 flex items-baseline gap-2">
        {loading ? (
          <Skeleton className="h-[22px] w-16" />
        ) : (
          <p className={`text-[22px] font-semibold leading-[26px] tracking-[-0.02em] tabular-nums ${TONE_TEXT[tone]}`}>
            {value}
          </p>
        )}
        {typeof delta?.value === 'number' && !loading && <Delta value={delta.value} suffix={delta.suffix} />}
      </div>
    </div>
  )
}

function Delta({ value, suffix }: { value: number; suffix?: string }) {
  if (!value) return <span className="text-[12px] tabular-nums text-faint">±0%</span>
  const up = value > 0
  // The sign carries the direction; a fall is the one in white.
  return (
    <span className={`text-[12px] font-medium tabular-nums ${up ? 'text-zinc-300' : 'text-zinc-50'}`}>
      {up ? '+' : ''}
      {value}%{suffix ? ` ${suffix}` : ''}
    </span>
  )
}

export function StatGrid({ children, cols = 4 }: { children: ReactNode; cols?: 2 | 3 | 4 }) {
  const colsClass =
    cols === 4 ? 'grid-cols-2 lg:grid-cols-4' : cols === 3 ? 'grid-cols-1 sm:grid-cols-3' : 'grid-cols-1 sm:grid-cols-2'
  return <div className={`mb-4 grid ${colsClass} gap-3`}>{children}</div>
}

/**
 * Stats as one strip: a single object split by hairlines rather than four
 * floating boxes. Pass <Stat> children.
 */
export function StatStrip({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={`grid grid-cols-2 overflow-hidden border ${EDGE} ${R_PANEL} bg-white/[0.06] gap-px lg:auto-cols-fr lg:grid-flow-col lg:grid-cols-none ${className}`}
    >
      {children}
    </div>
  )
}

export function Stat({
  label,
  value,
  hint,
  tone = 'neutral',
  loading,
}: {
  label: ReactNode
  value: ReactNode
  hint?: ReactNode
  tone?: 'neutral' | 'good' | 'warn' | 'bad'
  loading?: boolean
}) {
  // Monochrome: a good value is mid grey, the rest stay white; the hint says why.
  const valueTone = tone === 'good' ? 'text-zinc-300' : 'text-zinc-50'
  return (
    <div className={`${PLATE} min-w-0 px-4 py-3.5`}>
      <p className="truncate text-[12px] leading-[16px] text-faint">{label}</p>
      {loading ? (
        <Skeleton className="mt-2 h-[22px] w-14" />
      ) : (
        <p className={`mt-1.5 truncate text-[20px] font-semibold leading-[26px] tracking-[-0.02em] tabular-nums ${valueTone}`}>
          {value}
        </p>
      )}
      {hint && <p className="mt-0.5 truncate text-[12px] leading-[16px] text-faint">{hint}</p>}
    </div>
  )
}

// ─── Empty state ─────────────────────────────────────────────────────────────

interface EmptyStateProps {
  icon: IconLike
  title: string
  description: string
  action?: ReactNode
  /**
   * What this place will hold, drawn where the icon would be: a
   * <GhostPreview>. Give it to a section's first-run state; errors and
   * "nothing matches" keep the icon.
   */
  preview?: ReactNode
  className?: string
}

/**
 * An empty state is a next step, not a void: what this place holds, and how
 * it gets its first thing. Pair with <AgentPrompt> when the next step is
 * something to ask the coding agent for.
 */
export function EmptyState({ icon: Icon, title, description, action, preview, className = '' }: EmptyStateProps) {
  return (
    <div className={`flex flex-col items-center justify-center px-6 py-14 text-center ${className}`}>
      {preview ? (
        <div className="mb-6 flex w-full justify-center">{preview}</div>
      ) : (
        <span
          className={`mb-4 flex h-[40px] w-[40px] items-center justify-center ${R_PANEL} border ${EDGE} bg-white/[0.03] shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]`}
          aria-hidden
        >
          <Icon className="h-[18px] w-[18px] text-zinc-400" strokeWidth={1.75} />
        </span>
      )}
      <h3 className="text-[15px] font-semibold leading-[22px] tracking-[-0.012em] text-zinc-100 [text-wrap:balance]">{title}</h3>
      <p className="mt-1.5 max-w-[50ch] text-[13px] leading-[20px] text-zinc-400 [text-wrap:pretty]">{description}</p>
      {action && <div className="mt-6 flex w-full flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  )
}

// ─── Ghost preview ───────────────────────────────────────────────────────────

export type GhostKind = 'table' | 'files' | 'code' | 'events' | 'chart' | 'list'

/**
 * The outline of what a section will hold, drawn over its first-run empty
 * state: a grid for tables, tiles for files, lines for code, rows for a list.
 * It replaced a lone icon in a box, which said nothing about the place.
 *
 * Shapes only, never words or numbers, so nothing in it can be read as data
 * the project has. Faded at the foot, decorative, hidden from assistive tech.
 */
export function GhostPreview({ kind, className = '' }: { kind: GhostKind; className?: string }) {
  return (
    <div
      aria-hidden
      className={`relative w-[312px] max-w-full overflow-hidden ${R_PANEL} border ${EDGE} ${PLATE} text-left shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] [mask-image:linear-gradient(to_bottom,black_50%,transparent)] ${className}`}
    >
      {GHOSTS[kind]()}
    </div>
  )
}

/** One silhouette line: a rounded bar of the given width. */
function GhostBar({ w, tone = 'bg-white/[0.06]', h = 'h-[6px]' }: { w: string; tone?: string; h?: string }) {
  return <span className={`block ${h} flex-shrink-0 rounded-full ${tone}`} style={{ width: w }} />
}

/** A small outlined chip: an operation, a method, a status. */
function GhostChip({ w = 'w-[34px]' }: { w?: string }) {
  return <span className={`block h-[14px] ${w} flex-shrink-0 rounded-[4px] border border-white/[0.09] bg-white/[0.025]`} />
}

const GHOSTS: Record<GhostKind, () => ReactNode> = {
  table: () => (
    <div>
      <div className={`grid grid-cols-[18px_1.1fr_0.8fr_1.2fr] items-center gap-3 border-b ${RULE} ${GRID_HEAD} px-3 py-[9px]`}>
        <GhostBar w="8px" tone="bg-white/[0.08]" />
        <GhostBar w="64%" tone="bg-white/[0.12]" />
        <GhostBar w="70%" tone="bg-white/[0.12]" />
        <GhostBar w="52%" tone="bg-white/[0.12]" />
      </div>
      {[
        ['82%', '46%', '74%'],
        ['66%', '60%', '52%'],
        ['74%', '38%', '68%'],
        ['58%', '52%', '80%'],
      ].map((row, i) => (
        <div key={i} className={`grid grid-cols-[18px_1.1fr_0.8fr_1.2fr] items-center gap-3 border-b ${RULE} px-3 py-[9px] last:border-b-0`}>
          <GhostBar w="6px" tone="bg-white/[0.05]" />
          {row.map((w, j) => (
            <GhostBar key={j} w={w} />
          ))}
        </div>
      ))}
    </div>
  ),
  files: () => (
    <div className="grid grid-cols-4 gap-2 p-3">
      {['72%', '54%', '66%', '80%', '60%', '76%', '48%', '68%'].map((w, i) => (
        <div key={i} className={`rounded-[7px] border ${RULE} bg-white/[0.015] p-1.5`}>
          <div className="flex aspect-[4/3] items-center justify-center rounded-[5px] bg-white/[0.035]">
            <span className="block h-[10px] w-[10px] rounded-[3px] border border-white/[0.12]" />
          </div>
          <span className="mt-1.5 block">
            <GhostBar w={w} h="h-[5px]" />
          </span>
        </div>
      ))}
    </div>
  ),
  code: () => (
    <div>
      <div className={`flex items-center gap-2 border-b ${RULE} px-3 py-2`}>
        <GhostChip w="w-[42px]" />
        <GhostBar w="34%" tone="bg-white/[0.10]" />
      </div>
      <div className="space-y-[9px] py-3 pl-3 pr-4">
        {[
          [0, '42%', true],
          [1, '64%', false],
          [2, '48%', false],
          [2, '58%', true],
          [1, '36%', false],
          [0, '12%', true],
        ].map(([indent, w, strong], i) => (
          <div key={i} className="flex items-center gap-3">
            <GhostBar w="8px" tone="bg-white/[0.04]" />
            <span className="flex min-w-0 flex-1" style={{ paddingLeft: (indent as number) * 14 }}>
              <GhostBar w={w as string} tone={strong ? 'bg-white/[0.11]' : 'bg-white/[0.055]'} />
            </span>
          </div>
        ))}
      </div>
    </div>
  ),
  events: () => (
    <div className={`divide-y ${KIT.divide}`}>
      {[
        ['50%', '14%'],
        ['62%', '12%'],
        ['40%', '16%'],
        ['56%', '12%'],
        ['46%', '14%'],
      ].map(([w, t], i) => (
        <div key={i} className="flex items-center gap-2.5 px-3 py-[9px]">
          <span className="block h-[6px] w-[6px] flex-shrink-0 rounded-full bg-white/[0.16]" />
          <GhostChip w="w-[44px]" />
          <span className="flex min-w-0 flex-1">
            <GhostBar w={w} />
          </span>
          <GhostBar w={t} tone="bg-white/[0.04]" />
        </div>
      ))}
    </div>
  ),
  chart: () => (
    <div className="px-3 pb-2 pt-3">
      <div className="mb-3 grid grid-cols-3 gap-3">
        {['54%', '62%', '46%'].map((w, i) => (
          <div key={i} className="space-y-1.5">
            <GhostBar w={w} h="h-[5px]" tone="bg-white/[0.05]" />
            <GhostBar w="40%" h="h-[9px]" tone="bg-white/[0.10]" />
          </div>
        ))}
      </div>
      <svg viewBox="0 0 288 84" preserveAspectRatio="none" className="block h-[84px] w-full">
        {[14, 42, 70].map((y) => (
          <line key={y} x1="0" x2="288" y1={y} y2={y} stroke="rgba(255,255,255,0.05)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        ))}
        <path
          d="M0 62 C 24 58, 36 48, 60 50 S 96 36, 120 40 S 158 22, 182 30 S 222 16, 246 22 S 276 12, 288 14 L 288 84 L 0 84 Z"
          fill="rgba(255,255,255,0.035)"
        />
        <path
          d="M0 62 C 24 58, 36 48, 60 50 S 96 36, 120 40 S 158 22, 182 30 S 222 16, 246 22 S 276 12, 288 14"
          fill="none"
          stroke="rgba(255,255,255,0.16)"
          strokeWidth="1.25"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  ),
  list: () => (
    <div className={`divide-y ${KIT.divide}`}>
      {[
        ['54%', '34%'],
        ['42%', '28%'],
        ['60%', '38%'],
        ['48%', '30%'],
      ].map(([w, sub], i) => (
        <div key={i} className="flex items-center gap-3 px-3 py-2.5">
          <span className="block h-[20px] w-[20px] flex-shrink-0 rounded-full bg-white/[0.06]" />
          <span className="flex min-w-0 flex-1 flex-col gap-1.5">
            <GhostBar w={w} tone="bg-white/[0.09]" />
            <GhostBar w={sub} h="h-[5px]" tone="bg-white/[0.045]" />
          </span>
          <GhostChip w="w-[40px]" />
        </div>
      ))}
    </div>
  ),
}

// ─── Badges & chips ──────────────────────────────────────────────────────────

interface KitBadgeProps {
  children: ReactNode
  tone?: 'operational' | 'managed' | 'paused' | 'attention' | 'failed' | 'beta' | 'neutral'
  icon?: IconLike
  className?: string
}

/** Status text: a dot (or icon) and a plain label. */
export function KitBadge({ children, tone = 'neutral', icon: Icon, className = '' }: KitBadgeProps) {
  if (!Icon) return <StatusDot tone={tone} label={children} className={className} />
  return (
    <span className={`inline-flex items-center gap-1.5 text-[12px] leading-[16px] ${DOT_TEXT[tone]} ${className}`}>
      <Icon className="h-3 w-3" strokeWidth={2} />
      {children}
    </span>
  )
}

/** A small bordered tag for a category or a technical attribute. */
export function Tag({
  children,
  tone = 'neutral',
  mono = false,
  className = '',
}: {
  children: ReactNode
  tone?: 'neutral' | 'violet' | 'good' | 'warn' | 'bad'
  mono?: boolean
  className?: string
}) {
  // Status tags are neutral boxes; the text's brightness carries the state.
  const tones = {
    neutral: 'border-white/[0.09] bg-white/[0.03] text-zinc-400',
    violet:  'border-violet-300/20 bg-violet-400/[0.08] text-violet-200',
    good:    'border-white/[0.08] bg-white/[0.03] text-zinc-300',
    warn:    'border-white/[0.08] bg-white/[0.03] text-zinc-50',
    bad:     'border-white/[0.08] bg-white/[0.03] text-zinc-50',
  }
  return (
    <span
      className={`inline-flex h-[20px] flex-shrink-0 items-center gap-1 whitespace-nowrap ${R_TAG} border px-1.5 ${
        mono ? 'font-mono text-[11px]' : 'text-[11.5px] font-medium'
      } ${tones[tone]} ${className}`}
    >
      {children}
    </span>
  )
}

// ─── Meta row ────────────────────────────────────────────────────────────────

/**
 * The facts under an item's title: what it is, where, how old, its state.
 * Each fact is its own child, spaced apart rather than strung together with
 * middle dots, and the row is set in Geist. These rows used to be one mono
 * string ("missing_fk_index · watchlist_items · 1d ago · re-checked and
 * confirmed"), which made sentences and counts read as machine output. Wrap
 * the machine parts (a finding type, a table) in <MetaCode>.
 */
export function MetaRow({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <p className={`mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] leading-[16px] text-faint ${className}`}>
      {children}
    </p>
  )
}

/**
 * Server text that marks identifiers with backticks ("column `spoilers` on
 * `reviews`"), with each marked span set as code instead of printing the
 * backticks.
 */
export function TextWithCode({ text, codeClassName = 'text-zinc-300' }: { text: string; codeClassName?: string }) {
  const parts = text.split('`')
  // An unmatched backtick leaves an even number of parts: print it as written.
  if (parts.length % 2 === 0) return <>{text}</>
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <code key={i} className={`font-mono text-[12px] ${codeClassName}`}>
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  )
}

/** A machine identifier inside a <MetaRow>. */
export function MetaCode({ children }: { children: ReactNode }) {
  return <code className="font-mono text-[12px] text-zinc-400">{children}</code>
}

// ─── Buttons ─────────────────────────────────────────────────────────────────

interface KitButtonProps {
  children: ReactNode
  onClick?: () => void
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
  size?: 'sm' | 'md' | 'lg'
  icon?: IconLike
  iconRight?: IconLike
  disabled?: boolean
  /** Shows a spinner in place of the icon and keeps the label. */
  loading?: boolean
  type?: 'button' | 'submit'
  className?: string
  title?: string
  'aria-label'?: string
}

export const BUTTON_BASE = `inline-flex items-center justify-center gap-1.5 whitespace-nowrap font-medium ${R_CONTROL} transition-[background-color,border-color,color,box-shadow,transform] duration-150 active:scale-[0.98] disabled:pointer-events-none ${FOCUS}`

export const BUTTON_SIZES = {
  sm: 'h-[28px] px-2.5 text-[12px]',
  md: 'h-[32px] px-3 text-[13px]',
  /** A page's one primary action (New project, New case): the site's button, scaled for a tool. */
  lg: 'h-[36px] px-[14px] text-[13.5px]',
} as const

/**
 * Each variant carries its own disabled look. A blanket 40% opacity turned the
 * white primary into a mid-grey slab with dark text, which read as a broken
 * control rather than an unavailable one; a disabled primary is now a quiet
 * outlined well with muted text, so a page's next step is still legible.
 */
export const BUTTON_VARIANTS = {
  // White on dark: the landing page's primary recipe, scaled for a tool.
  primary:   'bg-white text-zinc-950 hover:bg-zinc-200 disabled:bg-white/[0.06] disabled:text-zinc-500 disabled:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)]',
  secondary: 'border border-white/[0.10] bg-white/[0.04] text-zinc-100 hover:border-white/[0.16] hover:bg-white/[0.07] disabled:border-white/[0.07] disabled:bg-transparent disabled:text-zinc-500',
  ghost:     'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-100 disabled:text-zinc-600',
  danger:    'border border-rose-400/25 bg-rose-500/[0.08] text-rose-200 hover:border-rose-400/40 hover:bg-rose-500/[0.14] disabled:border-rose-400/15 disabled:bg-transparent disabled:text-rose-200/40',
} as const

export function KitButton({
  children,
  onClick,
  variant = 'secondary',
  size = 'md',
  icon: Icon,
  iconRight: IconRight,
  disabled,
  loading = false,
  type = 'button',
  className = '',
  title,
  'aria-label': ariaLabel,
}: KitButtonProps) {
  const iconSize = size === 'sm' ? 'h-3.5 w-3.5' : 'h-[15px] w-[15px]'
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled || loading}
      title={title}
      aria-label={ariaLabel}
      aria-busy={loading || undefined}
      className={`${BUTTON_BASE} ${BUTTON_SIZES[size]} ${BUTTON_VARIANTS[variant]} ${className}`}
    >
      {loading ? <Spinner className={iconSize} /> : Icon && <Icon className={iconSize} strokeWidth={2} />}
      {children}
      {IconRight && <IconRight className={iconSize} strokeWidth={2} />}
    </button>
  )
}

/**
 * Navigation that looks like a KitButton. It stays a real link (prefetch,
 * Cmd-click, one focus stop) instead of a button inside an anchor, which is
 * invalid markup and a double tab stop for keyboard users.
 */
export function KitButtonLink({
  href,
  children,
  variant = 'secondary',
  size = 'md',
  icon: Icon,
  external = false,
  className = '',
}: {
  href: string
  children: ReactNode
  variant?: keyof typeof BUTTON_VARIANTS
  size?: keyof typeof BUTTON_SIZES
  icon?: IconLike
  /** Opens in a new tab, and says so to screen readers. */
  external?: boolean
  className?: string
}) {
  const iconSize = size === 'sm' ? 'h-3.5 w-3.5' : 'h-[15px] w-[15px]'
  return (
    <Link
      href={href}
      {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      className={`${BUTTON_BASE} ${BUTTON_SIZES[size]} ${BUTTON_VARIANTS[variant]} ${className}`}
    >
      {Icon && <Icon aria-hidden className={iconSize} strokeWidth={2} />}
      {children}
      {external && <span className="sr-only">(opens in a new tab)</span>}
    </Link>
  )
}

/** An icon-only button. `label` is required: it is the accessible name and the tooltip. */
export function IconButton({
  icon: Icon,
  label,
  onClick,
  disabled,
  active = false,
  className = '',
}: {
  icon: IconLike
  label: string
  onClick?: () => void
  disabled?: boolean
  active?: boolean
  className?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={`inline-flex h-[28px] w-[28px] flex-shrink-0 items-center justify-center ${R_CONTROL} transition-colors duration-150 disabled:pointer-events-none disabled:opacity-40 ${FOCUS} ${
        active ? 'bg-white/[0.08] text-zinc-100' : 'text-zinc-500 hover:bg-white/[0.05] hover:text-zinc-100'
      } ${className}`}
    >
      <Icon className="h-[15px] w-[15px]" strokeWidth={1.75} />
    </button>
  )
}

export function Spinner({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg className={`${className} animate-spin`} viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
      <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

// ─── Tabs ────────────────────────────────────────────────────────────────────

export function KitTabs({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div
      role="tablist"
      className={`scrollbar-hide flex items-center gap-1 overflow-x-auto border-b ${RULE} ${className}`}
    >
      {children}
    </div>
  )
}

export function KitTab({
  active,
  onClick,
  children,
  count,
}: {
  active: boolean
  onClick: () => void
  children: ReactNode
  count?: number
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`group relative -mb-px flex h-[40px] flex-shrink-0 items-center whitespace-nowrap px-2.5 text-[13px] font-medium transition-colors duration-150 ${FOCUS_INSET} ${
        active ? 'text-zinc-50' : 'text-faint hover:text-zinc-200'
      }`}
    >
      <span className="flex items-center gap-1.5 [&_svg]:h-[15px] [&_svg]:w-[15px]">
        {children}
        {typeof count === 'number' && (
          <span className={`text-[12px] font-normal tabular-nums ${active ? 'text-zinc-400' : 'text-faint'}`}>
            {count}
          </span>
        )}
      </span>
      <span
        aria-hidden
        className={`absolute inset-x-2.5 bottom-0 h-[1.5px] rounded-full transition-opacity duration-150 ${
          active ? 'bg-zinc-100 opacity-100' : 'bg-zinc-600 opacity-0 group-hover:opacity-40'
        }`}
      />
    </button>
  )
}

/**
 * A segmented control for switching a view in place (time ranges, list vs
 * detail). Tabs are for sections of a page; this is for one control's value.
 */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  size = 'md',
  label,
  className = '',
}: {
  value: T
  onChange: (value: T) => void
  options: Array<{ value: T; label: ReactNode; icon?: IconLike; title?: string }>
  size?: 'sm' | 'md'
  /** Accessible name for the group. */
  label: string
  className?: string
}) {
  const h = size === 'sm' ? 'h-[24px] px-2 text-[12px]' : 'h-[28px] px-2.5 text-[12.5px]'
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={`inline-flex flex-shrink-0 items-center gap-0.5 ${R_CONTROL} border ${EDGE} bg-white/[0.025] p-0.5 ${className}`}
    >
      {options.map((opt) => {
        const on = opt.value === value
        const OptIcon = opt.icon
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={on}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`inline-flex items-center gap-1.5 rounded-[5px] font-medium transition-[background-color,color] duration-150 ${h} ${FOCUS_INSET} ${
              on
                ? 'bg-white/[0.09] text-zinc-50 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                : 'text-faint hover:text-zinc-200'
            }`}
          >
            {OptIcon && <OptIcon className="h-3.5 w-3.5" strokeWidth={1.75} />}
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

// ─── List row ────────────────────────────────────────────────────────────────

interface ListRowProps {
  icon?: IconLike
  /** As StatTile's tone: status is monochrome, so `emerald` is mid grey and `amber` white. */
  iconTone?: 'violet' | 'emerald' | 'sky' | 'amber' | 'neutral'
  title: ReactNode
  subtitle?: ReactNode
  right?: ReactNode
  onClick?: () => void
  className?: string
}

export function ListRow({ icon: Icon, iconTone = 'neutral', title, subtitle, right, onClick, className = '' }: ListRowProps) {
  const interactive = !!onClick
  const Wrapper: any = interactive ? 'button' : 'div'
  return (
    <Wrapper
      {...(interactive ? { type: 'button' } : {})}
      onClick={onClick}
      className={`flex w-full items-center gap-3 px-4 py-[11px] text-left transition-colors duration-150 ${
        interactive ? `hover:bg-white/[0.025] ${FOCUS_INSET}` : ''
      } ${className}`}
    >
      {Icon && <Icon className={`h-4 w-4 flex-shrink-0 ${TONE_ICON[iconTone]}`} strokeWidth={1.75} />}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium text-zinc-200">{title}</div>
        {subtitle && <div className="mt-0.5 truncate text-[12px] text-faint">{subtitle}</div>}
      </div>
      {right && <div className="flex flex-shrink-0 items-center gap-2">{right}</div>}
    </Wrapper>
  )
}

// ─── Page chrome ─────────────────────────────────────────────────────────────

/** Standard outer wrapper for a document surface's content area. */
export function KitPage({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`${PAGE_WIDTH} ${PAGE_GUTTER} py-6 sm:py-8 ${className}`}>{children}</div>
}

/**
 * The header of a DOCUMENT surface: title, one sentence, actions. Tabs, when a
 * page has them, sit flush under it (pass `tabs`).
 *
 * `meta` is for one real fact about the page's state (a status, a count), not
 * a label that restates the product ("Governed", "Managed").
 */
export function PageHeader({
  title,
  description,
  actions,
  meta,
  tabs,
  breadcrumb,
  flush = false,
  className = '',
}: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  meta?: ReactNode
  tabs?: ReactNode
  /** A <Breadcrumbs> trail above the title, for a page one level down. */
  breadcrumb?: ReactNode
  /**
   * The header sits inside a page that already sets the width and gutter
   * (the account pages wrap everything in PAGE_WIDTH + PAGE_GUTTER), so it
   * adds neither. Replaces the `!px-0` override those pages used to pass.
   */
  flush?: boolean
  className?: string
}) {
  // Spacing in px: the root font is 13px, so rem steps (pt-7, pt-9) rendered at 81%.
  return (
    <header className={`${flush ? '' : `${PAGE_WIDTH} ${PAGE_GUTTER}`} pt-[28px] sm:pt-[36px] ${className}`}>
      {breadcrumb && <div className="mb-3">{breadcrumb}</div>}
      <div className={`flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between ${tabs ? 'pb-[20px]' : 'pb-[24px]'}`}>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className={`${T_PAGE} [text-wrap:balance]`}>{title}</h1>
            {meta}
          </div>
          {description && <p className={`mt-1.5 max-w-[72ch] ${T_LEDE} [text-wrap:pretty]`}>{description}</p>}
        </div>
        {actions && <div className="flex flex-shrink-0 flex-wrap items-center gap-2 sm:pt-0.5">{actions}</div>}
      </div>
      {tabs}
    </header>
  )
}

/**
 * The header row of an INSTRUMENT surface (a page that owns the viewport and
 * scrolls internally: Database, Storage, Functions, Realtime, Monitoring,
 * Auth). One 52px row: the section, its context, then controls.
 */
export function CommandBar({
  title,
  context,
  children,
  className = '',
}: {
  title: ReactNode
  /** Small facts after the title: a status, a count, the selected object. */
  context?: ReactNode
  /** Right-aligned controls. */
  children?: ReactNode
  className?: string
}) {
  return (
    <div
      className={`flex min-h-[52px] flex-shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b ${RULE} px-4 py-2.5 sm:px-5 ${className}`}
    >
      <div className="flex min-w-0 items-center gap-3">
        <h1 className="truncate text-[15px] font-semibold leading-[22px] tracking-[-0.014em] text-zinc-50">{title}</h1>
        {context && <div className="flex min-w-0 items-center gap-3 text-[12px] text-faint">{context}</div>}
      </div>
      {children && <div className="flex flex-shrink-0 flex-wrap items-center gap-2">{children}</div>}
    </div>
  )
}

/**
 * Where a page sits, for one level down (Support / Case #1). Every crumb but
 * the last is a real link; the last is the page itself, marked current.
 */
export function Breadcrumbs({ items }: { items: Array<{ label: ReactNode; href?: string }> }) {
  return (
    <nav aria-label="Breadcrumb">
      <ol className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12.5px] leading-[18px]">
        {items.map((item, i) => {
          const last = i === items.length - 1
          return (
            <li key={i} className="flex min-w-0 items-center gap-1.5">
              {item.href && !last ? (
                <Link
                  href={item.href}
                  className={`${R_TAG} truncate text-faint transition-colors duration-150 hover:text-zinc-100 ${FOCUS}`}
                >
                  {item.label}
                </Link>
              ) : (
                <span aria-current={last ? 'page' : undefined} className="truncate text-zinc-300">
                  {item.label}
                </span>
              )}
              {!last && (
                <ChevronRight aria-hidden className="h-3.5 w-3.5 flex-shrink-0 text-zinc-600" strokeWidth={1.75} />
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

/** A thin vertical rule between items in a command bar or toolbar. */
export function BarDivider() {
  return <span aria-hidden className="h-4 w-px flex-shrink-0 bg-white/[0.08]" />
}

/** A section inside a document surface: heading, sentence, content. */
export function PageSection({
  title,
  description,
  actions,
  children,
  className = '',
  id,
}: {
  title?: ReactNode
  description?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
  id?: string
}) {
  return (
    <section id={id} className={`scroll-mt-20 ${className}`}>
      {(title || actions) && <SectionTitle title={title} description={description} actions={actions} />}
      {children}
    </section>
  )
}

/** Two-column layout used by Auth, Storage, Realtime, etc. */
export function KitColumns({ main, side, sideWidth = 'lg:w-80' }: { main: ReactNode; side: ReactNode; sideWidth?: string }) {
  const width = sideWidth.startsWith('lg:') ? sideWidth : `lg:${sideWidth}`
  return (
    <div className="flex flex-col items-start gap-4 lg:flex-row">
      <div className="flex w-full min-w-0 flex-1 flex-col gap-4">{main}</div>
      <div className={`flex w-full flex-shrink-0 flex-col gap-4 ${width}`}>{side}</div>
    </div>
  )
}

// ─── Settings card ───────────────────────────────────────────────────────────

/**
 * One setting, or one small group of them: title, a sentence, the control,
 * and a footer that carries the hint on the left and the action on the right.
 * `danger` sets the footer of an irreversible action in a neutral box; the
 * destructive button in it is what carries rose, not the card.
 *
 * Pass `onSubmit` and the card becomes a form, so Enter in any field submits.
 */
export function SettingsCard({
  title,
  description,
  children,
  footer,
  actions,
  danger = false,
  onSubmit,
  layout = 'stacked',
  className = '',
}: {
  title: ReactNode
  description?: ReactNode
  children?: ReactNode
  /** Footer text, left side. */
  footer?: ReactNode
  /** Footer controls, right side. */
  actions?: ReactNode
  danger?: boolean
  onSubmit?: () => void
  /**
   * 'split' sets the title and sentence in a column beside the card from lg
   * up, the way a settings page reads: what the setting is on the left, the
   * control on the right. A stacked card in a settings page's narrow column
   * left half of a wide screen empty.
   */
  layout?: 'stacked' | 'split'
  className?: string
}) {
  const split = layout === 'split'
  const heading = (
    <>
      <h3 className="text-[15px] font-semibold leading-[22px] tracking-[-0.012em] text-zinc-50">
        {title}
      </h3>
      {description && (
        <div className="mt-1 max-w-[68ch] text-[13px] leading-[20px] text-zinc-400 [text-wrap:pretty]">{description}</div>
      )}
    </>
  )
  const inner = (
    <>
      <div className="px-5 pb-5 pt-5 sm:px-6">
        {/* In a split layout the heading also stays here below lg, where the
            two columns stack and the card must still say what it is. */}
        <div className={split ? 'lg:hidden' : ''}>{heading}</div>
        {children && <div className={split ? 'mt-4 lg:mt-0' : 'mt-4'}>{children}</div>}
      </div>
      {(footer || actions) && (
        <div
          className={`flex flex-col gap-3 border-t px-5 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6 ${
            danger ? 'border-white/[0.08] bg-white/[0.03]' : `${RULE} bg-white/[0.015]`
          }`}
        >
          <div className="min-w-0 text-[12.5px] leading-[18px] text-faint">{footer}</div>
          {actions && <div className="flex flex-shrink-0 items-center gap-2">{actions}</div>}
        </div>
      )}
    </>
  )
  const cls = `overflow-hidden ${PLATE} border ${EDGE} ${R_PANEL} ${split ? '' : className}`
  const card = onSubmit ? (
    <form
      className={cls}
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit()
      }}
    >
      {inner}
    </form>
  ) : (
    <div className={cls}>{inner}</div>
  )
  if (!split) {
    return onSubmit ? card : <section className={cls}>{inner}</section>
  }
  return (
    <section className={`grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,280px)_minmax(0,1fr)] lg:gap-10 ${className}`}>
      <div className="hidden min-w-0 lg:block lg:pt-1">{heading}</div>
      <div className="min-w-0">{card}</div>
    </section>
  )
}

/** A label/value list for read-only facts (ids, URLs, regions). */
export function DetailList({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <dl className={`divide-y divide-white/[0.06] ${className}`}>{children}</dl>
}

export function DetailRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-1.5 py-3 first:pt-0 last:pb-0 sm:grid-cols-[180px_minmax(0,1fr)] sm:items-center sm:gap-4">
      <dt className="text-[13px] text-zinc-400">{label}</dt>
      <dd className="min-w-0 text-[13px] text-zinc-200">{children}</dd>
    </div>
  )
}

// ─── Switch ──────────────────────────────────────────────────────────────────

/**
 * An on/off setting that takes effect the moment it is flipped. A checkbox
 * stays the control for a choice that is sent with a form. On is the white of
 * the primary action, not violet: violet is an accent, never a fill.
 */
export function KitSwitch({
  checked,
  onChange,
  label,
  disabled = false,
  className = '',
}: {
  checked: boolean
  onChange: (next: boolean) => void
  /** Accessible name: what is switched on or off. */
  label: string
  disabled?: boolean
  className?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[20px] w-[34px] flex-shrink-0 items-center rounded-full transition-[background-color,box-shadow] duration-150 disabled:pointer-events-none disabled:opacity-50 ${FOCUS} ${
        checked ? 'bg-zinc-100' : 'bg-white/[0.10] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]'
      } ${className}`}
    >
      <span
        aria-hidden
        className={`absolute left-[3px] h-[14px] w-[14px] rounded-full shadow-[0_1px_2px_rgba(0,0,0,0.45)] transition-[transform,background-color] duration-150 ${
          checked ? 'translate-x-[14px] bg-[#0c0d0f]' : 'translate-x-0 bg-zinc-400'
        }`}
      />
    </button>
  )
}

// ─── Inline note / banner ────────────────────────────────────────────────────

interface KitNoteProps {
  icon?: IconLike
  tone?: 'info' | 'warn' | 'success' | 'danger'
  title?: ReactNode
  children: ReactNode
  actions?: ReactNode
}

export function KitNote({ icon: Icon = Check, tone = 'info', title, children, actions }: KitNoteProps) {
  // Neutral boxes for every tone; the icon's brightness carries it: grey for
  // info and success, white for a warning or an error.
  const tones = {
    info:    { box: 'border-white/[0.08] bg-white/[0.025]', icon: 'text-zinc-300' },
    warn:    { box: 'border-white/[0.08] bg-white/[0.03]', icon: 'text-zinc-50' },
    success: { box: 'border-white/[0.08] bg-white/[0.03]', icon: 'text-zinc-300' },
    danger:  { box: 'border-white/[0.08] bg-white/[0.03]', icon: 'text-zinc-50' },
  }
  const t = tones[tone]
  return (
    <div
      role={tone === 'danger' || tone === 'warn' ? 'alert' : undefined}
      className={`flex items-start gap-3 ${R_CONTROL} border px-3.5 py-3 ${t.box}`}
    >
      <Icon className={`mt-[2px] h-4 w-4 flex-shrink-0 ${t.icon}`} strokeWidth={1.75} />
      <div className="min-w-0 flex-1 text-[13px] leading-[20px]">
        {title && <p className="mb-0.5 font-medium text-zinc-100">{title}</p>}
        <div className="text-zinc-400 [&_code]:font-mono [&_code]:text-[12px] [&_code]:text-zinc-300">{children}</div>
      </div>
      {actions && <div className="flex flex-shrink-0 items-center gap-2">{actions}</div>}
    </div>
  )
}

/**
 * A one-line notice that runs flush under an instrument surface's command bar:
 * the fact, then the action it calls for. For page-level state (a stale
 * session, an offline stream, work waiting), never for decoration.
 */
export function NoticeStrip({
  icon: Icon = Info,
  tone = 'neutral',
  children,
  action,
}: {
  icon?: IconLike
  tone?: 'neutral' | 'attention' | 'danger'
  children: ReactNode
  action?: ReactNode
}) {
  // Monochrome: a white icon over a neutral wash asks for the person.
  const iconTone = { neutral: 'text-zinc-500', attention: 'text-zinc-50', danger: 'text-zinc-50' }[tone]
  const wash = { neutral: '', attention: 'bg-white/[0.03]', danger: 'bg-white/[0.03]' }[tone]
  return (
    <div
      role={tone === 'neutral' ? undefined : 'alert'}
      className={`flex min-h-[44px] flex-shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b ${RULE} px-4 py-2 sm:px-5 ${wash}`}
    >
      <Icon className={`h-4 w-4 flex-shrink-0 ${iconTone}`} strokeWidth={1.75} />
      <div className="min-w-0 flex-1 text-[13px] leading-[20px] text-zinc-400 [&_strong]:font-medium [&_strong]:text-zinc-100">
        {children}
      </div>
      {action && <div className="flex flex-shrink-0 items-center gap-2">{action}</div>}
    </div>
  )
}

// ─── Checklist ───────────────────────────────────────────────────────────────

export function KitChecklist({ items }: { items: string[] }) {
  return (
    <ul className="space-y-2.5">
      {items.map((line) => (
        <li key={line} className="flex items-start gap-2.5">
          <Check className="mt-[3px] h-3.5 w-3.5 flex-shrink-0 text-zinc-300" strokeWidth={2} />
          <p className="text-[13px] leading-[20px] text-zinc-400">{line}</p>
        </li>
      ))}
    </ul>
  )
}

// ─── Fields ──────────────────────────────────────────────────────────────────

/**
 * A labelled field. The label names its control and the hint describes it.
 * With one element as the child, the field wires both itself: it gives the
 * control an id (keeping one it already has), points the label's htmlFor at
 * it and adds the hint to the control's aria-describedby. A field whose
 * control sits deeper passes `htmlFor` (the control's id) and `hintId`, and
 * points the control's aria-describedby at `hintId` itself.
 */
export function KitField({
  label,
  hint,
  htmlFor,
  hintId,
  children,
}: {
  label: ReactNode
  hint?: ReactNode
  htmlFor?: string
  hintId?: string
  children: ReactNode
}) {
  const autoId = useId()
  const describedBy = hintId ?? `${autoId}-hint`
  // A fragment takes no props, and a caller that names the control wires it itself.
  const only =
    !htmlFor && isValidElement<{ id?: string; 'aria-describedby'?: string }>(children) && children.type !== Fragment
      ? children
      : null
  const controlId = htmlFor ?? (only ? only.props.id ?? autoId : undefined)
  const control = only
    ? cloneElement(only, {
        id: controlId,
        'aria-describedby': hint
          ? [only.props['aria-describedby'], describedBy].filter(Boolean).join(' ')
          : only.props['aria-describedby'],
      })
    : children
  return (
    <div>
      <label htmlFor={controlId} className="mb-1.5 block text-[12.5px] font-medium leading-[18px] text-zinc-300">
        {label}
      </label>
      {control}
      {hint && (
        <p id={describedBy} className="mt-1.5 text-[12px] leading-[17px] text-faint">
          {hint}
        </p>
      )}
    </div>
  )
}

export const INPUT_BASE = `w-full ${WELL} border ${EDGE} ${R_CONTROL} text-[16px] text-zinc-100 placeholder:text-faint shadow-[inset_0_1px_2px_rgba(0,0,0,0.35)] transition-[border-color,box-shadow] duration-150 hover:border-white/[0.12] focus:border-white/30 focus:outline-none focus:ring-[3px] focus:ring-white/[0.08] disabled:opacity-50 sm:text-[13px]`

export const KitInput = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function KitInput(
  props,
  ref,
) {
  const { className = '', ...rest } = props
  return <input {...rest} ref={ref} className={`${INPUT_BASE} h-[36px] px-3 sm:h-[32px] ${className}`} />
})

export function KitTextarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const { className = '', ...rest } = props
  return <textarea {...rest} className={`${INPUT_BASE} resize-none px-3 py-2 leading-[20px] ${className}`} />
}

/**
 * A native select dressed like the console's inputs: its own chevron instead
 * of the operating system's, and dark option rows (Windows paints them white
 * otherwise). Native underneath, so the keyboard, screen readers and a phone's
 * own picker all still work.
 *
 * `variant="quiet"` is the in-row version (a role or access choice inside a
 * table row): no outline until hovered or focused, so a row of them reads as
 * values rather than a form. Phones keep 16px text so iOS does not zoom.
 */
export const KitSelect = forwardRef<
  HTMLSelectElement,
  React.SelectHTMLAttributes<HTMLSelectElement> & { variant?: 'field' | 'quiet'; wrapperClassName?: string }
>(function KitSelect(props, ref) {
  const { className = '', variant = 'field', wrapperClassName = '', children, ...rest } = props
  const look =
    variant === 'quiet'
      ? `h-[30px] ${R_CONTROL} border border-transparent bg-transparent pl-2.5 pr-7 text-[16px] font-normal text-zinc-200 transition-[background-color,border-color] duration-150 hover:border-white/[0.10] hover:bg-white/[0.03] focus:border-white/30 focus:outline-none focus:ring-[3px] focus:ring-white/[0.08] sm:text-[13px]`
      : `${INPUT_BASE} h-[36px] pl-3 pr-8 sm:h-[32px]`
  return (
    <div className={`relative ${variant === 'quiet' ? 'inline-flex' : 'w-full'} ${wrapperClassName}`}>
      <select
        ref={ref}
        {...rest}
        className={`${look} w-full cursor-pointer appearance-none disabled:cursor-not-allowed disabled:opacity-60 [&>option]:bg-[#16171b] [&>option]:text-zinc-100 ${className}`}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden
        className={`pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500 ${variant === 'quiet' ? 'right-2' : 'right-2.5'}`}
        strokeWidth={2}
      />
    </div>
  )
})

/** The states a glyph can mark. `idle` is a project that is not published yet. */
export type GlyphState = 'live' | 'idle' | 'busy' | 'paused' | 'failed' | 'waiting' | 'done'

// Monochrome: white asks for the person (waiting, failed, deploying), mid grey
// is normal (live), dim is quiet (not published, done a while ago).
const GLYPH_TONE: Record<GlyphState, string> = {
  live: 'text-zinc-300',
  idle: 'text-zinc-500',
  busy: 'text-zinc-50',
  paused: 'text-zinc-400',
  failed: 'text-zinc-50',
  waiting: 'text-zinc-50',
  done: 'text-zinc-500',
}

/**
 * A state as a shape, the way a CI log marks its lines: live ●, not published
 * ○, deploying ◐, paused ‖, failed ✕, waiting on you ◆, done ✓. The shape
 * carries the state, never hue; brightness only confirms it. The word is
 * always there for screen readers, and shown (`showLabel`) only where the
 * state asks the person to act, so a list does not repeat "Live" on every row.
 */
export function StatusGlyph({
  state,
  label,
  showLabel = false,
  className = '',
}: {
  state: GlyphState
  label: string
  showLabel?: boolean
  className?: string
}) {
  const tone = GLYPH_TONE[state]
  return (
    <span className={`inline-flex flex-shrink-0 items-center gap-1.5 ${className}`}>
      <svg aria-hidden viewBox="0 0 12 12" className={`h-[12px] w-[12px] flex-shrink-0 ${tone}`} fill="none">
        {state === 'live' && <circle cx="6" cy="6" r="4" fill="currentColor" />}
        {state === 'idle' && <circle cx="6" cy="6" r="3.6" stroke="currentColor" strokeWidth="1.5" />}
        {state === 'busy' && (
          <>
            <circle cx="6" cy="6" r="3.6" stroke="currentColor" strokeWidth="1.5" />
            <path d="M6 2.4a3.6 3.6 0 0 1 0 7.2Z" fill="currentColor" />
          </>
        )}
        {state === 'paused' && (
          <>
            <rect x="3" y="2.5" width="2" height="7" rx="0.6" fill="currentColor" />
            <rect x="7" y="2.5" width="2" height="7" rx="0.6" fill="currentColor" />
          </>
        )}
        {state === 'failed' && <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />}
        {state === 'waiting' && <path d="M6 1.8 10.2 6 6 10.2 1.8 6Z" fill="currentColor" />}
        {state === 'done' && <path d="M2.6 6.2 5 8.5l4.4-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />}
      </svg>
      {showLabel ? (
        <span className={`text-[12.5px] font-medium leading-[16px] ${state === 'failed' || state === 'waiting' || state === 'busy' ? 'text-zinc-50' : 'text-zinc-300'}`}>
          {label}
        </span>
      ) : (
        <span className="sr-only">{label}</span>
      )}
    </span>
  )
}

// ─── "More" trailing link (used in card headers) ─────────────────────────────

export function KitMoreLink({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`group inline-flex items-center gap-0.5 ${R_TAG} text-[12.5px] font-medium text-zinc-400 transition-colors duration-150 hover:text-zinc-100 ${FOCUS}`}
    >
      {children}
      <ChevronRight className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5" />
    </button>
  )
}

// ─── Small parts ─────────────────────────────────────────────────────────────

/** A keyboard key. */
export function Kbd({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={`inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-white/[0.10] bg-white/[0.04] px-1 font-sans text-[11px] font-medium leading-none text-zinc-400 ${className}`}
    >
      {children}
    </kbd>
  )
}

/** A loading placeholder shaped like the content it stands in for. */
export function Skeleton({ className = '' }: { className?: string }) {
  return <span aria-hidden className={`block animate-pulse rounded-[5px] bg-white/[0.06] ${className}`} />
}

/** Copies `value` and says so, in place, for 1.6s. */
export function CopyButton({
  value,
  label = 'Copy',
  className = '',
  showLabel = false,
  onCopied,
}: {
  value: string
  label?: string
  className?: string
  showLabel?: boolean
  /** After the value is on the clipboard: never handed the value itself. */
  onCopied?: () => void
}) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => clearTimeout(timer.current), [])
  const onCopy = useCallback(() => {
    navigator.clipboard?.writeText(value).then(
      () => {
        setCopied(true)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(false), 1600)
        onCopied?.()
      },
      () => {},
    )
  }, [value, onCopied])
  return (
    <button
      type="button"
      onClick={onCopy}
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
      className={`inline-flex h-[26px] flex-shrink-0 items-center justify-center gap-1.5 ${R_CONTROL} ${
        showLabel ? 'px-2' : 'w-[26px]'
      } text-[12px] font-medium transition-colors duration-150 ${FOCUS} ${
        copied ? 'text-zinc-300' : `${showLabel ? 'text-faint' : 'text-zinc-500'} hover:bg-white/[0.06] hover:text-zinc-100`
      } ${className}`}
    >
      {copied ? <Check className="h-3.5 w-3.5" strokeWidth={2.25} /> : <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />}
      {showLabel && <span aria-live="polite">{copied ? 'Copied' : label}</span>}
    </button>
  )
}

/**
 * A read-only value with a copy button. Copy always copies the whole value,
 * whatever is shown.
 *
 *   <CopyField value={url} />                          the field: a sunken mono box, cut with … when long
 *   <CopyField value={url} prefix="GET" wrap />        a method before it; long values wrap instead
 *   <CopyField value={password} masked />              •••• until Show; Copy still copies the password
 *   <CopyField value={id} variant="inline" />          no box: the value and a small copy button, in a row of facts
 *   <CopyField value={region} mono={false} />          words, not machine text
 */
export function CopyField({
  value,
  display,
  className = '',
  variant = 'field',
  mono = true,
  masked = false,
  prefix,
  wrap = false,
  label = 'Copy',
}: {
  value: string
  /** What to show instead of the value (a shortened URL). Copy still copies `value`. */
  display?: ReactNode
  className?: string
  variant?: 'field' | 'inline'
  /** Machine text (the default): ids, keys, URLs. False for words. */
  mono?: boolean
  /** Hidden behind dots until the person asks to see it. */
  masked?: boolean
  /** A short word before the value, such as an HTTP method. */
  prefix?: string
  /** Long values wrap instead of being cut. */
  wrap?: boolean
  /** The copy button's accessible name: "Copy endpoint URL". */
  label?: string
}) {
  const [shown, setShown] = useState(false)
  const hidden = masked && !shown
  // A fixed run of dots, so the mask does not say how long the secret is.
  const text = hidden ? '••••••••••••••••' : display ?? value
  const textCls = `min-w-0 flex-1 ${mono ? 'font-mono text-[12px]' : 'text-[13px]'} ${hidden ? 'tracking-[0.12em] text-faint' : 'text-zinc-300'} ${
    wrap ? 'whitespace-pre-wrap break-all' : 'truncate'
  }`
  const reveal = masked && (
    <button
      type="button"
      onClick={() => setShown((s) => !s)}
      aria-pressed={shown}
      aria-label={shown ? 'Hide value' : 'Show value'}
      title={shown ? 'Hide' : 'Show'}
      className={`inline-flex h-[26px] w-[26px] flex-shrink-0 items-center justify-center ${R_CONTROL} text-zinc-500 transition-colors duration-150 hover:bg-white/[0.06] hover:text-zinc-100 ${FOCUS}`}
    >
      {shown ? <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} /> : <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />}
    </button>
  )
  const tag = prefix && (
    <span className="inline-flex h-[18px] flex-shrink-0 items-center rounded-[4px] border border-white/[0.10] bg-white/[0.04] px-[5px] font-mono text-[10.5px] font-medium leading-none text-zinc-300">
      {prefix}
    </span>
  )
  if (variant === 'inline') {
    return (
      <span className={`inline-flex min-w-0 max-w-full items-center gap-1.5 ${className}`}>
        {tag}
        {mono ? <code className={textCls}>{text}</code> : <span className={textCls}>{text}</span>}
        {reveal}
        <CopyButton value={value} label={label} className="!h-[22px] !w-[22px]" />
      </span>
    )
  }
  return (
    <div
      className={`flex min-w-0 gap-2 ${WELL} border ${EDGE} ${R_CONTROL} pl-3 pr-1 ${
        wrap ? 'min-h-[34px] items-start py-[4px]' : 'h-[34px] items-center'
      } ${className}`}
    >
      {tag && <span className={wrap ? 'pt-[4px]' : ''}>{tag}</span>}
      {mono ? (
        <code className={`${textCls} ${wrap ? 'py-[4px] leading-[18px]' : ''}`}>{text}</code>
      ) : (
        <span className={`${textCls} ${wrap ? 'py-[3px] leading-[20px]' : ''}`}>{text}</span>
      )}
      <span className="flex flex-shrink-0 items-center">
        {reveal}
        <CopyButton value={value} label={label} />
      </span>
    </div>
  )
}

/**
 * The console's empty-state next step. Building happens through the user's
 * coding agent, so the most useful thing an empty section can offer is the
 * request to send it, one click to copy. Pass several to offer a choice.
 *
 * A request is prose, so it is set in Geist. It used to be mono behind a `›`
 * glyph, which read as a terminal the user could type into, and broke the
 * rule that mono is for machine text.
 */
export function AgentPrompt({
  prompt,
  label = 'Ask your agent',
  className = '',
}: {
  prompt: string | readonly string[]
  label?: string
  className?: string
}) {
  const prompts = typeof prompt === 'string' ? [prompt] : prompt
  return (
    <div className={`w-full overflow-hidden ${R_PANEL} border ${EDGE} ${WELL} text-left ${className}`}>
      <p className={`border-b ${RULE} px-3.5 py-2 text-[12px] leading-[16px] text-faint`}>{label}</p>
      <ul className={`divide-y ${KIT.divide}`}>
        {prompts.map((p) => (
          <li key={p} className="flex items-start gap-3 py-2 pl-3.5 pr-1.5">
            <p className="min-w-0 flex-1 py-[3px] text-[13px] leading-[20px] text-zinc-200 [text-wrap:pretty]">{p}</p>
            <CopyButton value={p} label="Copy prompt" />
          </li>
        ))}
      </ul>
    </div>
  )
}


// ─── Menus ───────────────────────────────────────────────────────────────────

/** Closes a menu on an outside click or Escape. Attach the ref to the wrapper. */
export function useDismiss(open: boolean, close: () => void, also?: React.RefObject<HTMLElement | null>) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (ref.current?.contains(target) || also?.current?.contains(target)) return
      close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, close, also])
  return ref
}

export function MenuPanel({
  children,
  align = 'left',
  width = 'w-[260px]',
  placement,
}: {
  children: ReactNode
  align?: 'left' | 'right'
  width?: string
  /**
   * Set when the panel is placed by its caller (OverflowMenu renders it in a
   * portal with fixed coordinates): it then carries no position of its own
   * and only says which way it opened, for the animation's origin.
   */
  placement?: 'below' | 'above'
}) {
  const up = placement === 'above'
  const origin = `${up ? 'origin-bottom' : 'origin-top'}-${align === 'right' ? 'right' : 'left'}`
  const position = placement
    ? ''
    : `absolute top-full z-40 mt-1.5 ${align === 'right' ? 'right-0' : 'left-0'}`
  return (
    <motion.div
      role="menu"
      initial={{ opacity: 0, y: up ? 4 : -4, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: up ? 4 : -4, scale: 0.98 }}
      transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
      className={`${position} ${origin} ${width} overflow-hidden rounded-[10px] ${RAISE} ${FLOAT} p-1`}
    >
      {children}
    </motion.div>
  )
}

export function MenuItem({
  icon: Icon,
  children,
  onClick,
  href,
  danger = false,
  disabled = false,
  trailing,
}: {
  icon?: IconLike
  children: ReactNode
  onClick?: () => void
  href?: string
  danger?: boolean
  disabled?: boolean
  trailing?: ReactNode
}) {
  const cls = `flex w-full items-center gap-2.5 rounded-[6px] px-2.5 py-[7px] text-left text-[13px] transition-colors disabled:pointer-events-none disabled:opacity-40 ${
    danger ? 'text-zinc-300 hover:bg-rose-500/[0.10] hover:text-rose-200' : 'text-zinc-300 hover:bg-white/[0.06] hover:text-zinc-50'
  } focus-visible:bg-white/[0.06] focus-visible:outline-none`
  const inner = (
    <>
      {Icon && <Icon className={`h-[15px] w-[15px] flex-shrink-0 ${danger ? 'text-rose-300/80' : 'text-zinc-500'}`} strokeWidth={1.75} />}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {trailing}
    </>
  )
  if (href) {
    return (
      <a role="menuitem" href={href} onClick={onClick} className={cls}>
        {inner}
      </a>
    )
  }
  return (
    <button role="menuitem" type="button" onClick={onClick} disabled={disabled} className={cls}>
      {inner}
    </button>
  )
}

export function MenuSeparator() {
  return <div role="separator" className="mx-1 my-1 h-px bg-white/[0.07]" />
}

/**
 * A row's secondary actions behind one "…" button, so a list row carries one
 * visible action instead of five. Items close the menu when chosen.
 */
export function OverflowMenu({
  label,
  items,
  disabled,
  width = 'w-[200px]',
}: {
  /** Accessible name, e.g. "Actions for https://…" */
  label: string
  items: Array<
    | { separator: true }
    | { label: string; icon?: IconLike; onClick: () => void; danger?: boolean; disabled?: boolean }
  >
  disabled?: boolean
  width?: string
}) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  const panelRef = useRef<HTMLDivElement>(null)
  const ref = useDismiss(open, close, panelRef)
  // The menu is drawn in a portal at fixed coordinates, so a panel with
  // overflow-hidden (every list panel) can no longer clip it, and it opens
  // upward when the row sits near the bottom of the screen.
  const [place, setPlace] = useState<{ top?: number; bottom?: number; right: number } | null>(null)
  const measure = useCallback(() => {
    const trigger = ref.current
    if (!trigger) return
    const r = trigger.getBoundingClientRect()
    const estimate = items.length * 34 + 16
    const below = window.innerHeight - r.bottom
    const up = below < estimate && r.top > below
    const right = Math.max(8, window.innerWidth - r.right)
    setPlace(up ? { bottom: window.innerHeight - r.top + 6, right } : { top: r.bottom + 6, right })
  }, [ref, items.length])
  useLayoutEffect(() => {
    if (open) measure()
  }, [open, measure])
  useEffect(() => {
    if (!open) return
    // A fixed menu would drift from its row on scroll; close it instead, as native menus do.
    const onScroll = (e: Event) => {
      if (panelRef.current && e.target instanceof Node && panelRef.current.contains(e.target)) return
      setOpen(false)
    }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', close)
    // Keyboard: focus moves into the menu (it no longer follows its button in the page order).
    const first = panelRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')
    first?.focus()
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', close)
    }
  }, [open, close, place])
  const onMenuKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(panelRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [])
    const at = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = e.key === 'ArrowDown' ? (at + 1) % items.length : (at - 1 + items.length) % items.length
      items[next]?.focus()
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      items[e.key === 'Home' ? 0 : items.length - 1]?.focus()
    } else if (e.key === 'Tab' || e.key === 'Escape') {
      e.preventDefault()
      setOpen(false)
      ref.current?.querySelector<HTMLElement>('button')?.focus()
    }
  }
  const up = place?.bottom !== undefined
  return (
    <div className="relative" ref={ref}>
      <IconButton icon={MoreHorizontal} label={label} onClick={() => setOpen((o) => !o)} disabled={disabled} active={open} />
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {open && place && (
              <div
                ref={panelRef}
                onKeyDown={onMenuKey}
                style={{ position: 'fixed', top: place.top, bottom: place.bottom, right: place.right, zIndex: 60 }}
              >
          <MenuPanel align="right" width={width} placement={up ? 'above' : 'below'}>
            {items.map((item, i) =>
              'separator' in item ? (
                <MenuSeparator key={`sep-${i}`} />
              ) : (
                <MenuItem
                  key={item.label}
                  icon={item.icon}
                  danger={item.danger}
                  disabled={item.disabled}
                  onClick={() => {
                    setOpen(false)
                    item.onClick()
                  }}
                >
                  {item.label}
                </MenuItem>
              ),
            )}
          </MenuPanel>
              </div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  )
}

// ─── Modal ───────────────────────────────────────────────────────────────────
// The one sanctioned dialog. A dim scrim, the raised surface, the float
// elevation, hairline-separated header and footer. On phones it is a bottom
// sheet. Focus moves in on open, cycles inside, and returns on close.

interface KitModalProps {
  open: boolean
  onClose: () => void
  title: ReactNode
  description?: ReactNode
  children?: ReactNode
  footer?: ReactNode
  /** Tailwind max-width class for the panel */
  width?: string
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function KitModal({ open, onClose, title, description, children, footer, width = 'max-w-md' }: KitModalProps) {
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const restoreRef = useRef<HTMLElement | null>(null)
  // Callers pass onClose inline. Reading it through a ref keeps the effect
  // below keyed on `open` alone, so a re-render while typing never re-runs the
  // focus handling and pulls the caret out of the field.
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    if (!open) return
    restoreRef.current = document.activeElement as HTMLElement | null
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    // Move focus in after the panel mounts: the first field if there is one,
    // else the panel itself so screen readers announce the title.
    const t = setTimeout(() => {
      const panel = panelRef.current
      if (!panel) return
      const field = panel.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled]), select:not([disabled])')
      ;(field ?? panel).focus()
    }, 30)
    return () => {
      window.removeEventListener('keydown', onKey)
      clearTimeout(t)
      restoreRef.current?.focus?.()
    }
  }, [open])

  const trapTab = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !panelRef.current) return
    const nodes = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE))
    if (nodes.length === 0) return
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center p-0 sm:items-center sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="absolute inset-0 bg-black/65"
            onClick={onClose}
          />
          <motion.div
            ref={panelRef}
            tabIndex={-1}
            onKeyDown={trapTab}
            initial={{ opacity: 0, y: 12, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.99 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className={`relative w-full ${width} ${RAISE} ${FLOAT} overflow-hidden overscroll-contain rounded-t-[16px] pb-[env(safe-area-inset-bottom)] focus:outline-none sm:rounded-[14px] sm:pb-0`}
          >
            <div className="flex justify-center pb-1 pt-2.5 sm:hidden" aria-hidden>
              <div className="h-1 w-9 rounded-full bg-white/20" />
            </div>
            <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-4">
              <div className="min-w-0">
                <h2 id={titleId} className="text-[15px] font-semibold leading-[22px] tracking-[-0.012em] text-zinc-50">
                  {title}
                </h2>
                {description && (
                  <div className="mt-1 text-[13px] leading-[20px] text-zinc-400 [text-wrap:pretty]">{description}</div>
                )}
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className={`-mr-1.5 -mt-0.5 flex h-[28px] w-[28px] flex-shrink-0 items-center justify-center ${R_CONTROL} text-zinc-500 transition-colors duration-150 hover:bg-white/[0.06] hover:text-zinc-100 ${FOCUS}`}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {children && <div className="max-h-[70vh] overflow-y-auto px-5 pb-5 pt-1">{children}</div>}
            {footer && (
              <div className={`flex flex-col-reverse items-stretch justify-end gap-2 border-t ${RULE} bg-white/[0.015] px-5 py-3 sm:flex-row sm:items-center`}>
                {footer}
              </div>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )
}

// ─── Confirm dialog ──────────────────────────────────────────────────────────
// Replaces native alert()/confirm() and hand-rolled per-page ConfirmDialogs.

interface KitConfirmDialogProps {
  open: boolean
  onCancel: () => void
  onConfirm: () => void
  title: ReactNode
  description?: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  busy?: boolean
  children?: ReactNode
  /**
   * Whether History can bring it back, said in decision 8's words after the
   * description (components/console/undo.ts): `true` "You can undo this in
   * History.", `{ detail: 'code and all' }`, `{ days: 7, detail: 'rows
   * included' }` "You can undo it from History for 7 days, rows included.",
   * `false` "You can't undo this." Unset for a confirm that destroys nothing.
   */
  undoable?: Undoable
  /** With `undoable={false}`: what is lost, after "You can't undo this." */
  lost?: ReactNode
  /**
   * Typed confirmation: the confirm button stays off until this exact text is
   * typed (a project's or a table's name).
   */
  requireText?: string
}

export function KitConfirmDialog({
  open,
  onCancel,
  onConfirm,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false,
  busy = false,
  children,
  undoable,
  lost,
  requireText,
}: KitConfirmDialogProps) {
  const [typed, setTyped] = useState('')
  const [wasOpen, setWasOpen] = useState(open)
  const typedId = useId()
  // Each opening starts from an empty field (reset while rendering, not in an effect).
  if (open !== wasOpen) {
    setWasOpen(open)
    if (!open) setTyped('')
  }
  const ready = !requireText || typed === requireText
  const confirm = () => {
    if (ready && !busy) onConfirm()
  }
  const undo = undoable === undefined ? null : undoSentence(undoable)
  return (
    <KitModal
      open={open}
      onClose={onCancel}
      title={title}
      description={
        description || undo ? (
          <>
            {description}
            {description && undo ? ' ' : null}
            {undo}
            {undo && undoable === false && lost ? <> {lost}</> : null}
          </>
        ) : undefined
      }
      footer={
        <>
          <KitButton variant="ghost" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </KitButton>
          <KitButton variant={danger ? 'danger' : 'primary'} onClick={confirm} loading={busy} disabled={!ready}>
            {busy ? 'Working…' : confirmLabel}
          </KitButton>
        </>
      }
    >
      {children || requireText ? (
        <>
          {children}
          {requireText && (
            <div className={children ? 'mt-4' : ''}>
              <label htmlFor={typedId} className="mb-1.5 block text-[12.5px] leading-[18px] text-zinc-300">
                Type <span className="font-medium text-zinc-50 [overflow-wrap:anywhere]">{requireText}</span> to confirm
              </label>
              <KitInput
                id={typedId}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    confirm()
                  }
                }}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
          )}
        </>
      ) : null}
    </KitModal>
  )
}

// ─── Choices ─────────────────────────────────────────────────────────────────
// White checkbox and radio with 28px hit targets (components/console/controls.tsx).

export { KitCheckbox, KitRadio, type KitCheckboxProps, type KitRadioProps } from '@/components/console/controls'

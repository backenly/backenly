'use client'

/**
 * The frame every example plate sits in (round 3, round3-C §1): the console's
 * panel, opaque so nothing in it sits on the threshold's light, filling the
 * canvas below the screen's headline. Its head carries the "Example" chip,
 * the project's name and, at its end, the console page the plate is taken
 * from with that page's sidebar icon, so it teaches where things live.
 *
 *   [Example]  Task tracker                                      ⑂ Branches
 *   ─────────────────────────────────────────────────────────────────────────
 *   (the plate)
 *
 * The frame and its head stay put while Build, Approve and Check change what
 * is inside; the page name swaps in place.
 *
 * Height: it fills what the screen leaves (flex-1) and never clips. It can
 * grow past that when its content needs to (`overflow-clip` keeps a flex
 * item's content-based minimum height, which `overflow-hidden` would drop),
 * and it is at least 360px from md up. On a phone it is as tall as its
 * content.
 */

import { useCallback, type ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { PLATE_WORDS } from './example'

/** E-OUT, the console's own curve. */
export const E_OUT = [0.16, 1, 0.3, 1] as const

/**
 * Plate type (round3-C §1, S3): nothing in a plate under 14px but the Example
 * chip; meta is zinc-400, never faint (7.2:1 on the plate).
 */
export const T = {
  focal: 'text-[18px] font-medium leading-[26px] tracking-[-0.015em] text-white md:text-[20px] md:leading-[28px]',
  title: 'text-[16px] font-medium leading-[24px] tracking-[-0.006em] text-zinc-50',
  content: 'text-[15px] leading-[24px] text-zinc-200',
  meta: 'text-[14px] leading-[20px] text-zinc-400',
  mono: 'font-mono text-[14px] leading-[22px]',
  chip: 'inline-flex h-[26px] items-center rounded-[5px] border border-white/[0.10] bg-white/[0.03] px-[8px] font-mono text-[14px] leading-[20px] text-zinc-200',
} as const

/** A plate's sections pad less in a short window (under 700px tall), so a plate fits a 13" laptop. */
export const PAD = 'p-[16px] md:p-[24px] md:[@media(max-height:699px)]:p-[20px]'

/**
 * A row arriving: 6px up with opacity over 280 ms on E-OUT (round3-B: plate
 * rows are 40px+, so the console's 4px would not read). Opacity only, over
 * 150 ms, under reduced motion. Important: the console's rows carry a colour
 * transition of their own.
 */
export function rise(on: boolean): string {
  return `!transition-[opacity,transform] !duration-[280ms] !ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:!transition-opacity motion-reduce:!duration-150 ${
    on ? 'opacity-100' : 'translate-y-[6px] opacity-0 motion-reduce:translate-y-0'
  }`
}

/** Something appearing in place: opacity only (a step, a line, a chip). */
export function fade(on: boolean, ms: 120 | 180 | 200 = 200): string {
  const d = ms === 120 ? 'duration-[120ms]' : ms === 180 ? 'duration-[180ms]' : 'duration-200'
  return `transition-opacity ${d} ease-out motion-reduce:duration-150 ${on ? 'opacity-100' : 'opacity-0'}`
}

/**
 * One value giving way to another in place: both stacked in one grid cell, so
 * the cell keeps the wider one's width and nothing beside it moves. Numbers
 * and words swap, never roll (round 2 D18). The old one leaves first (90 ms)
 * and the new one arrives after it (`ms`), so two different words are never
 * seen on top of each other.
 */
export function Swap({ from, to, on, ms = 120, className = '' }: { from: ReactNode; to: ReactNode; on: boolean; ms?: 120 | 200; className?: string }) {
  const leave = { transition: 'opacity 90ms ease-out', opacity: 0 }
  const arrive = { transition: `opacity ${ms}ms ease-out 90ms`, opacity: 1 }
  return (
    // align-top: an inline grid sitting on the text baseline would make its line taller than the text.
    <span className={`inline-grid align-top [&>*]:[grid-area:1/1] ${className}`}>
      <span aria-hidden={on || undefined} className="motion-reduce:!transition-none" style={on ? leave : arrive}>
        {from}
      </span>
      <span aria-hidden={!on || undefined} className="motion-reduce:!transition-none" style={on ? arrive : leave}>
        {to}
      </span>
    </span>
  )
}

/**
 * Makes a subtree unreachable: no focus, no clicks, nothing read. React 18
 * does not know `inert`, so it is set on the element directly.
 */
export function useInertRef() {
  return useCallback((el: HTMLElement | null) => {
    if (el) el.setAttribute('inert', '')
  }, [])
}

export interface PlatePage {
  id: string
  label: string
  icon: LucideIcon
}

/** The "Example" chip: the only 13px text in a plate. */
export function ExampleChip() {
  return (
    <span className="inline-flex h-[24px] flex-shrink-0 items-center rounded-[5px] border border-white/[0.09] bg-white/[0.03] px-[8px] text-[13px] font-medium leading-[18px] text-zinc-300">
      {PLATE_WORDS.example}
    </span>
  )
}

export function PlateFrame({
  pages = [],
  current,
  children,
  className = '',
  label = PLATE_WORDS.project,
}: {
  /** Every page this frame can name (they swap in place, so the head keeps one width). Empty: no page. */
  pages?: readonly PlatePage[]
  current?: string
  children: ReactNode
  className?: string
  /** The project the example is about. */
  label?: string
}) {
  return (
    <div className={`flex flex-col overflow-clip rounded-[10px] border border-white/[0.08] bg-[#0f1012] ${className}`}>
      <div className="flex min-h-[48px] flex-shrink-0 items-center gap-[12px] border-b border-white/[0.06] px-[16px] py-[8px] md:min-h-[52px] md:px-[24px]">
        <ExampleChip />
        {/* Never cut: on the narrowest phones the page name gives way instead. */}
        <span className="min-w-0 text-[15px] font-medium leading-[22px] text-zinc-100 [overflow-wrap:anywhere]">{label}</span>
        {pages.length > 0 && (
          // Where this is in the console: the page's own sidebar icon and name.
          <span className="ml-auto hidden flex-shrink-0 justify-items-end min-[380px]:grid [&>*]:[grid-area:1/1]">
            {pages.map((p) => {
              const Icon = p.icon
              const on = p.id === current
              return (
                <span key={p.id} aria-hidden={!on || undefined} className={`inline-flex items-center gap-[8px] ${fade(on)}`}>
                  <Icon aria-hidden className="h-[16px] w-[16px] text-zinc-500" strokeWidth={1.75} />
                  <span className="text-[14px] leading-[20px] text-zinc-400">{p.label}</span>
                </span>
              )
            })}
          </span>
        )}
      </div>
      {children}
    </div>
  )
}

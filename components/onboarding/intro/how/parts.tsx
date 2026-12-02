'use client'

/**
 * The plain row parts the introduction's plates are built from, exported so
 * Welcome's picture uses the same ones (DECISIONS-R3 ownership). A row is a
 * product record at plate scale (round3-C §1): who did it (ActorMark, 28px),
 * what happened in plain words (16px), a meta line (14px zinc-400), and how
 * it ended at the right (a glyph shape; a word only when it asks for the
 * person).
 *
 *   (Y)  You approved it, and it went live                              ✓
 *   (▣)  Backenly added a missing index on its own                      ✓
 *   (›_) Your agent asked to delete the notes field      ◆ Waiting on you
 *
 *   <ExampleRows>
 *     <ExampleRow actor="you" message title="“Add projects and tasks to my task tracker.”" />
 *     <ExampleRow actor="agent" title="Your agent built projects and tasks on a preview copy" state="done" />
 *     <ExampleRow actor="agent" title="…" state="waiting" stateWord="Waiting on you" />
 *   </ExampleRows>
 *
 * On a phone the state moves under the words.
 */

import type { ReactNode } from 'react'
import { StatusGlyph, type GlyphState } from '@/components/inspector/kit'
import { ActorMark } from '@/components/console/ActorMark'
import { T } from './Plate'

export type ExampleActor = 'you' | 'agent' | 'backenly'

const ACTOR = {
  you: { type: 'person', label: 'You' },
  agent: { type: 'agent', label: 'Your agent' },
  backenly: { type: 'backenly', label: 'Backenly' },
} as const

/** The state words a glyph stands for, read by screen readers when no word is shown. */
const GLYPH_WORD: Partial<Record<GlyphState, string>> = { done: 'Done', waiting: 'Waiting on you', busy: 'Running', failed: 'Failed', idle: 'Not started' }

/**
 * How something ended: the glyph at 14px, and the word beside it when there
 * is one to show (15px; white when it asks for the person).
 */
export function ExampleState({ state, word, className = '' }: { state: GlyphState; word?: ReactNode; className?: string }) {
  const asks = state === 'waiting' || state === 'failed' || state === 'busy'
  if (!word) {
    return <StatusGlyph state={state} label={GLYPH_WORD[state] ?? state} className={`[&>svg]:!h-[14px] [&>svg]:!w-[14px] ${className}`} />
  }
  return (
    <span className={`inline-flex items-center gap-[8px] ${className}`}>
      <span aria-hidden className="inline-flex">
        <StatusGlyph state={state} label="" className="[&>svg]:!h-[14px] [&>svg]:!w-[14px]" />
      </span>
      <span className={`text-[15px] leading-[22px] ${asks ? 'font-medium text-zinc-50' : 'text-zinc-300'}`}>{word}</span>
    </span>
  )
}

/** The list rows sit in: hairlines between them, none around. */
export function ExampleRows({ children, className = '', label }: { children: ReactNode; className?: string; label?: string }) {
  return (
    <ul aria-label={label} className={`divide-y divide-white/[0.06] ${className}`}>
      {children}
    </ul>
  )
}

export function ExampleRow({
  actor,
  title,
  meta,
  state,
  stateWord,
  message = false,
  children,
  className = '',
  as: Tag = 'li',
}: {
  actor: ExampleActor
  /** What happened, in plain words. */
  title: ReactNode
  /** Who and when, or the product's own label for it. */
  meta?: ReactNode
  /** How it ended: done ✓, waiting ◆ (asks for the person), busy ◐. None for a message. */
  state?: GlyphState
  /** The state in words, shown beside the glyph: only where it asks for the person, or where the plate tells it. */
  stateWord?: ReactNode
  /** Something the person said (the request): set as reading text, not as a row title. */
  message?: boolean
  /** More lines under the meta. */
  children?: ReactNode
  className?: string
  as?: 'li' | 'div'
}) {
  // The title shares its line with how it ended; the meta and anything more run under both, full width.
  return (
    <Tag className={`grid grid-cols-[28px_minmax(0,1fr)] items-start gap-x-[14px] px-[16px] py-[14px] sm:grid-cols-[28px_minmax(0,1fr)_auto] md:px-[24px] md:py-[16px] ${className}`}>
      <ActorMark actor={ACTOR[actor]} size={28} className="row-span-4 -mt-[2px]" />
      <p className={`min-w-0 ${message ? T.content : T.title} [overflow-wrap:anywhere]`}>{title}</p>
      {state && (
        <div className="hidden pt-[1px] sm:block">
          <ExampleState state={state} word={stateWord} />
        </div>
      )}
      {meta && <div className={`col-start-2 mt-[2px] flex min-w-0 flex-wrap items-baseline gap-x-[16px] gap-y-[2px] sm:col-span-2 ${T.meta}`}>{meta}</div>}
      {children && <div className="col-start-2 min-w-0 sm:col-span-2">{children}</div>}
      {state && (
        <div className="col-start-2 mt-[8px] sm:hidden">
          <ExampleState state={state} word={stateWord} />
        </div>
      )}
    </Tag>
  )
}

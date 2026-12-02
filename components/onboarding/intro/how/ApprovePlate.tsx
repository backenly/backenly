'use client'

/**
 * Approve (round 3, R6): your agent asks to make its copy live, and you
 * decide. Nothing presses itself.
 *
 *   ⑃  Your agent asks                                  │ Live backend
 *      Add projects and tasks to your live backend      │ No tables yet
 *      Merge preview branch "task-tracker" into prod…   ├─────────────────────────────
 *      Adds 2 new tables, projects and tasks. Nothing   │ History
 *      that exists is changed. Show SQL                 │ Approve the example to see
 *                                                       │ what happens.
 *      [Reject] [Approve & run]                         │
 *
 * After Approve & run: "Running…" briefly, as the real card does, then "Ran"
 * with "The tables are live."; the History row lands (the main effect) with
 * its three steps in plain words; Live backend swaps to "2 tables: projects,
 * tasks"; then "Undo this change" with its limit beside it, and "That was the
 * example. Yours will look the same." Reject says the live backend didn't
 * change, with Try again.
 *
 * The decision sits at the foot of the card, so opening the SQL never moves
 * Approve & run, and no empty height is kept for it (R6). Continue is the
 * rail's and is never gated on this plate.
 */

import { useEffect, useId, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { RotateCcw } from 'lucide-react'
import { BUTTON_BASE, BUTTON_SIZES, BUTTON_VARIANTS, Spinner, StatusGlyph } from '@/components/inspector/kit'
import { FOCUS } from '@/components/console/tokens'
import { APPROVE, SPOKEN, STATEMENTS } from './example'
import { ExampleRow, ExampleState } from './parts'
import { E_OUT, fade, PAD, rise, Swap, T } from './Plate'
import { useMarks } from './useMarks'

export type Decision = 'waiting' | 'running' | 'ran' | 'rejected'

/** The person's decision on the example, kept for the page's life: coming back shows how it ended. */
let remembered: Decision = 'waiting'

/** ms after the click (round3-B §4). */
const RAN_AT = 360
const ROW_AT = 480
const STEP_AT = [640, 700, 760] as const
const LIVE_AT = 860
const UNDO_AT = 1060
const AFTER_AT = 1220
const MARKS = [0, RAN_AT, ROW_AT, ...STEP_AT, LIVE_AT, UNDO_AT, AFTER_AT] as const

/** The plate's buttons: the kit's lg, at plate size (round3-C §1). */
const BTN = `${BUTTON_BASE} ${BUTTON_SIZES.lg} !h-[44px] flex-1 !px-[16px] !text-[15px] sm:!h-[40px] sm:flex-none [@media(pointer:coarse)]:!h-[44px]`

export function ApprovePlate({ announce }: { announce: (s: string) => void }) {
  const [decision, setDecision] = useState<Decision>(remembered === 'running' ? 'ran' : remembered)
  const { at, play, quiet } = useMarks(MARKS, { id: 'how:approve', auto: false, finished: remembered === 'ran' || remembered === 'running' })
  const [sql, setSql] = useState(false)
  const sqlId = useId()
  const approveRef = useRef<HTMLButtonElement>(null)
  const againRef = useRef<HTMLButtonElement>(null)
  const resultRef = useRef<HTMLDivElement>(null)
  const effectRef = useRef<HTMLDivElement>(null)
  const refocus = useRef<'approve' | 'again' | 'result' | null>(null)
  const timer = useRef(0)

  useEffect(() => () => window.clearTimeout(timer.current), [])

  // Focus follows what replaced the control that was pressed, once it is on screen.
  useEffect(() => {
    const to = refocus.current
    refocus.current = null
    if (to === 'approve') approveRef.current?.focus()
    else if (to === 'again') againRef.current?.focus()
    else if (to === 'result') {
      resultRef.current?.focus({ preventScroll: true })
      // On a phone the record lands below the card: bring it into view (nothing moves where it already shows).
      effectRef.current?.scrollIntoView({ block: 'nearest', behavior: quiet ? 'auto' : 'smooth' })
    }
  }, [decision, quiet])

  const set = (d: Decision, focus: 'approve' | 'again' | 'result' | null) => {
    remembered = d
    refocus.current = focus
    setDecision(d)
  }

  const approve = () => {
    if (decision !== 'waiting') return
    play()
    if (quiet) {
      set('ran', 'result')
      announce(SPOKEN.ran)
      return
    }
    // The real card's own wait (ReviewQueuePanel: "Running…"), then its word.
    set('running', null)
    timer.current = window.setTimeout(() => {
      set('ran', 'result')
      announce(SPOKEN.ran)
    }, RAN_AT)
  }

  const ran = decision === 'ran'
  const after = decision === 'running' || ran
  const shown = (m: number) => after && at(m)

  return (
    <div className="grid flex-1 lg:grid-cols-[minmax(0,1fr)_400px]">
      {/* The request, as the review queue shows it, in plain words first. */}
      <div className={`flex min-w-0 flex-col ${PAD}`}>
        <div>
          <div className="min-w-0">
            <p className={T.meta}>{APPROVE.asks}</p>
            <p className={`mt-[4px] ${T.focal} md:[@media(max-height:699px)]:mt-[2px]`}>{APPROVE.title}</p>
            <p className={`mt-[6px] flex flex-wrap items-baseline gap-x-[16px] gap-y-[2px] ${T.meta} md:[@media(max-height:699px)]:mt-[4px]`}>
              <span className="[overflow-wrap:anywhere]">
                {APPROVE.label.before}
                <code className="whitespace-nowrap font-mono text-[14px] text-zinc-300">{APPROVE.label.code}</code>
                {APPROVE.label.after}
              </span>
              <span>{APPROVE.when}</span>
            </p>
            <p className={`mt-[12px] ${T.content} md:[@media(max-height:699px)]:mt-[10px]`}>
              {APPROVE.summary}{' '}
              <button
                type="button"
                aria-expanded={sql}
                aria-controls={sqlId}
                onClick={() => setSql((v) => !v)}
                className={`inline-flex min-h-[24px] items-center rounded-[4px] font-medium text-zinc-300 underline decoration-white/25 underline-offset-[3px] transition-colors duration-150 hover:text-zinc-50 hover:decoration-white/60 ${FOCUS}`}
              >
                {sql ? APPROVE.hideSql : APPROVE.showSql}
              </button>
            </p>
          </div>
        </div>
        {/* What the merge adds, in plain words, until the person asks for the SQL; the two swap in one place, so the card keeps its height. */}
        {!sql && (
          <div className="mt-[16px] md:[@media(max-height:699px)]:mt-[10px]">
            <p className={T.meta}>{APPROVE.addsLead}</p>
            <ul className="mt-[8px] grid grid-cols-[max-content_minmax(0,1fr)] items-center gap-x-[12px] gap-y-[8px] md:[@media(max-height:699px)]:mt-[6px] md:[@media(max-height:699px)]:gap-y-[6px]">
              {APPROVE.adds.map((t) => (
                <li key={t.table} className="col-span-2 grid items-center gap-x-[12px] [grid-template-columns:subgrid]">
                  <span className={`${T.chip} justify-self-start`}>{t.table}</span>
                  <span className={T.content}>{t.fields}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {/* Each statement keeps to one line on a laptop. */}
        <div id={sqlId} hidden={!sql}>
          {sql && (
            <motion.div initial={{ opacity: quiet ? 1 : 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.2, ease: E_OUT }} className="mt-[12px] md:[@media(max-height:699px)]:mt-[10px]">
              <p className={T.meta}>{APPROVE.sqlLead}</p>
              <pre className="mt-[8px] md:[@media(max-height:699px)]:mt-[6px] whitespace-pre-wrap break-words rounded-[7px] border border-white/[0.08] bg-[#08090a] px-[16px] py-[10px] font-mono text-[14px] leading-[22px] text-zinc-300 [overflow-wrap:anywhere] md:[@media(max-height:699px)]:py-[8px]">
                {STATEMENTS.join('\n')}
              </pre>
            </motion.div>
          )}
        </div>

        {/* The decision, at the card's foot: opening the SQL never moves it. */}
        <div className="mt-auto pt-[20px] md:[@media(max-height:699px)]:pt-[12px]">
          <div className="relative flex min-h-[44px] items-center sm:min-h-[40px]">
            <AnimatePresence mode="popLayout" initial={false}>
              {decision === 'waiting' || decision === 'running' ? (
                <motion.div key="ask" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease: E_OUT }} className="flex w-full gap-[8px] sm:w-auto">
                  <button
                    type="button"
                    disabled={decision === 'running'}
                    onClick={() => set('rejected', 'again')}
                    className={`${BTN} ${BUTTON_VARIANTS.secondary}`}
                  >
                    {APPROVE.reject}
                  </button>
                  <button
                    ref={approveRef}
                    type="button"
                    aria-disabled={decision === 'running' || undefined}
                    onClick={approve}
                    className={`${BTN} ${BUTTON_VARIANTS.primary} ${decision === 'running' ? 'pointer-events-none' : ''}`}
                  >
                    {decision === 'running' ? (
                      <>
                        <Spinner className="h-[15px] w-[15px]" />
                        {APPROVE.running}
                      </>
                    ) : (
                      APPROVE.approve
                    )}
                  </button>
                </motion.div>
              ) : decision === 'ran' ? (
                <motion.div
                  key="ran"
                  ref={resultRef}
                  tabIndex={-1}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.2, ease: E_OUT }}
                  className={`flex flex-wrap items-center gap-x-[12px] gap-y-[4px] rounded-[6px] ${FOCUS}`}
                >
                  <ExampleState state="done" word={APPROVE.ran} />
                  <span className={`${T.content} text-zinc-300`}>{APPROVE.ranNote}</span>
                  {/* On the same line where it fits, so the line never moves when it arrives. */}
                  <span className={`ml-[12px] ${T.content} text-zinc-400 max-sm:ml-0 ${fade(shown(AFTER_AT))}`}>{APPROVE.after}</span>
                </motion.div>
              ) : (
                <motion.div key="again" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease: E_OUT }} className="flex flex-wrap items-center gap-x-[14px] gap-y-[10px]">
                  <span className="text-[15px] font-medium leading-[22px] text-zinc-50">{APPROVE.rejected}</span>
                  <button ref={againRef} type="button" onClick={() => set('waiting', 'approve')} className={`${BTN} ${BUTTON_VARIANTS.secondary} !flex-none`}>
                    {APPROVE.tryAgain}
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>

      {/* What approving does: the live backend, then the record. */}
      <div ref={effectRef} className="flex min-w-0 scroll-mb-[88px] scroll-mt-[16px] flex-col border-t border-white/[0.06] lg:border-l lg:border-t-0">
        <section
          aria-label={APPROVE.live}
          className="flex flex-wrap items-baseline justify-between gap-x-[16px] gap-y-[2px] px-[16px] py-[16px] md:px-[24px] md:py-[20px] md:[@media(max-height:699px)]:py-[12px]"
        >
          <p className={T.title}>{APPROVE.live}</p>
          <p className={`${T.focal} tabular-nums`}>
            {/* Swaps, never rolls. */}
            <Swap from={APPROVE.noTables} to={APPROVE.tables} on={shown(LIVE_AT)} className="justify-items-end text-right" />
          </p>
        </section>
        <section
          aria-label={APPROVE.history}
          className="flex-1 border-t border-white/[0.06] px-[16px] pb-[20px] pt-[14px] md:px-[24px] md:[@media(max-height:699px)]:pb-[10px] md:[@media(max-height:699px)]:pt-[10px]"
        >
          <p className={T.meta}>{APPROVE.history}</p>
          {!after ? (
            <p className={`mt-[10px] ${T.content} text-zinc-400`}>{APPROVE.hint}</p>
          ) : (
            <div className="mt-[10px]">
              <ExampleRow
                as="div"
                actor="you"
                title={APPROVE.record}
                meta={<span className="[overflow-wrap:anywhere]">{APPROVE.actor}</span>}
                // ChangeRow's own end: the ✓ and when, at the right.
                state="done"
                stateWord={APPROVE.recordWhen}
                className={`!px-0 !py-0 ${rise(shown(ROW_AT))}`}
              />
              <ol className="mt-[10px] grid gap-[4px] pl-[42px] md:[@media(max-height:699px)]:mt-[8px] md:[@media(max-height:699px)]:gap-[2px]">
                {APPROVE.steps.map((s, i) => (
                  <li key={s} className={`flex items-center gap-[10px] ${T.meta} text-zinc-300 ${fade(shown(STEP_AT[i]), 180)}`}>
                    <StatusGlyph state="done" label="Done" />
                    {s}
                  </li>
                ))}
              </ol>
              <div className={`mt-[12px] pl-[42px] md:[@media(max-height:699px)]:mt-[10px] ${fade(shown(UNDO_AT))}`}>
                <p className={`inline-flex items-center gap-[8px] ${T.content}`}>
                  <RotateCcw aria-hidden className="h-[16px] w-[16px] text-zinc-400" strokeWidth={1.75} />
                  {APPROVE.undo}
                </p>
                <p className={`mt-[2px] ${T.meta}`}>{APPROVE.undoLimit}</p>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

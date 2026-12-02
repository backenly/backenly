'use client'

/**
 * Build (round 3, R5): your request, your agent's work in plain words, and the
 * two backends side by side: the preview copy filling up while the live one
 * holds still.
 *
 *   You asked your agent                         │ Preview copy
 *   “Add projects and tasks. A project has a     │ task-tracker   Made just now
 *    name. A task belongs to a project…”         │ [projects] [tasks]
 *   Your agent                 Show tool calls   ├──────────────────────────────
 *   ✓ Made a preview copy of your backend        │ Live backend
 *   ✓ Added the projects table                   │ No tables yet
 *   ✓ Added the tasks table                      │ Gets the tables only when you approve.
 *   ◆ Asked you to make it live                  │
 *
 * The request is on screen from the first frame and never types (round 2
 * D18). The work rows arrive at the agent's own uneven pace, each effect 60 ms
 * after its cause (round3-B §3). "No tables yet" never moves: its stillness is
 * the lesson. The tool names each row was recorded as are behind "Show tool
 * calls"; there are no clock times.
 */

import { useId, useState } from 'react'
import { StatusGlyph } from '@/components/inspector/kit'
import { FOCUS } from '@/components/console/tokens'
import { BRANCH, BUILD, TABLES } from './example'
import { fade, PAD, rise, T } from './Plate'
import { useMarks } from './useMarks'

/** ms after the scene starts: each work row, and its effect 60 ms later. */
const ROW_AT = [320, 780, 1180, 1560] as const
const COPY_AT = 380
const TABLE_AT = [840, 1240] as const
const MARKS = [0, 320, 380, 780, 840, 1180, 1240, 1560] as const

/** Shown for the page's life once asked for, as a person would expect of a "show" toggle. */
let toolsShown = false

export function BuildPlate() {
  const { at } = useMarks(MARKS, { id: 'how:build' })
  const [tools, setTools] = useState(toolsShown)
  const listId = useId()

  return (
    <div className="grid flex-1 lg:grid-cols-[minmax(0,1fr)_400px]">
      {/* The request, then the agent's work. */}
      <div className={`flex min-w-0 flex-col ${PAD}`}>
        <p className={T.meta}>{BUILD.asked}</p>
        <p
          className={`mt-[8px] max-w-[40em] ${T.focal} md:[@media(max-height:699px)]:mt-[6px] md:[@media(max-height:699px)]:line-clamp-2 md:[@media(max-height:699px)]:text-[18px] md:[@media(max-height:699px)]:leading-[26px]`}
          title={BUILD.request}
        >
          {BUILD.request}
        </p>

        <div className="mt-[20px] flex min-h-[28px] items-center justify-between gap-[12px] md:[@media(max-height:699px)]:mt-[10px]">
          <p className={T.meta}>{BUILD.agent}</p>
          <button
            type="button"
            aria-controls={listId}
            onClick={() => {
              toolsShown = !tools
              setTools(!tools)
            }}
            className={`-mr-[10px] inline-flex h-[32px] items-center rounded-[7px] px-[10px] text-[14px] font-medium leading-[20px] text-zinc-300 transition-colors duration-150 hover:bg-white/[0.05] hover:text-zinc-50 md:[@media(max-height:699px)]:h-[28px] [@media(pointer:coarse)]:!h-[44px] ${FOCUS}`}
          >
            {tools ? BUILD.hideTools : BUILD.showTools}
          </button>
        </div>
        <ol id={listId} className="mt-[6px] md:[@media(max-height:699px)]:mt-[4px]">
          {BUILD.work.map((w, i) => {
            const waiting = 'waiting' in w
            return (
              <li
                key={w.words}
                className={`grid grid-cols-[20px_minmax(0,1fr)] items-center gap-x-[12px] border-t border-white/[0.06] py-[10px] sm:grid-cols-[20px_minmax(0,1fr)_auto] md:py-[8px] md:[@media(max-height:699px)]:py-[5px] ${rise(at(ROW_AT[i]))}`}
              >
                <span className="flex justify-center">
                  <StatusGlyph
                    state={waiting ? 'waiting' : 'done'}
                    label={waiting ? 'Waiting on you' : 'Done'}
                    className="[&>svg]:!h-[14px] [&>svg]:!w-[14px]"
                  />
                </span>
                <span className={T.title}>{w.words}</span>
                {tools && (
                  // The tool the row was recorded as: what Overview later shows as the agent's calls.
                  <code className={`col-start-2 ${T.mono} text-zinc-400 sm:col-start-3`}>{w.tool}</code>
                )}
              </li>
            )
          })}
        </ol>
      </div>

      {/* The two backends: the copy the agent works on, and the live one it cannot touch. */}
      <div className="grid min-w-0 divide-y divide-white/[0.06] border-t border-white/[0.06] lg:grid-rows-2 lg:border-l lg:border-t-0">
        <section aria-label={BUILD.preview} className={`flex flex-col gap-[12px] ${PAD}`}>
          <div>
            <p className={T.title}>{BUILD.preview}</p>
            <p className={`mt-[4px] flex flex-wrap items-baseline gap-x-[14px] gap-y-[2px] ${fade(at(COPY_AT))}`}>
              <code className={`${T.mono} text-zinc-200`}>{BRANCH}</code>
              <span className={T.meta}>{BUILD.made}</span>
            </p>
          </div>
          <p className="flex flex-wrap gap-[8px]">
            {TABLES.map((name, i) => (
              <span key={name} className={`${T.chip} ${fade(at(TABLE_AT[i]))}`}>
                {name}
              </span>
            ))}
          </p>
        </section>
        <section aria-label={BUILD.live} className={`flex flex-col ${PAD}`}>
          <p className={T.title}>{BUILD.live}</p>
          {/* Still from the first frame to the last. */}
          <p className={`mt-[4px] ${T.focal} tabular-nums`}>{BUILD.noTables}</p>
          <p className={`mt-[4px] ${T.meta}`}>{BUILD.liveNote}</p>
        </section>
      </div>
    </div>
  )
}

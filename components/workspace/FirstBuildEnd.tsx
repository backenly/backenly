'use client'

/**
 * The first build's end (D13, round3 R9): the person's own first record.
 *
 *   ✓ Your first build                                Connected, built and live.
 *   ────────────────────────────────────────────────────────────────────────────
 *   Your first tables are live.
 *   projects  tasks
 *   ┌ (A) Created projects and tasks                              ✓  just now ┐
 *   │     Adarsh, approving Claude Code's request   Database   #3             │
 *   └──────────────────────────────────────────────────────────────────────────┘
 *   Open in History
 *   Your API is live: its address, and a real request to it (FirstBuildRequest)
 *   (the loop, beside it from 1280px and under it below; then Done)
 *
 * Every value is read: the row is GET /changes?limit=1, as History draws it
 * (its summary, actor and time). The end no longer carries its own ring and
 * "every minute" line: the loop beside it is the real one, and it comes alive
 * here. No confetti, no light: the peak was the person's approval.
 */

import Link from 'next/link'
import type { Ref } from 'react'
import { Skeleton, Tag } from '@/components/inspector/kit'
import { Panel, RowSkeleton } from '@/components/autonomy/rows'
import { ChangeRow } from '@/components/changes/ChangeRow'
import { FOCUS } from '@/components/console/tokens'
import type { ChangeSummary } from '@/lib/changes/history'
import { Arrive } from './FirstBuildRow'
import { FirstBuildRequest } from './FirstBuildRequest'

/** The end's heading: what went live (round3-A §3). */
export function endHeading(tableCount: number): string {
  return tableCount > 0 ? 'Your first tables are live.' : 'Your first change is live.'
}

export function FirstBuildEnd({
  projectId,
  tables,
  change,
  changeRead,
  headingRef,
  reduce,
  known,
}: {
  projectId: string
  /** The tables the merge put on production; empty when it added none. */
  tables: string[]
  change: ChangeSummary | null
  changeRead: boolean
  headingRef?: Ref<HTMLHeadingElement>
  reduce: boolean
  /** Whether the tables are read yet: the heading waits rather than changing its words after. */
  known: boolean
}) {
  const base = `/app/projects/${projectId}`

  return (
    <Arrive reduce={reduce} className="mt-[12px] border-t border-white/[0.06] pt-[20px]">
      <section aria-labelledby="first-build-end">
        <h3 id="first-build-end" ref={headingRef} tabIndex={-1} className="rounded-[4px] text-[16px] font-medium leading-[24px] tracking-[-0.012em] text-white outline-none">
          {!known ? (
            <>
              <Skeleton className="my-[4px] h-[16px] w-[280px] max-w-full" />
              <span className="sr-only">Reading the first change</span>
            </>
          ) : (
            endHeading(tables.length)
          )}
        </h3>
        {tables.length > 0 && (
          <ul aria-label="Tables" className="mt-[8px] flex flex-wrap gap-[6px]">
            {tables.map((t) => (
              <li key={t}>
                <Tag mono className="!text-zinc-200">
                  {t}
                </Tag>
              </li>
            ))}
          </ul>
        )}

        <div className="mt-[12px]">
          {!changeRead ? (
            <Panel>
              <RowSkeleton rows={1} lead="actor" />
            </Panel>
          ) : change ? (
            <Panel>
              <ul>
                <ChangeRow change={change} href={`${base}/changes?change=${encodeURIComponent(change.id)}`} timeMode="ago" />
              </ul>
            </Panel>
          ) : null}
          <p className="mt-[8px] text-[13px] leading-[20px]">
            <Link
              href={`${base}/changes`}
              className={`rounded-[3px] text-zinc-300 underline decoration-white/25 underline-offset-[3px] transition-colors duration-150 hover:text-white hover:decoration-white/60 ${FOCUS}`}
            >
              Open in History
            </Link>
          </p>
        </div>

        {tables.length > 0 && <FirstBuildRequest projectId={projectId} table={tables[0]} />}
      </section>
    </Arrive>
  )
}

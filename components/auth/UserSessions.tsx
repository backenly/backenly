'use client'

/**
 * The devices one end user is signed in on, in the Auth page's user drawer:
 * each live session, with when it started and how, when it was last refreshed,
 * and when it ends. Read-only.
 *
 *   Signed in on
 *   Chrome on macOS
 *   Signed in 2 h ago with a password · Refreshed 5 min ago · No end date
 *
 * It replaced a "Sign-in logs" link to Monitoring filtered by the person's
 * email, which no log line carries, so the link always opened an empty view.
 */

import { useEffect, useState } from 'react'
import { Time } from '@/components/console/Time'
import { FOCUS } from '@/components/console/tokens'
import { Skeleton } from '@/components/inspector/kit'
import { deviceOf, fetchUserSessions, methodWords, type EndUserSession } from './sessions-api'

type Read = { status: 'loading' } | { status: 'error' } | { status: 'ready'; sessions: EndUserSession[] }

export function UserSessions({ projectId, userId }: { projectId: string; userId: string }) {
  const [read, setRead] = useState<Read>({ status: 'loading' })
  const [readFor, setReadFor] = useState(`${userId}|0`)
  const [attempt, setAttempt] = useState(0)
  // Another user, or Try again: start from loading (set while rendering, not in an effect).
  const key = `${userId}|${attempt}`
  if (key !== readFor) {
    setReadFor(key)
    setRead({ status: 'loading' })
  }

  useEffect(() => {
    let cancelled = false
    fetchUserSessions(projectId, userId)
      .then((sessions) => {
        if (!cancelled) setRead({ status: 'ready', sessions })
      })
      .catch(() => {
        if (!cancelled) setRead({ status: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [projectId, userId, attempt])

  return (
    <section aria-label="Sessions">
      <h3 className="mb-[6px] text-[13px] leading-[20px] text-faint">Signed in on</h3>
      {read.status === 'loading' ? (
        <Skeleton className="h-[40px] w-full" />
      ) : read.status === 'error' ? (
        <p className="text-[13px] leading-[20px] text-zinc-400">
          Could not read this user’s sessions.{' '}
          <button
            type="button"
            onClick={() => setAttempt((a) => a + 1)}
            className={`rounded-[4px] font-medium text-zinc-200 underline decoration-white/25 underline-offset-[3px] hover:text-white ${FOCUS}`}
          >
            Try again
          </button>
        </p>
      ) : read.sessions.length === 0 ? (
        <p className="text-[13px] leading-[20px] text-zinc-400">
          No device right now. Each sign-in starts a session, which ends when it is signed out or runs out.
        </p>
      ) : (
        <ul className="divide-y divide-white/[0.06]">
          {read.sessions.map((s) => {
            const how = methodWords(s.method)
            return (
              <li key={s.id} className="py-[8px] first:pt-0 last:pb-0">
                <p className="text-[13px] leading-[20px] text-zinc-200">{deviceOf(s.userAgent)}</p>
                <p className="text-[12.5px] leading-[18px] text-faint">
                  Signed in <Time iso={s.signedInAt} />
                  {how ? ` with ${how}` : ''}
                  {s.refreshedAt && (
                    <>
                      {' · '}
                      <Time iso={s.refreshedAt} prefix="Refreshed" />
                    </>
                  )}
                  {' · '}
                  {s.endsAt ? <Time iso={s.endsAt} mode="date" prefix="Ends" /> : 'No end date'}
                </p>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

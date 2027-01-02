'use client'

/**
 * Says which step of the first run is on screen, when it is finished and how
 * long it took, and when the page is left with it unfinished
 * (lib/product-analytics/events.ts, "Onboarding Step …").
 *
 * The step finishes when `step` moves on to another, or `done` turns true;
 * leaving the page, or the component, before either is the step being left.
 * Like every analytics call, nothing is sent without consent.
 */

import { useEffect, useRef } from 'react'
import { track } from '@/lib/product-analytics/client'
import type { OnboardingStep } from '@/lib/product-analytics/events'

interface Open {
  step: OnboardingStep
  projectId: string | null
  at: number
}

const seconds = (open: Open) => Math.max(0, Math.round((Date.now() - open.at) / 1000))
const about = (open: Open) => ({ step: open.step, ...(open.projectId ? { project_id: open.projectId } : {}) })

/** The last step has nothing after it: being on it is the end, so leaving it is not giving up. */
const LAST: OnboardingStep = 'live'

export function useOnboardingStep(step: OnboardingStep | null, projectId: string | null = null, done = false): void {
  const open = useRef<Open | null>(null)

  useEffect(() => {
    const was = open.current
    if (was && (was.step !== step || done)) {
      open.current = null
      // A step that gives way to nothing was closed, not finished.
      if (step !== null || done) track('Onboarding Step Completed', { ...about(was), seconds: seconds(was) })
      else if (was.step !== LAST) track('Onboarding Step Left', { ...about(was), seconds: seconds(was) })
    }
    if (step && !done && !open.current) {
      open.current = { step, projectId, at: Date.now() }
      track('Onboarding Step Viewed', about(open.current))
    }
  }, [step, projectId, done])

  useEffect(() => {
    const leave = () => {
      const was = open.current
      open.current = null
      if (was && was.step !== LAST) track('Onboarding Step Left', { ...about(was), seconds: seconds(was) })
    }
    // Back from the browser's page cache is the same step again.
    const back = (e: PageTransitionEvent) => {
      if (e.persisted && step && !done && !open.current) open.current = { step, projectId, at: Date.now() }
    }
    window.addEventListener('pagehide', leave)
    window.addEventListener('pageshow', back)
    return () => {
      window.removeEventListener('pagehide', leave)
      window.removeEventListener('pageshow', back)
    }
  }, [step, projectId, done])

  useEffect(
    () => () => {
      const was = open.current
      open.current = null
      if (was && was.step !== LAST) track('Onboarding Step Left', { ...about(was), seconds: seconds(was) })
    },
    [],
  )
}

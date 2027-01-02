'use client'

/**
 * Whether the introduction is open, on which screen, and moving it: the URL's
 * `?intro=` on the organization's Projects page, or the first run (onboarding
 * DECISIONS D1, D16; round 3 R1).
 *
 * Every screen change adds a history entry, so the browser's Back walks the
 * same five screens as the rail's Back. (Round 2 replaced the entry between
 * the beats of one chapter; in round 3 each beat is a screen with its own
 * headline and word in the rail.) The URL is written with the History API,
 * which Next folds into its router (useSearchParams follows it), so a screen
 * changes at once instead of after a round trip to the server. The screen is
 * also held here, so it never waits for the URL to come back; a URL that
 * changes from outside (Back, Forward, a link to `?intro=welcome`) wins.
 *
 * The first run is the existing question (useStartChoice, tour id
 * `start-choice`): asked of an owner or admin of an organization with no
 * projects and room on the plan. It opens on Create, the one screen a new
 * person has to fill in; the four before it are a Back away, and under Help,
 * so nothing stands between signing in and a project. Closing the
 * introduction answers it.
 */

import { useCallback, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { parseIntroStep, type IntroStep } from './steps'

export interface Intro {
  open: boolean
  step: IntroStep
  mode: 'first-run' | 'replay'
  go: (step: IntroStep) => void
  close: () => void
}

function write(step: IntroStep | null, how: 'push' | 'replace') {
  const params = new URLSearchParams(window.location.search)
  if (step) params.set('intro', step)
  else params.delete('intro')
  const query = params.toString()
  const url = `${window.location.pathname}${query ? `?${query}` : ''}`
  if (url === `${window.location.pathname}${window.location.search}`) return
  if (how === 'push') window.history.pushState(null, '', url)
  else window.history.replaceState(null, '', url)
}

export function useIntro({ enabled, firstRun }: { enabled: boolean; firstRun: { ask: boolean; answer: () => void } }): Intro {
  const params = useSearchParams()
  const fromUrl = enabled ? parseIntroStep(params?.get('intro')) : null
  const [step, setStep] = useState<IntroStep | null>(fromUrl)
  // Follow the URL when it changes from outside (set while rendering, React's pattern for derived state).
  const { ask, answer } = firstRun
  const [seen, setSeen] = useState<IntroStep | null>(fromUrl)
  if (fromUrl !== seen) {
    setSeen(fromUrl)
    setStep(fromUrl ?? (ask ? 'create' : null))
  }
  // The first run opens on Create. It is held as a screen of its own, not read off `ask`, so answering
  // by creating the project leaves it up until the page goes to that project.
  const [asked, setAsked] = useState(false)
  if (ask !== asked) {
    setAsked(ask)
    if (ask && step === null) setStep('create')
  }

  const go = useCallback((next: IntroStep) => {
    setStep(next)
    write(next, 'push')
  }, [])

  const close = useCallback(() => {
    if (ask) answer()
    setStep(null)
    write(null, 'replace')
  }, [ask, answer])

  return {
    open: enabled && step !== null,
    step: step ?? 'welcome',
    mode: ask ? 'first-run' : 'replay',
    go,
    close,
  }
}

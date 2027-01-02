'use client'

/**
 * The introduction ("the threshold"): five screens, Welcome → Build → Approve
 * → Check → Create, one idea and one display headline each, on one
 * full-viewport canvas with no sidebar (round 3, DECISIONS-R3 R1-R3, R8;
 * rounds 1-2 D1, D16-D20). It replaced WelcomeDialog.
 *
 *   ┌ ▣ Backenly / Adarsh's Team ──────────────────────────────────────── × ┐ 48px, its own bar
 *   │╭───────────────────────────────────────────────────────────────────╮│
 *   ││ painted light, top 420px, static                                  ││ the console canvas
 *   ││   headline, one sentence, one picture or plate                    ││ scrolls inside
 *   │├───────────────────────────────────────────────────────────────────┤│
 *   ││ Welcome Build Approve Check Create      Back  Skip intro [Continue]││ the rail, 64px
 *   │╰───────────────────────────────────────────────────────────────────╯│
 *   └─────────────────────────────────────────────────────────────────────┘
 *
 * It lives on the organization's Projects page: ProjectsHome opens it for the
 * first run and for `?intro=`, which also names the screen, so Back, Forward,
 * a reload and a shared link all land where they should. This component draws
 * and moves; ProjectsHome owns the URL, the first-run record and creating.
 *
 * The three demos (Build, Approve, Check) are one plate that stays in place
 * while its headline changes (round3-B §2): the plate is "How it works"
 * (./how, its own builder's), the headline and sentence above it are this
 * file's, read from the example's copy (how/example.ts HOW_COPY).
 *
 * Layering: a fixed layer portalled to <body>, above the console's chrome
 * (bar z-30) and just under the cookie card (z-35), which stays answerable on
 * top of it; the layer measures the card and keeps it off the focused control
 * and the primary button (D20). The page behind stops scrolling, Tab cycles
 * through the layer (and the cookie card while it is up), and focus goes to
 * each screen's headline as it arrives and back to where it was when the
 * layer closes. Escape closes only a replay: the first run closes with ×
 * ("Close and go to projects"), which answers it for good.
 *
 * Motion (round3-B §2): the layer fades in 200 / out 180. Welcome, the demo
 * and Create cross over as whole blocks, out 180 and in 320 on E-OUT, 12px
 * (8px on a phone) in the direction of travel, the old one out of the layout
 * at once (`popLayout`). Between Build, Approve and Check only the headline
 * and sentence cross over the same way; the plate frame carries, and its
 * contents crossfade inside it. Reduced motion: 150 ms crossfades. The bar,
 * the light, the canvas and the rail never move.
 */

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import { X } from 'lucide-react'
import { BUTTON_BASE, BUTTON_SIZES, BUTTON_VARIANTS, KitButton, KitButtonLink, Spinner } from '@/components/inspector/kit'
import { FOCUS, R_CONTROL } from '@/components/console/tokens'
import { BrandMark } from '@/components/site/BrandMark'
import { useOnboardingStep } from '@/lib/hooks/useOnboardingStep'
import { useSettledReducedMotion } from '@/lib/hooks/useSettledReducedMotion'
import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import { HOME_REGION, type CloudRegionId } from '@/lib/regions'
import { HowItWorks } from './how/HowItWorks'
import { HOW_COPY } from './how/example'
import { IntroRail } from './IntroRail'
import { ProjectChapter, type ProjectVariant } from './ProjectChapter'
import { ThresholdLight } from './ThresholdLight'
import { WelcomeLetter } from './WelcomeLetter'
import { E_OUT } from './motion'
import { HEADLINE, SENTENCE } from './type'
import { groupOf, INTRO_BEATS, isBeat, stepsFor, type IntroBeat, type IntroStep } from './steps'

export interface IntroProject {
  variant: ProjectVariant
  creating: boolean
  /** Created, and the page is on its way to the project. */
  created: boolean
  error: string | null
  onCreate: (input: { name: string; region: CloudRegionId | null; authorizeFirstBuild: boolean }) => void
  importHref: string | null
  /** At the plan's limit: what the page says, and where upgrading starts. */
  limit: { title: string; sentence: string }
  upgrade: { label: string; href: string }
  /** On Free: how many projects it includes (said with the pause on Create). Null on other plans. */
  freeProjects: number | null
  /** The plan in the page's own words, in place of the line about Free. */
  planNote?: string | null
}

export interface IntroFlowProps {
  open: boolean
  step: IntroStep
  /** The first run closes only with ×, which answers it; a replay also closes on Escape. */
  mode: 'first-run' | 'replay'
  orgName: string | null
  /** No project here yet: the last screen is Create. Otherwise the last Continue is Back to projects (D15). */
  withCreate: boolean
  onStep: (step: IntroStep) => void
  onClose: () => void
  /** The last Continue's words, when there is no Create screen. */
  doneLabel?: string
  project: IntroProject
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** The canvas: the console canvas's own classes (ConsoleChrome), inset from a bar of its own. */
const CANVAS =
  'relative isolate flex min-h-0 flex-1 flex-col overflow-hidden bg-[#0c0d0f] md:mx-[8px] md:mb-[8px] md:rounded-[14px] md:border md:border-white/[0.07] md:shadow-[inset_0_1px_0_rgba(255,255,255,0.035),0_30px_80px_-40px_rgba(0,0,0,0.9)]'

const noSubscribe = () => () => {}

/** True once mounted in a browser: the layer is portalled to <body>, which the server has not got. */
function useInBrowser() {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false
  )
}

function useNarrow() {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window.matchMedia !== 'function') return () => {}
      const q = window.matchMedia('(max-width: 639px)')
      q.addEventListener('change', onChange)
      return () => q.removeEventListener('change', onChange)
    },
    () => typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 639px)').matches,
    () => false
  )
}

/**
 * The cookie card's height while it is up (CookieConsent, fixed at the
 * bottom: full width on a phone, 380px at the bottom left above). Watched, not
 * guessed: it is taller on a phone, and it goes away once answered.
 */
function useCookieCardHeight(): number {
  const [height, setHeight] = useState(0)
  useEffect(() => {
    let card: HTMLElement | null = null
    let sizes: ResizeObserver | null = null
    const attach = () => {
      const next = document.querySelector<HTMLElement>('.cookie-card')
      if (next === card) return
      sizes?.disconnect()
      card = next
      if (!card) {
        setHeight(0)
        return
      }
      const measured = card
      sizes = new ResizeObserver(() => setHeight(measured.isConnected ? measured.offsetHeight : 0))
      sizes.observe(measured)
    }
    attach()
    const arrivals = new MutationObserver(attach)
    arrivals.observe(document.body, { childList: true })
    return () => {
      arrivals.disconnect()
      sizes?.disconnect()
    }
  }, [])
  return height
}

/**
 * Whether the screen's scroller needs a tab stop of its own: it scrolls, and
 * nothing in it can take focus (Check on a phone), so a keyboard could not
 * reach what is below the fold (WCAG 2.1.1). Re-measured as the screen's
 * size or its contents change.
 */
function useScrollerStop(ref: RefObject<HTMLElement | null>): boolean {
  const [stop, setStop] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const check = () => {
      const scrolls = el.scrollHeight > el.clientHeight + 1
      const tabbable = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)).some(
        (n) => n !== el && n.getClientRects().length > 0 && !n.closest('[inert],[aria-hidden="true"]')
      )
      setStop(scrolls && !tabbable)
    }
    check()
    const sizes = new ResizeObserver(check)
    sizes.observe(el)
    if (el.firstElementChild) sizes.observe(el.firstElementChild)
    const changes = new MutationObserver(check)
    changes.observe(el, { childList: true, subtree: true })
    return () => {
      sizes.disconnect()
      changes.disconnect()
    }
  }, [ref])
  return stop
}

export function IntroFlow(props: IntroFlowProps) {
  const inBrowser = useInBrowser()
  if (!inBrowser) return null
  // The layer is mounted only while open, so nothing of it runs on the page otherwise; it still fades out.
  return createPortal(<AnimatePresence>{props.open && <IntroLayer key="intro" {...props} />}</AnimatePresence>, document.body)
}

function IntroLayer({ step, mode, orgName, withCreate, onStep, onClose, doneLabel = 'Back to projects', project }: IntroFlowProps) {
  const reduced = useSettledReducedMotion()
  const narrow = useNarrow()
  const ids = useId()
  const headingId = (s: IntroStep) => `${ids}-${s}`
  const formId = `${ids}-form`

  const steps = stepsFor(withCreate)
  // A screen this person does not have (Create, with a project already) shows the last one they do.
  const current: IntroStep = steps.includes(step) ? step : steps[steps.length - 1]
  const at = steps.indexOf(current)
  const group = groupOf(current)

  // Which way the last move went, for the crossover, and whether the screen on
  // view is still the one the layer opened on (Welcome settles in once).
  const [shown, setShown] = useState<{ step: IntroStep; dir: 1 | -1; moved: boolean }>({ step: current, dir: 1, moved: false })
  if (shown.step !== current) {
    setShown({ step: current, dir: steps.indexOf(current) >= steps.indexOf(shown.step) ? 1 : -1, moved: true })
  }
  const entrance = !shown.moved

  // The first project's name and region outlive Back and Continue.
  const [name, setName] = useState('')
  const [region, setRegion] = useState<CloudRegionId>(HOME_REGION)
  const [firstBuild, setFirstBuild] = useState(false)
  // The form itself, where there is one to fill in: not the screens before it, nor a plan with no room.
  useOnboardingStep(step === 'create' && withCreate && project.variant === 'create' ? 'create' : null, null, project.created)

  const layerRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const scrollerStop = useScrollerStop(bodyRef)
  const cookieHeight = useCookieCardHeight()

  // Read through refs, so the listeners below are bound once per opening.
  const live = useRef({ mode, onClose })
  useEffect(() => {
    live.current = { mode, onClose }
  }, [mode, onClose])

  // While open: the page behind stops scrolling, Tab stays in the layer (and
  // the cookie card), Escape closes a replay; on close, focus goes back.
  useEffect(() => {
    const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const onKey = (e: KeyboardEvent) => {
      const layer = layerRef.current
      if (!layer) return
      if (e.key === 'Escape') {
        if (live.current.mode !== 'replay' || e.defaultPrevented) return
        // Another dialog over this one (the cookie preferences, ⌘K) takes its own Escape.
        const other = Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"], dialog[open]')).some(
          (d) => d !== layer
        )
        if (other) return
        e.preventDefault()
        live.current.onClose()
        return
      }
      if (e.key !== 'Tab') return
      const card = document.querySelector<HTMLElement>('.cookie-card')
      const active = document.activeElement
      const inLayer = !!active && layer.contains(active)
      const inCard = !!active && !!card?.contains(active)
      if (!inLayer && !inCard && active !== document.body && active !== null) return
      const visible = (el: HTMLElement) => el.getClientRects().length > 0 && !el.closest('[inert]')
      const nodes = [
        ...Array.from(layer.querySelectorAll<HTMLElement>(FOCUSABLE)),
        ...(card ? Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE)) : []),
      ].filter(visible)
      if (nodes.length === 0) return
      e.preventDefault()
      const n = nodes.length
      const i = active instanceof HTMLElement ? nodes.indexOf(active) : -1
      let to: number
      if (i !== -1) {
        to = e.shiftKey ? (i - 1 + n) % n : (i + 1) % n
      } else if (active instanceof HTMLElement && inLayer) {
        // On a headline (focused for its arrival): Tab goes on from where it is.
        const after = nodes.findIndex((node) => !!(active.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING))
        to = e.shiftKey ? ((after === -1 ? n : after) - 1 + n) % n : after === -1 ? 0 : after
      } else {
        to = e.shiftKey ? n - 1 : 0
      }
      nodes[to].focus()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = overflow
      // Back where it was, or, when that is gone (⌘K's field), to the page itself rather than nowhere.
      const back = restore?.isConnected && restore !== document.body ? restore : document.getElementById('console-main')
      back?.focus({ preventScroll: true })
    }
  }, [])

  // Each screen arrives at its top with focus on its headline as its enter
  // starts (D1, B §2), so a screen reader hears where it is and Tab starts there.
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
    const id = `${ids}-${current}`
    const frame = requestAnimationFrame(() => document.getElementById(id)?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [current, ids])

  const distance = narrow ? 8 : 12
  const enter = reduced ? { duration: 0.15 } : { duration: 0.32, ease: E_OUT }
  const leave = reduced ? { duration: 0.15 } : { duration: 0.18, ease: E_OUT }
  const cross = {
    enter: (dir: number) => ({ opacity: 0, x: reduced ? 0 : dir * distance }),
    center: { opacity: 1, x: 0, transition: enter },
    exit: (dir: number) => ({ opacity: 0, x: reduced ? 0 : -dir * distance, transition: leave }),
  }

  const last = at === steps.length - 1
  const next = () => (last ? onClose() : onStep(steps[at + 1]))
  const back = at > 0 ? () => onStep(steps[at - 1]) : null
  const skip = current === 'create' ? null : () => (withCreate ? onStep('create') : onClose())

  // Lift the layer's foot over the cookie card on a phone, and give the body
  // room to scroll clear of it above (D20).
  const cookieStyle = {
    '--cookie-lift': cookieHeight ? `${cookieHeight + 12}px` : '0px',
    '--cookie-pad': `${Math.max(0, cookieHeight - 48)}px`,
  } as CSSProperties

  const ghost = 'max-sm:px-[10px]'
  let primary: ReactNode
  if (current !== 'create') {
    primary = (
      <KitButton variant="primary" size="lg" onClick={next}>
        {last && !withCreate ? doneLabel : 'Continue'}
      </KitButton>
    )
  } else if (project.variant === 'create') {
    // This screen's form's submit button, so the screen has one Create project.
    primary = (
      // Not natively disabled while creating, so focus stays on it and returns
      // there with the answer; the form's own guard ignores a second press.
      <button
        type="submit"
        form={formId}
        disabled={!name.trim()}
        aria-disabled={project.creating || undefined}
        aria-busy={project.creating || undefined}
        className={`${BUTTON_BASE} ${BUTTON_SIZES.lg} ${BUTTON_VARIANTS.primary} aria-disabled:cursor-default`}
      >
        {project.creating && <Spinner className="h-[15px] w-[15px]" />}
        {project.creating ? 'Creating…' : 'Create project'}
      </button>
    )
  } else if (project.variant === 'limit') {
    primary = (
      <>
        {/* The bar's × does the same; a phone's rail has no room for three buttons. */}
        <KitButton variant="ghost" size="lg" className={`${ghost} max-sm:hidden`} onClick={onClose}>
          Not now
        </KitButton>
        <KitButtonLink href={project.upgrade.href} variant="primary" size="lg">
          {project.upgrade.label}
        </KitButtonLink>
      </>
    )
  } else {
    primary = (
      <KitButton variant="primary" size="lg" onClick={onClose}>
        Open projects
      </KitButton>
    )
  }

  const beat: IntroBeat = isBeat(current) ? current : 'build'

  return (
    <motion.div
      ref={layerRef}
      role="dialog"
      aria-modal="true"
      aria-label="Introduction"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: { duration: 0.2 } }}
      exit={{ opacity: 0, transition: { duration: 0.18 } }}
      style={cookieStyle}
      className="fixed inset-0 z-[34] flex flex-col bg-[#08090a] text-zinc-100 [color-scheme:dark] max-md:pb-[var(--cookie-lift)]"
    >
      <header className="flex h-[48px] flex-shrink-0 items-center gap-[8px] px-[12px] sm:px-[16px]">
        {/* The marketing header's lockup (SiteShell), scaled to the console's 48px bar. */}
        <span className="flex flex-shrink-0 items-center gap-[7px]">
          <BrandMark size={22} decorative />
          <span className="text-[15px] font-semibold leading-[20px] tracking-[-0.02em] text-white">Backenly</span>
        </span>
        {orgName && (
          <>
            <svg aria-hidden viewBox="0 0 16 16" className="h-4 w-4 flex-shrink-0 text-zinc-700" fill="none">
              <path d="M10.5 2.5 5.5 13.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
            </svg>
            <span className="min-w-0 truncate text-[13px] leading-[20px] text-zinc-300">{orgName}</span>
          </>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close and go to projects"
          title="Close and go to projects"
          className={`ml-auto flex h-[36px] w-[36px] flex-shrink-0 items-center justify-center ${R_CONTROL} text-zinc-400 transition-colors duration-150 hover:bg-white/[0.06] hover:text-zinc-100 ${FOCUS}`}
        >
          <X aria-hidden className="h-[16px] w-[16px]" strokeWidth={1.75} />
        </button>
      </header>

      <div className={CANVAS}>
        <ThresholdLight />
        <div
          ref={bodyRef}
          // A tab stop only when the screen scrolls and has nothing else to focus (see useScrollerStop).
          tabIndex={scrollerStop ? 0 : undefined}
          role={scrollerStop ? 'region' : undefined}
          aria-labelledby={scrollerStop ? `${ids}-${current}` : undefined}
          className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/70 px-[16px] pb-[24px] pt-[20px] [mask-image:linear-gradient(to_bottom,#000_calc(100%-24px),transparent)] md:px-[48px] md:pb-[calc(32px+var(--cookie-pad))] md:pt-[32px] md:[@media(min-height:860px)]:pt-[56px] md:[&_:is(a,button,input)]:scroll-mb-[calc(var(--cookie-pad)+16px)]"
        >
          <div className="relative mx-auto flex min-h-full w-full max-w-[1240px] flex-col">
            <AnimatePresence mode="popLayout" custom={shown.dir} initial={false}>
              <motion.div
                key={group}
                custom={shown.dir}
                variants={cross}
                initial="enter"
                animate="center"
                exit="exit"
                className="flex flex-1 flex-col"
              >
                {group === 'welcome' ? (
                  <WelcomeLetter headingId={headingId('welcome')} entrance={entrance} />
                ) : group === 'demo' ? (
                  <section aria-labelledby={headingId(beat)} className="flex flex-1 flex-col">
                    <DemoHeads beat={beat} headingId={headingId} distance={distance} reduced={reduced} />
                    <div className="mt-[24px] flex min-h-0 flex-1 flex-col [@media(max-height:699px)]:mt-[16px]">
                      <HowItWorks beat={beat} />
                    </div>
                  </section>
                ) : (
                  <ProjectChapter
                    headingId={headingId('create')}
                    formId={formId}
                    variant={project.variant}
                    name={name}
                    onName={setName}
                    region={region}
                    onRegion={setRegion}
                    creating={project.creating}
                    created={project.created}
                    error={project.error}
                    onSubmit={() => {
                      const trimmed = name.trim()
                      if (trimmed && !project.creating)
                        project.onCreate({
                          name: trimmed,
                          region: CLOUD_CONTROL_PLANE ? region : null,
                          authorizeFirstBuild: CLOUD_CONTROL_PLANE && firstBuild,
                        })
                    }}
                    planNote={project.planNote}
                    firstBuild={CLOUD_CONTROL_PLANE ? { allowed: firstBuild, onAllowed: setFirstBuild } : null}
                    importHref={project.importHref}
                    orgName={orgName}
                    limit={project.limit}
                    freeProjects={project.freeProjects}
                  />
                )}
              </motion.div>
            </AnimatePresence>
          </div>
        </div>

        <IntroRail steps={steps} current={current}>
          {back && (
            <KitButton variant="ghost" size="lg" className={ghost} onClick={back}>
              Back
            </KitButton>
          )}
          {skip && !last && (
            <KitButton variant="ghost" size="lg" className={ghost} onClick={skip}>
              Skip intro
            </KitButton>
          )}
          {primary}
        </IntroRail>
      </div>
    </motion.div>
  )
}

/**
 * The demo screens' heads, all three in one grid cell, so the cell is as tall
 * as the tallest and the plate under it never moves when the headline changes
 * (B §2: the plate frame carries). The current one shows; the others wait
 * either side of it, faded, and cross over as a screen would (in 320 / out
 * 180, 12px in the direction of travel). Only the current one is read.
 */
function DemoHeads({
  beat,
  headingId,
  distance,
  reduced,
}: {
  beat: IntroBeat
  headingId: (s: IntroStep) => string
  distance: number
  reduced: boolean
}) {
  const at = INTRO_BEATS.indexOf(beat)
  return (
    <div className="grid [&>*]:[grid-area:1/1]">
      {INTRO_BEATS.map((b, i) => {
        const copy = HOW_COPY[b]
        const on = b === beat
        const side = i < at ? -1 : 1
        return (
          <motion.div
            key={b}
            aria-hidden={on ? undefined : true}
            initial={false}
            animate={on ? { opacity: 1, x: 0 } : { opacity: 0, x: reduced ? 0 : side * distance }}
            transition={on ? (reduced ? { duration: 0.15 } : { duration: 0.32, ease: E_OUT }) : reduced ? { duration: 0.15 } : { duration: 0.18, ease: E_OUT }}
            className={on ? '' : 'pointer-events-none select-none'}
          >
            <h1 id={headingId(b)} tabIndex={-1} className={HEADLINE}>
              {copy.headline}
            </h1>
            <p className={SENTENCE}>{copy.sentence}</p>
          </motion.div>
        )
      })}
    </div>
  )
}

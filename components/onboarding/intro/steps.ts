/**
 * The introduction's screens, as the `?intro=` parameter on the organization's
 * Projects page names them (round 3, DECISIONS-R3 R1): Welcome, Build,
 * Approve, Check, Create. One idea and one headline each. The URL is the
 * state, so a reload, a shared link and the browser's Back and Forward all
 * land on the same screen. `?intro=project`, the round-2 name of Create, still
 * opens Create, so links already sent keep working.
 *
 * Build, Approve and Check are the example's three demos: one plate that stays
 * in place while its headline changes (round3-B §2), so the screens group into
 * Welcome, the demo, and Create for the crossover.
 *
 * People who already have a project get no Create screen: the last Continue
 * takes them back to their projects instead (D15).
 */

export type IntroBeat = 'build' | 'approve' | 'check'
export type IntroStep = 'welcome' | IntroBeat | 'create'
/** What crosses over as one block: the demo's plate carries across its three screens. */
export type IntroGroup = 'welcome' | 'demo' | 'create'

export const INTRO_BEATS: readonly IntroBeat[] = ['build', 'approve', 'check']
const STEPS: readonly IntroStep[] = ['welcome', ...INTRO_BEATS, 'create']

/** The rail's words: one per screen. */
export const STEP_WORDS: Record<IntroStep, string> = {
  welcome: 'Welcome',
  build: 'Build',
  approve: 'Approve',
  check: 'Check',
  create: 'Create',
}

/** Old names that still open a screen. */
const ALIASES: Record<string, IntroStep> = { project: 'create' }

/** The screen a `?intro=` value names, or null for a missing or unknown one. */
export function parseIntroStep(value: string | null | undefined): IntroStep | null {
  if (!value) return null
  if ((STEPS as readonly string[]).includes(value)) return value as IntroStep
  return ALIASES[value] ?? null
}

export function isBeat(step: IntroStep): step is IntroBeat {
  return (INTRO_BEATS as readonly string[]).includes(step)
}

export function groupOf(step: IntroStep): IntroGroup {
  return step === 'welcome' ? 'welcome' : step === 'create' ? 'create' : 'demo'
}

/** The screens this person walks: without Create when they already have a project. */
export function stepsFor(withCreate: boolean): readonly IntroStep[] {
  return withCreate ? STEPS : STEPS.slice(0, -1)
}

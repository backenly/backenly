/**
 * A CHANGE'S TITLE, IN WORDS
 * ==========================
 *
 * A change records what was asked for as its title. One the executor opens is
 * titled in the executor's terms, the action and its target: `DROP_TABLE
 * reviews`, `SET_PERMISSION orders` (lib/ai/minimal-executor.ts,
 * describeActionForLedger). That is the record, and code reads it as written
 * (lib/services/workspace-rls.ts matches `SET_PERMISSION <table>`), so it is
 * not rewritten where it is stored.
 *
 * It is not what a person should read. History showed it under "Asked for":
 * "DROP_TABLE reviews" (production QA, 2026-11-27, report 78). Here it is put
 * in words wherever a title is shown: the History list and details, and the
 * labels that fall back to a title when a change has no summary.
 */

/** Words an action's name spells differently from how a person writes them. */
const WORDS: Record<string, string> = {
  api: 'API',
  ai: 'AI',
  env: 'environment',
  var: 'variable',
  fulltext: 'full-text',
}

/**
 * Whole phrases an action's name keeps from what the product used to call a
 * thing. A function is a function, whoever wrote its code: an agent's own
 * route module deleted with DELETE_AI_FUNCTION read "Delete AI function
 * submit-review" in History while every other page said function (production
 * QA, 2026-11-30).
 */
const PHRASES: Array<[RegExp, string]> = [[/\bAI (functions?)\b/g, '$1']]

/** An executor action and what it names: `DROP_TABLE reviews`, `ENABLE_TEAMS`. */
const EXECUTOR_TITLE = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?:\s+(.+))?$/

/**
 * `DROP_TABLE reviews` → "Drop table reviews". A title already in words (a
 * migration's first statement, "Change sign-in settings") comes back as it is.
 */
export function titleInWords(title: string | null | undefined): string {
  const text = (title ?? '').trim()
  const m = EXECUTOR_TITLE.exec(text)
  if (!m) return text
  const words = PHRASES.reduce(
    (said, [phrase, replacement]) => said.replace(phrase, replacement),
    m[1]
      .toLowerCase()
      .split('_')
      .map((w) => WORDS[w] ?? w)
      .join(' '),
  )
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}${m[2] ? ` ${m[2]}` : ''}`
}

/** What a change is called in a sentence: its summary, or without one its title in words. */
export function changeLabel(change: { summary?: string | null; title?: string | null }): string {
  return change.summary ?? titleInWords(change.title)
}

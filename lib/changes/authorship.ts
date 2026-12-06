/**
 * WHO WROTE A CHANGE SOMEONE ELSE MERGED
 * ======================================
 *
 * A branch merge runs on the authority of the person who merged it, or who
 * approved an agent's request to: the change's actor (actorUserId, with the
 * requesting agent's key in apiKeyId). What it brought was often written by
 * someone else, on the branch: a coding agent's key, on its person's
 * authority. History credited the merge to the person alone (field report P9:
 * a table an agent built over MCP with a teammate's key, "MCP Key", was listed
 * as "Created table item_blackout_dates" by the person who merged it, naming
 * neither the branch nor the key), so a team could not tell who wrote a
 * change from who approved it.
 *
 * A merge's change therefore also records its branch and its authors
 * (backend_changes.authorship, written when the change opens and as immutable
 * as the rest of its attribution), and History says both:
 *
 *   Ada, merging branch owner-availability-blocks, written by MCP Key (Lin's agent)
 *
 * An author is the person on whose authority something was written on the
 * branch and, when an agent wrote it, the agent's key: each distinct pair
 * once, in the order they first wrote there, from the branch's migration log
 * and its staged steps. A migration logged before Backenly recorded keys names
 * only the person, so it is said as that person or an agent of theirs, never
 * as one or the other. A merge recorded before Backenly recorded authors, or
 * one of a branch cut before it logged its changes, names its branch and says
 * who wrote it was not recorded. Names, ids and a key's display prefix only:
 * nothing here quotes the work (lib/changes/residency.ts).
 */

/**
 * How an author wrote on the branch.
 *   agent       with a coding agent's key (apiKeyId), on its person's authority
 *   person      the person themselves, with no key
 *   unrecorded  logged before Backenly recorded keys: the person or an agent of theirs
 */
export type AuthorVia = 'agent' | 'person' | 'unrecorded'

/** One author, as the merge's change records it. */
export interface RecordedAuthor {
  /** The person on whose authority it was written: an agent key's owner, or the person themselves. */
  userId: string
  via: AuthorVia
  /** The agent's key, when `via` is agent. */
  apiKeyId?: string
  /** The key's name when the merge ran, so a key revoked since is still named. */
  keyLabel?: string
  /**
   * The key's display prefix when the merge ran ("mcp_live_1a2b3c4"), as
   * Connect lists the key: what tells two keys of one name apart. None for a
   * connection made from the browser, which has no key to show.
   */
  keyPrefix?: string
}

/** What a merge's change records about where its work came from (backend_changes.authorship). */
export interface MergeAuthorship {
  branch: { id: string; name: string }
  authors: RecordedAuthor[]
  /**
   * Part of what it brought has no record of who wrote it: the merge of a
   * branch cut before Backenly logged what a branch changes
   * (lib/branches/engine.ts, legacyAdditiveMerge).
   */
  unrecorded?: boolean
}

/** One write on a branch: a logged migration or a staged step. */
export interface BranchWrite {
  userId: string
  apiKeyId: string | null
  /** False for a migration logged before Backenly recorded the key it was applied with. */
  keyRecorded: boolean
  at: Date
}

/** Each distinct person and key that wrote on a branch, once, in the order they first wrote there. */
export function authorsOf(writes: BranchWrite[]): RecordedAuthor[] {
  const ordered = writes.map((w, i) => ({ w, i })).sort((a, b) => a.w.at.getTime() - b.w.at.getTime() || a.i - b.i)
  const seen = new Set<string>()
  const out: RecordedAuthor[] = []
  for (const { w } of ordered) {
    const via: AuthorVia = w.apiKeyId ? 'agent' : w.keyRecorded ? 'person' : 'unrecorded'
    const key = `${w.userId}|${via}|${w.apiKeyId ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ userId: w.userId, via, ...(w.apiKeyId ? { apiKeyId: w.apiKeyId } : {}) })
  }
  return out
}

/** A change's stored authorship, or null when it has none or it is not one this module wrote. */
export function readAuthorship(raw: unknown): MergeAuthorship | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as { branch?: unknown; authors?: unknown; unrecorded?: unknown }
  const branch = r.branch as { id?: unknown; name?: unknown } | null | undefined
  if (!branch || typeof branch !== 'object' || typeof branch.name !== 'string' || !branch.name) return null
  const authors: RecordedAuthor[] = []
  for (const a of Array.isArray(r.authors) ? r.authors : []) {
    const x = a as { userId?: unknown; via?: unknown; apiKeyId?: unknown; keyLabel?: unknown; keyPrefix?: unknown } | null
    if (!x || typeof x.userId !== 'string') continue
    if (x.via !== 'agent' && x.via !== 'person' && x.via !== 'unrecorded') continue
    authors.push({
      userId: x.userId,
      via: x.via,
      ...(typeof x.apiKeyId === 'string' && x.apiKeyId ? { apiKeyId: x.apiKeyId } : {}),
      ...(typeof x.keyLabel === 'string' && x.keyLabel ? { keyLabel: x.keyLabel } : {}),
      ...(typeof x.keyPrefix === 'string' && x.keyPrefix ? { keyPrefix: x.keyPrefix } : {}),
    })
  }
  return {
    branch: { id: typeof branch.id === 'string' ? branch.id : '', name: branch.name },
    authors,
    ...(r.unrecorded === true ? { unrecorded: true } : {}),
  }
}

/**
 * The branch a merge's change names in its title, `Merge branch "<name>" (…)`
 * (lib/branches/engine.ts replayMerge): how a merge recorded before Backenly
 * recorded authors is still credited with its branch. Null for any other
 * title, so nothing is read into a change that does not say it was a merge.
 */
export function branchFromMergeTitle(title: string | null | undefined): string | null {
  const m = /^Merge branch "([^"]+)" \(/.exec(title ?? '')
  return m ? m[1] : null
}

/**
 * A key's display prefix, as Connect lists it ("mcp_live_1a2b3c4"), or null for
 * a connection made from the browser: every connection's row carries the same
 * placeholder there, and it has no key to show (app/api/projects/[id]/mcp/keys).
 * Connect shows the prefix to anyone who may read the project's history.
 */
export function displayPrefix(k: { keyPrefix: string | null; keyType: string | null }): string | null {
  return k.keyPrefix && k.keyType !== 'mcp_oauth' ? k.keyPrefix : null
}

/** An author with what History knows of them now. */
export interface AuthorToName {
  via: AuthorVia
  /** Who it was written on the authority of, as History names a person. */
  person: string
  /** The agent's key: its label now, or the one recorded when the merge ran; null when neither is known. */
  key: string | null
  keyRevoked: boolean
  apiKeyId: string | null
  /** The key's display prefix, now or as recorded; null for a connection made from the browser. */
  keyPrefix: string | null
}

/**
 * What tells an agent's key apart from another of its person's with the same
 * name (two unnamed keys are both "MCP Key", and every connection a client
 * makes from the browser takes the client's name): the key's display prefix,
 * as Connect lists it, or, for a connection, which has no key to show, the
 * start of its id. Both are on the History record already and never a secret.
 */
function keyTell(a: AuthorToName): string {
  return a.keyPrefix ? `${a.keyPrefix}…` : `id ${(a.apiKeyId ?? '').slice(0, 8)}`
}

/**
 * Each author as History names them, in order. `person` is who it was written
 * on the authority of; `key` the agent's key by its label, now or when the
 * merge ran; `keyRevoked` when that key is gone.
 *
 *   MCP Key (Lin's agent)
 *   MCP Key (Lin's agent, key since revoked)
 *   an agent of Lin's (key since revoked)        the key went before the merge named it
 *   Lin                                          the person, with no key
 *   Lin or an agent of Lin's (not recorded which)
 *
 * Two of one person's keys with the same name would read as one author twice,
 * so each of them also says which it is:
 *
 *   MCP Key (Lin's agent, mcp_live_1a2b3c4…) and MCP Key (Lin's agent, mcp_live_9f8e7d6…)
 */
export function authorLabels(authors: AuthorToName[]): string[] {
  const plain = authors.map((a) => authorLabel(a))
  const seen = new Map<string, number>()
  for (const label of plain) seen.set(label, (seen.get(label) ?? 0) + 1)
  return authors.map((a, i) => (a.via === 'agent' && a.apiKeyId && (seen.get(plain[i]) ?? 0) > 1 ? authorLabel(a, keyTell(a)) : plain[i]))
}

function authorLabel(a: AuthorToName, tell?: string): string {
  const whose = `${a.person}'s`
  if (a.via === 'person') return a.person
  if (a.via === 'unrecorded') return `${a.person} or an agent of ${whose} (not recorded which)`
  const which = tell ? `, ${tell}` : ''
  if (!a.key) return `an agent of ${whose} (key since revoked${which})`
  return `${a.key} (${whose} agent${which}${a.keyRevoked ? ', key since revoked' : ''})`
}

/** "A", "A and B", "A, B and C". */
function listed(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/**
 * Who merged a branch and who wrote it, in one line, after the change's actor
 * as History already names it (`lead`), so the rest of the history reads as
 * it did:
 *
 *   Ada, merging branch owner-availability-blocks, written by MCP Key (Lin's agent)
 *   Ada, approving Claude Code's request to merge branch add-coupons, written by MCP Key (Lin's agent)
 *   Ada, merging branch old-work; who wrote it was not recorded
 *
 * `requested` when the actor is a person approving an agent's request. No
 * authors: who wrote it was not recorded, which is said, never guessed.
 */
export function mergeCredit(input: { lead: string; requested: boolean; branch: string; authors: string[] }): string {
  const merging = input.requested
    ? `${input.lead} to merge branch ${input.branch}`
    : `${input.lead}, merging branch ${input.branch}`
  if (input.authors.length === 0) return `${merging}; who wrote it was not recorded`
  return `${merging}, written by ${listed(input.authors)}`
}

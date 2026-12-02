/**
 * Who a branch merge credits, apart from who merged it (lib/changes/authorship.ts,
 * field report P9).
 *
 * A merge's change records the branch and each person and agent's key that
 * wrote on it, once, in the order they first wrote there; History names each
 * plainly and says who merged it first. What is not known is said as not
 * known: a migration logged before keys were recorded names its person only,
 * and a key revoked before anyone recorded its name is a revoked key, never a
 * guess. Pure functions: nothing here touches a database.
 */

import { authorLabel, authorsOf, mergeCredit, readAuthorship, type BranchWrite } from '@/lib/changes/authorship'

const at = (s: number) => new Date(Date.UTC(2026, 11, 2, 10, 0, s))

describe('the authors of what a branch brings', () => {
  it('are each person and key once, in the order they first wrote on the branch', () => {
    const writes: BranchWrite[] = [
      { userId: 'lin', apiKeyId: 'claude', keyRecorded: true, at: at(30) },
      { userId: 'lin', apiKeyId: 'mcp', keyRecorded: true, at: at(10) },
      { userId: 'lin', apiKeyId: 'mcp', keyRecorded: true, at: at(20) },
      { userId: 'ada', apiKeyId: null, keyRecorded: true, at: at(40) },
      { userId: 'ada', apiKeyId: null, keyRecorded: true, at: at(50) },
    ]
    expect(authorsOf(writes)).toEqual([
      { userId: 'lin', via: 'agent', apiKeyId: 'mcp' },
      { userId: 'lin', via: 'agent', apiKeyId: 'claude' },
      { userId: 'ada', via: 'person' },
    ])
  })

  it('tell a person with no key from a row that never recorded one, and keep both', () => {
    expect(authorsOf([
      { userId: 'lin', apiKeyId: null, keyRecorded: false, at: at(1) },
      { userId: 'lin', apiKeyId: null, keyRecorded: true, at: at(2) },
      { userId: 'lin', apiKeyId: null, keyRecorded: false, at: at(3) },
    ])).toEqual([
      { userId: 'lin', via: 'unrecorded' },
      { userId: 'lin', via: 'person' },
    ])
  })

  it('keep the order they were given in when two wrote at the same moment', () => {
    expect(authorsOf([
      { userId: 'lin', apiKeyId: 'mcp', keyRecorded: true, at: at(5) },
      { userId: 'lin', apiKeyId: 'claude', keyRecorded: true, at: at(5) },
    ]).map((a) => a.apiKeyId)).toEqual(['mcp', 'claude'])
  })

  it('are none for a branch nobody wrote on', () => {
    expect(authorsOf([])).toEqual([])
  })
})

describe('a stored authorship, read back', () => {
  it('keeps what it recorded, and drops entries it cannot read rather than guessing at them', () => {
    expect(readAuthorship({
      branch: { id: 'b1', name: 'owner-availability-blocks' },
      authors: [
        { userId: 'lin', via: 'agent', apiKeyId: 'mcp', keyLabel: 'MCP Key' },
        { userId: 'lin', via: 'person' },
        { userId: 'lin', via: 'someone' },
        { via: 'person' },
        null,
      ],
    })).toEqual({
      branch: { id: 'b1', name: 'owner-availability-blocks' },
      authors: [
        { userId: 'lin', via: 'agent', apiKeyId: 'mcp', keyLabel: 'MCP Key' },
        { userId: 'lin', via: 'person' },
      ],
    })
  })

  it('says when part of a merge was never recorded', () => {
    expect(readAuthorship({ branch: { id: 'b2', name: 'old-work' }, authors: [], unrecorded: true }))
      .toEqual({ branch: { id: 'b2', name: 'old-work' }, authors: [], unrecorded: true })
  })

  it('is nothing for a change that is not a merge', () => {
    for (const raw of [null, undefined, [], 'merge', {}, { branch: {} }, { branch: { name: '' } }, { authors: [] }]) {
      expect(readAuthorship(raw)).toBeNull()
    }
  })
})

describe('an author, as History names them', () => {
  it('names an agent by its key and whose agent it is', () => {
    expect(authorLabel({ via: 'agent', person: 'Lin', key: 'MCP Key', keyRevoked: false })).toBe("MCP Key (Lin's agent)")
  })

  it('still names a key revoked since, and says so', () => {
    expect(authorLabel({ via: 'agent', person: 'Lin', key: 'MCP Key', keyRevoked: true })).toBe("MCP Key (Lin's agent, key since revoked)")
  })

  it('does not invent a name for a key revoked before its name was recorded', () => {
    expect(authorLabel({ via: 'agent', person: 'Lin', key: null, keyRevoked: true })).toBe("an agent of Lin's (key since revoked)")
  })

  it('names a person who wrote it themselves by name alone', () => {
    expect(authorLabel({ via: 'person', person: 'Ada', key: null, keyRevoked: false })).toBe('Ada')
  })

  it('says a row from before keys were recorded is the person or an agent of theirs, not which', () => {
    expect(authorLabel({ via: 'unrecorded', person: 'Lin', key: null, keyRevoked: false })).toBe("Lin or an agent of Lin's (not recorded which)")
  })
})

describe('a merge\'s credit', () => {
  it('leads with the person who merged it, then the branch and who wrote it', () => {
    expect(mergeCredit({ lead: 'Ada', requested: false, branch: 'owner-availability-blocks', authors: ["MCP Key (Lin's agent)"], unrecorded: false }))
      .toBe("Ada, merging branch owner-availability-blocks, written by MCP Key (Lin's agent)")
  })

  it('keeps an approval\'s words, and says it was a request to merge', () => {
    expect(mergeCredit({ lead: "Ada, approving Claude Code's request", requested: true, branch: 'booking-holds', authors: ["MCP Key (Lin's agent)"], unrecorded: false }))
      .toBe("Ada, approving Claude Code's request to merge branch booking-holds, written by MCP Key (Lin's agent)")
  })

  it('lists several authors the way a sentence does', () => {
    expect(mergeCredit({ lead: 'Ada', requested: false, branch: 'b', authors: ['A', 'B'], unrecorded: false })).toBe('Ada, merging branch b, written by A and B')
    expect(mergeCredit({ lead: 'Ada', requested: false, branch: 'b', authors: ['A', 'B', 'C'], unrecorded: false })).toBe('Ada, merging branch b, written by A, B and C')
  })

  it('says when who wrote it, or some of it, was not recorded', () => {
    expect(mergeCredit({ lead: 'Ada', requested: false, branch: 'old-work', authors: [], unrecorded: true })).toBe('Ada, merging branch old-work, whose authors were not recorded')
    expect(mergeCredit({ lead: 'Ada', requested: false, branch: 'old-work', authors: ['Lin'], unrecorded: true })).toBe('Ada, merging branch old-work, written by Lin and others not recorded')
  })
})

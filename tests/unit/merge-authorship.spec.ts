/**
 * Who a branch merge credits, apart from who merged it (lib/changes/authorship.ts,
 * field report P9).
 *
 * A merge's change records the branch and each person and agent's key that
 * wrote on it, once, in the order they first wrote there; History names each
 * plainly and says who merged it first. What is not known is said as not
 * known: a migration logged before keys were recorded names its person only, a
 * key revoked before anyone recorded its name is a revoked key, never a guess,
 * and a merge recorded before authors were is a merge whose authors were not
 * recorded. Two keys of one name are told apart by what Connect lists them by.
 * Pure functions: nothing here touches a database.
 */

import {
  authorLabels,
  authorsOf,
  branchFromMergeTitle,
  displayPrefix,
  mergeCredit,
  readAuthorship,
  type AuthorToName,
  type BranchWrite,
} from '@/lib/changes/authorship'

const at = (s: number) => new Date(Date.UTC(2026, 11, 2, 10, 0, s))

/** An author as History knows them, Lin's agent "MCP Key" unless said otherwise. */
const author = (over: Partial<AuthorToName> = {}): AuthorToName => ({
  via: 'agent', person: 'Lin', key: 'MCP Key', keyRevoked: false, apiKeyId: 'k-1', keyPrefix: 'mcp_live_1a2b3c4', ...over,
})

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
        { userId: 'lin', via: 'agent', apiKeyId: 'mcp', keyLabel: 'MCP Key', keyPrefix: 'mcp_live_1a2b3c4' },
        { userId: 'lin', via: 'person' },
        { userId: 'lin', via: 'someone' },
        { via: 'person' },
        null,
      ],
    })).toEqual({
      branch: { id: 'b1', name: 'owner-availability-blocks' },
      authors: [
        { userId: 'lin', via: 'agent', apiKeyId: 'mcp', keyLabel: 'MCP Key', keyPrefix: 'mcp_live_1a2b3c4' },
        { userId: 'lin', via: 'person' },
      ],
    })
  })

  it('says when a merge was of a branch whose changes were never logged', () => {
    expect(readAuthorship({ branch: { id: 'b2', name: 'old-work' }, authors: [], unrecorded: true }))
      .toEqual({ branch: { id: 'b2', name: 'old-work' }, authors: [], unrecorded: true })
  })

  it('is nothing for a change that recorded none', () => {
    for (const raw of [null, undefined, [], 'merge', {}, { branch: {} }, { branch: { name: '' } }, { authors: [] }]) {
      expect(readAuthorship(raw)).toBeNull()
    }
  })
})

describe('the branch a merge recorded before authors were names in its title', () => {
  it('is read from the title a merge gives its change', () => {
    expect(branchFromMergeTitle('Merge branch "owner-availability-blocks" (1 statement, 1 row-security step)')).toBe('owner-availability-blocks')
    expect(branchFromMergeTitle('Merge branch "add_refunds2" (2 statements)')).toBe('add_refunds2')
  })

  it('is nothing for a title that does not say it was a merge', () => {
    for (const title of ['CREATE_TABLE refunds', 'Create table refunds', 'Merge branch refunds', 'Restore the state before #12', '', null, undefined]) {
      expect(branchFromMergeTitle(title)).toBeNull()
    }
  })
})

describe('a key\'s display prefix', () => {
  it('is what Connect lists a key by', () => {
    expect(displayPrefix({ keyPrefix: 'mcp_live_1a2b3c4', keyType: 'mcp' })).toBe('mcp_live_1a2b3c4')
  })

  it('is none for a connection made from the browser, whose row holds the same placeholder for every connection', () => {
    expect(displayPrefix({ keyPrefix: 'mcp_oauth_', keyType: 'mcp_oauth' })).toBeNull()
    expect(displayPrefix({ keyPrefix: null, keyType: 'mcp' })).toBeNull()
  })
})

describe('an author, as History names them', () => {
  it('names an agent by its key and whose agent it is', () => {
    expect(authorLabels([author()])).toEqual(["MCP Key (Lin's agent)"])
  })

  it('still names a key revoked since, and says so', () => {
    expect(authorLabels([author({ keyRevoked: true })])).toEqual(["MCP Key (Lin's agent, key since revoked)"])
  })

  it('does not invent a name for a key revoked before its name was recorded', () => {
    expect(authorLabels([author({ key: null, keyRevoked: true, keyPrefix: null })])).toEqual(["an agent of Lin's (key since revoked)"])
  })

  it('names a person who wrote it themselves by name alone', () => {
    expect(authorLabels([author({ via: 'person', person: 'Ada', key: null, apiKeyId: null, keyPrefix: null })])).toEqual(['Ada'])
  })

  it('says a row from before keys were recorded is the person or an agent of theirs, not which', () => {
    expect(authorLabels([author({ via: 'unrecorded', key: null, apiKeyId: null, keyPrefix: null })])).toEqual(["Lin or an agent of Lin's (not recorded which)"])
  })

  it('does not tell apart two people\'s keys of the same name: whose they are already does', () => {
    expect(authorLabels([author(), author({ person: 'Ada', apiKeyId: 'k-2', keyPrefix: 'mcp_live_9f8e7d6' })]))
      .toEqual(["MCP Key (Lin's agent)", "MCP Key (Ada's agent)"])
  })
})

describe('two of one person\'s keys with the same name', () => {
  it('are told apart by the prefix Connect lists each key by', () => {
    expect(authorLabels([author(), author({ apiKeyId: 'k-2', keyPrefix: 'mcp_live_9f8e7d6' })]))
      .toEqual(["MCP Key (Lin's agent, mcp_live_1a2b3c4…)", "MCP Key (Lin's agent, mcp_live_9f8e7d6…)"])
  })

  it('are told apart by the start of their id when they are connections made from the browser, which have no key to show', () => {
    const connection = (apiKeyId: string) => author({ key: 'Claude Code', apiKeyId, keyPrefix: null })
    expect(authorLabels([connection('3f2a91c0-aaaa'), connection('77b0c2d4-bbbb')]))
      .toEqual(["Claude Code (Lin's agent, id 3f2a91c0)", "Claude Code (Lin's agent, id 77b0c2d4)"])
  })

  it('are told apart, revoked or not, and an author named once is left as it is', () => {
    expect(authorLabels([
      author({ keyRevoked: true }),
      author({ apiKeyId: 'k-2', keyPrefix: 'mcp_live_9f8e7d6', keyRevoked: true }),
      author({ key: 'Cursor', apiKeyId: 'k-3', keyPrefix: 'mcp_live_0c0c0c0' }),
    ])).toEqual([
      "MCP Key (Lin's agent, mcp_live_1a2b3c4…, key since revoked)",
      "MCP Key (Lin's agent, mcp_live_9f8e7d6…, key since revoked)",
      "Cursor (Lin's agent)",
    ])
  })
})

describe('a merge\'s credit', () => {
  it('leads with the person who merged it, then the branch and who wrote it', () => {
    expect(mergeCredit({ lead: 'Ada', requested: false, branch: 'owner-availability-blocks', authors: ["MCP Key (Lin's agent)"] }))
      .toBe("Ada, merging branch owner-availability-blocks, written by MCP Key (Lin's agent)")
  })

  it('keeps an approval\'s words, and says it was a request to merge', () => {
    expect(mergeCredit({ lead: "Ada, approving Claude Code's request", requested: true, branch: 'booking-holds', authors: ["MCP Key (Lin's agent)"] }))
      .toBe("Ada, approving Claude Code's request to merge branch booking-holds, written by MCP Key (Lin's agent)")
  })

  it('lists several authors the way a sentence does', () => {
    expect(mergeCredit({ lead: 'Ada', requested: false, branch: 'b', authors: ['A', 'B'] })).toBe('Ada, merging branch b, written by A and B')
    expect(mergeCredit({ lead: 'Ada', requested: false, branch: 'b', authors: ['A', 'B', 'C'] })).toBe('Ada, merging branch b, written by A, B and C')
  })

  it('says when who wrote it was not recorded, rather than leave it to be read as the person\'s', () => {
    expect(mergeCredit({ lead: 'Ada', requested: false, branch: 'old-work', authors: [] })).toBe('Ada, merging branch old-work; who wrote it was not recorded')
    expect(mergeCredit({ lead: "Ada, approving Claude Code's request", requested: true, branch: 'old-work', authors: [] }))
      .toBe("Ada, approving Claude Code's request to merge branch old-work; who wrote it was not recorded")
  })
})

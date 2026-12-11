/**
 * list() and get() throw for an option they do not read.
 *
 * list() read where, limit, offset, orderBy, order and include and dropped
 * anything else, so `backend.posts.list({ filter: { published: true } })`, the
 * sample client-setup.md and the README showed, returned every row unfiltered
 * in plain JavaScript (production audit 2026-12-05, W3). The server refuses an
 * unknown query field, but the SDK dropped this one before sending. A key whose
 * value is undefined is still accepted: callers spread optional settings.
 */

import '@/tests/helpers/real-web-standard'

import { BackenlyClient, BackenlyError, type TableClient } from '@backenly/sdk'

const PROJECT = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const API = 'https://backenly.test'
const KEY = 'proj_live_options_test_not_a_real_key'

interface Post {
  id: string
  title: string
  published: boolean
}

const ROW: Post = { id: '0b8c4f1e-2d3a-4b5c-9d6e-7f8091a2b3c4', title: 'Hello', published: true }
let sent: unknown[] = []
const realFetch = globalThis.fetch

beforeEach(() => {
  sent = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body)
    return new Response(
      JSON.stringify({ data: { data: [ROW], count: 1 }, meta: { limit: 100, page: 0, total: 1, hasMore: false } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

const posts = () =>
  (new BackenlyClient({ projectId: PROJECT, apiKey: KEY, apiUrl: API }) as BackenlyClient & { posts: TableClient<Post> }).posts

/** What a call threw, so the test can read its code and message. */
async function thrown(call: () => Promise<unknown>): Promise<BackenlyError> {
  try {
    await call()
  } catch (error) {
    return error as BackenlyError
  }
  throw new Error('expected the call to throw')
}

describe('list()', () => {
  it('throws for filter, the option the docs showed, and sends nothing', async () => {
    const error = await thrown(() => posts().list({ filter: { published: true }, search: 'launch' } as any))
    expect(error).toBeInstanceOf(BackenlyError)
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.message).toBe(
      'list() does not take "filter", "search", so nothing was read. ' +
        'It takes where, limit, offset, orderBy, order and include; filter rows with where.',
    )
    expect(sent).toEqual([])
  })

  it('reads where, as before', async () => {
    expect(await posts().list({ where: { published: true }, limit: 20 })).toEqual([ROW])
    expect(sent).toEqual([{ table: 'posts', where: { published: true }, limit: 20 }])
  })

  it('accepts an unknown key whose value is undefined', async () => {
    const settings = { filter: undefined }
    expect(await posts().list({ where: { published: true }, ...settings } as any)).toEqual([ROW])
    expect(sent).toHaveLength(1)
  })
})

describe('get()', () => {
  it('throws for an option other than include', async () => {
    const error = await thrown(() => posts().get(ROW.id, { where: { published: true } } as any))
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.message).toBe('get() does not take "where", so nothing was read. It takes include.')
    expect(sent).toEqual([])
  })

  it('reads include, as before', async () => {
    expect(await posts().get(ROW.id, { include: 'author' })).toEqual(ROW)
    expect(sent).toEqual([{ table: 'posts', where: { id: ROW.id }, limit: 1, include: { author: true } }])
  })
})

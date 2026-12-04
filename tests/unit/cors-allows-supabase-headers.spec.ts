/**
 * A browser preflight allows the headers supabase-js sends to /api/v2.
 *
 * Production audit 2026-12-05, D12: the preflight did not allow `apikey`, so
 * supabase-js could not call /api/v2 from a browser. supabase-js sets `apikey`
 * and `Authorization` on every request (packages/core/supabase-js/src/lib/fetch.ts)
 * and `X-Client-Info` by default (lib/constants.ts); postgrest-js adds
 * Content-Type, Prefer, Accept-Profile and Content-Profile
 * (packages/core/postgrest-js/src/PostgrestBuilder.ts).
 *
 * The Next middleware answers the preflight in production and is driven here
 * for real. The Express runtime's list is checked in its source, as
 * tests/unit/cors-postgrest-headers.spec.ts does, because Node's fetch does
 * not enforce CORS.
 */

import '@/tests/helpers/real-web-standard'
import { readFileSync } from 'fs'
import { join } from 'path'

jest.mock('jose', () => ({ jwtVerify: jest.fn(async () => ({ payload: {} })) }))

import { NextRequest } from 'next/server'
import { middleware } from '@/middleware'

const SUPABASE_JS_HEADERS = ['apikey', 'authorization', 'x-client-info', 'content-type', 'prefer', 'accept-profile', 'content-profile']

const realFetch = globalThis.fetch
beforeEach(() => {
  // The project's allowed origins: none listed means any origin.
  globalThis.fetch = jest.fn(async () =>
    new Response(JSON.stringify({ origins: [] }), { status: 200, headers: { 'content-type': 'application/json' } }),
  ) as typeof fetch
})
afterAll(() => {
  globalThis.fetch = realFetch
})

let n = 0
async function preflight(path: string) {
  const res = await middleware(
    new NextRequest(`http://localhost:3000${path}`, {
      method: 'OPTIONS',
      headers: {
        host: 'localhost:3000',
        origin: 'https://shop.example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': SUPABASE_JS_HEADERS.join(', '),
      },
    }),
  )
  return res!
}

describe('the preflight for /api/v2 allows what supabase-js sends', () => {
  it.each(SUPABASE_JS_HEADERS)('Next allows %s', async (header) => {
    const res = await preflight(`/api/v2/proj_cors_supabase_${++n}/products`)
    expect(res.status).toBe(204)
    const allowed = (res.headers.get('access-control-allow-headers') ?? '').split(',').map((h) => h.trim().toLowerCase())
    expect(allowed).toContain(header)
  })

  it.each(['apikey', 'X-Client-Info'])('the Express runtime allows %s', (header) => {
    const source = readFileSync(join(process.cwd(), 'server/app.ts'), 'utf8')
    const block = source.slice(source.indexOf('allowedHeaders'), source.indexOf('exposedHeaders'))
    expect(block).toContain(`'${header}'`)
  })
})

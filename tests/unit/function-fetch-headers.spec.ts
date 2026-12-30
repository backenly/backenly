/**
 * HTTP function fetch() response headers parity (#1143):
 *
 * makeFetch() in function-runner.cjs must return a Web Headers instance so
 * res.headers.get('Content-Type') and other mixed-case lookups are
 * case-insensitive even when upstream headers arrive lowercased.
 */

import { runIsolated } from '@/lib/services/ai-functions/isolation/client'

describe('HTTP function sandbox fetch() response headers', () => {
  it('returns a case-insensitive Headers instance on fetch() responses', async () => {
    const compiled = `
      const { NextResponse } = require('next/server');
      exports.GET = async function () {
        const res = await fetch('https://api.example.test/data');
        return NextResponse.json({
          isHeaders: res.headers instanceof Headers,
          pascalContentType: res.headers.get('Content-Type'),
          lowerContentType: res.headers.get('content-type'),
          hasMixedCustom: res.headers.has('X-Custom-Token'),
          mixedCustom: res.headers.get('X-Custom-Token'),
          cookies: typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : null,
        });
      };
    `

    const outcome = await runIsolated(
      {
        kind: 'route',
        hardTimeoutMs: 5000,
        payload: {
          projectId: '33333333-4444-4555-8666-777777777777',
          compiled,
          hint: 'GET',
          data: {},
          headers: {},
          env: {},
          withheldNames: [],
          verifiedTokens: [],
          adminKey: null,
          db: {},
          text: { asServiceNote: '', signRefused: '' },
          ownerTest: { token: '', userId: '' },
          timeoutMs: 3000,
        },
      },
      {
        fetch: async () => ({
          status: 200,
          headers: [
            ['content-type', 'application/json'],
            ['x-custom-token', 'tok_123'],
            ['set-cookie', 'a=1'],
            ['set-cookie', 'b=2'],
          ],
          body: Buffer.from('{"ok":true}'),
        }),
      },
    )

    expect(outcome.result?.ok).toBe(true)
    const rawBody = (outcome.result?.value as any)?.body
    const parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody
    expect(parsed).toEqual({
      isHeaders: true,
      pascalContentType: 'application/json',
      lowerContentType: 'application/json',
      hasMixedCustom: true,
      mixedCustom: 'tok_123',
      cookies: ['a=1', 'b=2'],
    })
  }, 15_000)
})

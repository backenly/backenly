/**
 * @jest-environment jsdom
 */
import { isSafeRedirect } from '@/lib/auth/safe-redirect'

describe('isSafeRedirect', () => {
  it.each(['/app', '/dashboard', '/posts/1?tab=2', '/settings#profile', '/'])(
    'accepts the relative path %s',
    (value) => {
      expect(isSafeRedirect(value)).toBe(true)
    },
  )

  it.each([
    '@attacker.example',
    '.attacker.example',
    'https://attacker.example',
    'http://attacker.example/app',
    '//attacker.example',
    '/\\attacker.example',
    '\\\\attacker.example',
    '/app\\..\\attacker.example',
    'javascript:alert(1)',
    'app',
    '',
  ])('rejects %j', (value) => {
    expect(isSafeRedirect(value)).toBe(false)
  })

  it.each([null, undefined, 42, {}, []])('rejects the non-string %j', (value) => {
    expect(isSafeRedirect(value)).toBe(false)
  })
})

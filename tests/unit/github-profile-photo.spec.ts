/**
 * GitHub OAuth profile photo extraction and existing-user fallback
 * (lib/auth/oauth/github-photo.ts).
 */
import { githubAvatarUrlById, githubProfilePhoto } from '@/lib/auth/oauth/github-photo'

const VALID_AVATAR = 'https://avatars.githubusercontent.com/u/123456?v=4'

describe('githubProfilePhoto', () => {
  it('accepts a valid https GitHub avatar URL', () => {
    expect(githubProfilePhoto({ avatar_url: VALID_AVATAR })).toBe(VALID_AVATAR)
    expect(githubProfilePhoto({ avatar_url: 'https://avatars0.githubusercontent.com/u/1?v=4' })).toBe(
      'https://avatars0.githubusercontent.com/u/1?v=4',
    )
  })

  it('refuses non-https or non-GitHub URLs', () => {
    for (const url of [
      'http://avatars.githubusercontent.com/u/123?v=4',
      'https://example.com/avatar.png',
      'https://avatars.githubusercontent.com.evil.com/u/123',
      'javascript:alert(1)',
      'not-a-url',
      `https://avatars.githubusercontent.com/u/${'1'.repeat(2048)}`,
      42,
      undefined,
    ]) {
      expect(githubProfilePhoto({ avatar_url: url })).toBeNull()
    }
    expect(githubProfilePhoto({})).toBeNull()
    expect(githubProfilePhoto(null)).toBeNull()
  })
})

describe('githubAvatarUrlById', () => {
  it('builds the public GitHub avatar URL for numeric providerIds', () => {
    expect(githubAvatarUrlById('194906078')).toBe('https://avatars.githubusercontent.com/u/194906078')
  })

  it('returns null for missing or non-numeric providerIds', () => {
    expect(githubAvatarUrlById(null)).toBeNull()
    expect(githubAvatarUrlById(undefined)).toBeNull()
    expect(githubAvatarUrlById('')).toBeNull()
    expect(githubAvatarUrlById('abc-123')).toBeNull()
    expect(githubAvatarUrlById('123/../../evil')).toBeNull()
  })
})

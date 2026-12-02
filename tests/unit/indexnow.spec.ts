/**
 * IndexNow (lib/seo/indexnow.ts): the key file search engines check, and the
 * submissions scripts/indexnow-submit.ts sends.
 */

import '@/tests/helpers/real-web-standard'

let cloud = true
jest.mock('@cloud/control-plane', () => ({
  get CLOUD_CONTROL_PLANE() {
    return cloud
  },
}))

import fs from 'fs'
import path from 'path'
import sitemap from '@/app/sitemap'
import { INDEXNOW_KEY, INDEXNOW_KEY_PATH, INDEXNOW_MAX_URLS, indexNowPayload } from '@/lib/seo/indexnow'
import { GET as keyFile } from '@/app/25154528e4fd189688c006519798f91c.txt/route'

beforeEach(() => {
  cloud = true
})

describe('the IndexNow key', () => {
  it('has the form the protocol accepts', () => {
    // 8 to 128 of a-z, A-Z, 0-9 and dashes.
    expect(INDEXNOW_KEY).toMatch(/^[a-zA-Z0-9-]{8,128}$/)
  })

  it('is served at the path named after it, by the route in a folder of that name', () => {
    expect(INDEXNOW_KEY_PATH).toBe(`/${INDEXNOW_KEY}.txt`)
    expect(fs.existsSync(path.join(process.cwd(), 'app', `${INDEXNOW_KEY}.txt`, 'route.ts'))).toBe(true)
  })

  it('answers with the key alone on Backenly Cloud', async () => {
    const res = keyFile()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe(INDEXNOW_KEY)
  })

  it('is not served on a self-hosted install, which is someone else’s host', () => {
    cloud = false
    expect(keyFile().status).toBe(404)
  })
})

describe('a submission', () => {
  it('names the host, the key and where the key is, for every sitemap page', () => {
    const urls = sitemap().map((e) => e.url)
    const payload = indexNowPayload(urls)
    expect(payload).toEqual({
      host: 'backenly.com',
      key: INDEXNOW_KEY,
      keyLocation: `https://backenly.com${INDEXNOW_KEY_PATH}`,
      urlList: urls,
    })
  })

  it('sends only backenly.com pages over https, each once', () => {
    const payload = indexNowPayload([
      'https://backenly.com/pricing',
      'https://backenly.com/pricing',
      'http://backenly.com/docs/database',
      'https://www.backenly.com/mcp',
      'https://example.com/',
      'not a url',
    ])
    expect(payload.urlList).toEqual(['https://backenly.com/pricing'])
  })

  it('refuses an empty or oversized submission rather than sending one that fails whole', () => {
    expect(() => indexNowPayload(['https://example.com/'])).toThrow(/no backenly.com URLs/)
    const many = Array.from({ length: INDEXNOW_MAX_URLS + 1 }, (_, i) => `https://backenly.com/p${i}`)
    expect(() => indexNowPayload(many)).toThrow(/more than one submission takes/)
  })
})

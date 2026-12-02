/**
 * Tell search engines which backenly.com pages to recrawl, through IndexNow
 * (lib/seo/indexnow.ts). Run after a release reaches production:
 *
 *   npx tsx scripts/indexnow-submit.ts            # prints what it would send
 *   npx tsx scripts/indexnow-submit.ts --submit   # sends it
 *   npx tsx scripts/indexnow-submit.ts --submit https://backenly.com/pricing
 *
 * With no URLs it submits every page in the sitemap (app/sitemap.ts). Before
 * sending, it confirms the key file is live on backenly.com: an engine that
 * cannot fetch the key rejects the submission and may distrust the key.
 *
 * Sends only page URLs; the Markdown copies point back to their pages as
 * canonical, so they need no submission of their own.
 */

import sitemap from '../app/sitemap'
import { INDEXNOW_ENDPOINT, INDEXNOW_KEY, indexNowPayload } from '../lib/seo/indexnow'

async function main() {
  const args = process.argv.slice(2)
  const submit = args.includes('--submit')
  const named = args.filter((a) => !a.startsWith('--'))
  const payload = indexNowPayload(named.length > 0 ? named : sitemap().map((e) => e.url))

  console.log(`${payload.urlList.length} URL(s) for ${payload.host}:`)
  for (const u of payload.urlList) console.log(`  ${u}`)

  if (!submit) {
    console.log('\nDry run. Add --submit to send.')
    return
  }

  const key = await fetch(payload.keyLocation, { cache: 'no-store' })
  const served = key.ok ? (await key.text()).trim() : ''
  if (served !== INDEXNOW_KEY) {
    throw new Error(`${payload.keyLocation} answered ${key.status} without the key; deploy the release that serves it first`)
  }

  const res = await fetch(INDEXNOW_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  })
  // 200 accepted, 202 accepted and the key is still being checked. Anything
  // else (400 bad request, 403 key mismatch, 422 foreign URLs, 429 too many)
  // is a failure worth seeing.
  const body = await res.text()
  if (res.status !== 200 && res.status !== 202) {
    throw new Error(`IndexNow answered ${res.status}: ${body.slice(0, 300)}`)
  }
  console.log(`\nIndexNow accepted the submission (${res.status}).`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})

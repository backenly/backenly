/**
 * TURNING AUTONOMY OFF, THROUGH A BROWSER
 * =======================================
 * Off is one of the three modes on the Autonomy page. A team that runs its own
 * migrations picks it so that nothing is added to their schema, indexes
 * included, which Review-only still does. What matters is that a person can
 * pick it, reads what it does, and finds it still picked when they come back.
 */

import { test, expect, type APIRequestContext } from '@playwright/test'
import { readFileSync } from 'fs'
import { resolve } from 'path'

const HANDOFF = resolve(__dirname, '../../../.playwright/selfhost-project.json')
const projectId = () => JSON.parse(readFileSync(HANDOFF, 'utf8')).id

test.setTimeout(120_000)

const levelOf = async (request: APIRequestContext): Promise<string> => {
  const res = await request.get(`/api/projects/${projectId()}/autonomy`)
  expect(res.ok(), `reading the mode failed (${res.status()})`).toBe(true)
  return (await res.json()).level
}

test('Off can be picked, says what it does, and is still picked after a reload', async ({ page, request }) => {
  const before = await levelOf(request)
  const mode = page.getByRole('radiogroup', { name: 'Autonomy mode' })
  const off = mode.getByRole('radio', { name: 'Off', exact: true })
  const meaning = page.getByText('Backenly records what it would fix and repairs nothing, indexes included.', { exact: true })

  try {
    // A phone's width: the three modes and the page under them fit it.
    await page.setViewportSize({ width: 375, height: 800 })
    await page.goto(`/app/projects/${projectId()}/autonomy`)
    await expect(mode.getByRole('radio')).toHaveText(['Off', 'Review-only', 'Autopilot'], { timeout: 60_000 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)

    await page.setViewportSize({ width: 1280, height: 800 })
    await off.click()
    await expect(meaning).toBeVisible()
    await expect(off).toBeChecked()
    expect(await levelOf(request)).toBe('OFF')

    await page.reload()
    await expect(off).toBeChecked({ timeout: 60_000 })
    await expect(meaning).toBeVisible()

    // And back on again, from the same place.
    await mode.getByRole('radio', { name: 'Review-only', exact: true }).click()
    await expect(page.getByText('Every visible fix waits for you. Indexes and API definitions still apply.', { exact: true })).toBeVisible()
    await expect(off).not.toBeChecked()
    expect(await levelOf(request)).toBe('CONSERVATIVE')
  } finally {
    // The other browser suites share this project.
    await request.patch(`/api/projects/${projectId()}/autonomy`, { data: { level: before } })
  }
})

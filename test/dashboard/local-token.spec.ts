import fs from 'node:fs'
import path from 'node:path'
import { test, expect } from '@playwright/test'

// #976: the dashboard asks a browser on this machine for the local token. The
// rest of the suite sends it as a header (playwright.config.ts); this spec
// drops the header and signs in the way a person does, so the page itself
// must trade the token for a session and carry that on its API calls and its
// event streams.
const token = (): string => fs.readFileSync(path.join(process.env.LLM_FW_PLAYWRIGHT_DIR ?? '', 'local-token'), 'utf8').trim()

test.describe('signing in with the local token (#976)', () => {
  test.use({ extraHTTPHeaders: {} })

  test('without the token the page loads and asks for it', async ({ page }) => {
    const res = await page.goto('/')
    expect(res?.status()).toBe(200)
    await expect(page.locator('#sign-in')).toBeVisible()
  })

  test('the ?token= link signs the page in, and leaves the token in neither the address nor a cookie', async ({ page }) => {
    const api: number[] = []
    const streams: string[] = []
    page.on('response', r => { if (new URL(r.url()).pathname.startsWith('/api/')) api.push(r.status()) })
    page.on('request', r => { const u = new URL(r.url()); if (u.pathname === '/events' || u.pathname === '/traffic-events') streams.push(u.search) })
    await page.goto(`/?token=${token()}`)
    expect(page.url()).not.toContain('token=')
    await expect.poll(() => api.filter(s => s === 200).length).toBeGreaterThan(1)
    expect(api.filter(s => s === 401)).toEqual([])
    await expect(page.locator('#sign-in')).toHaveCount(0)
    expect(streams.length).toBeGreaterThan(0)
    expect(streams.every(s => s.includes('token='))).toBe(true)
    expect(await page.context().cookies()).toEqual([])
    // The page keeps a session, never the token that also opens a custody gateway.
    const stored = await page.evaluate(() => JSON.stringify(sessionStorage))
    expect(stored).toContain('llm-fw-session')
    expect(stored).not.toContain(token())
  })

  test('pasting the token into the sign-in bar signs the page in', async ({ page }) => {
    await page.goto('/')
    await page.locator('#sign-in-token').fill(token())
    await Promise.all([page.waitForNavigation(), page.locator('#sign-in button').click()])
    expect(await page.evaluate(async () => (await fetch('/api/events')).status)).toBe(200)
    await expect(page.locator('#sign-in')).toHaveCount(0)
  })
})

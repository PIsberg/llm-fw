import fs from 'node:fs'
import path from 'node:path'
import { test, expect } from '@playwright/test'

// #976: the dashboard asks a browser on this machine for the local token. The
// rest of the suite sends it as a header (playwright.config.ts); this spec
// drops the header and signs in the way a person does, with the ?token= link
// llm-fw start prints, so the session cookie must carry the page's own calls.
test.describe('signing in with the local token (#976)', () => {
  test.use({ extraHTTPHeaders: {} })

  test('the page is refused without the token', async ({ page }) => {
    const res = await page.goto('/')
    expect(res?.status()).toBe(401)
  })

  test('the ?token= link signs the browser in, and the cookie carries the page\'s own API calls', async ({ page }) => {
    const token = fs.readFileSync(path.join(process.env.LLM_FW_PLAYWRIGHT_DIR ?? '', 'local-token'), 'utf8').trim()
    const api: number[] = []
    page.on('response', r => { if (new URL(r.url()).pathname.startsWith('/api/')) api.push(r.status()) })
    const res = await page.goto(`/?token=${token}`)
    expect(res?.status()).toBe(200)
    expect(page.url()).not.toContain('token=')
    expect(await page.evaluate(async () => (await fetch('/api/events')).status)).toBe(200)
    expect(api.length).toBeGreaterThan(0)
    expect(api.filter(s => s === 401)).toEqual([])
    const cookies = await page.context().cookies()
    expect(cookies.some(c => c.value === token)).toBe(false)
    expect(cookies.find(c => c.name.startsWith('llm_fw_session_'))?.httpOnly).toBe(true)
  })
})

import { chromium } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(__dirname, '..', 'docs', 'images', 'ss-05-live-traffic.png')
const DASH = 'http://localhost:7731'
// The running llm-fw's per-user token (#976): opening the page with ?token=
// signs this page in (it keeps the token in sessionStorage).
const LOCAL_TOKEN = fs.readFileSync(path.join(process.env.LLM_FW_DIR || path.join(os.homedir(), '.llm-fw'), 'local-token'), 'utf8').trim()

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage({ viewport: { width: 1400, height: 860 } })

await page.goto(`${DASH}/?token=${LOCAL_TOKEN}`)
await page.waitForLoadState('domcontentloaded')
await page.waitForTimeout(600)

// Click Live Traffic tab
await page.click('button.tab-btn:has-text("Live Traffic")')
await page.waitForTimeout(800) // let chart render

await page.screenshot({ path: OUT, fullPage: false })
console.log('Saved:', OUT)

await browser.close()

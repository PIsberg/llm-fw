import fs from 'node:fs'
import path from 'node:path'

// The dashboard asks this suite for the local token like any caller on this
// machine (#976), and `llm-fw start` writes a new one each time it starts
// (#984), so it is read here, after Playwright has started the web server,
// and handed to the workers, whose config evaluation reads it.
export default async function globalSetup(): Promise<void> {
  const file = path.join(process.env.LLM_FW_PLAYWRIGHT_DIR ?? '', 'local-token')
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise(resolve => setTimeout(resolve, 100))
  process.env.LLM_FW_PLAYWRIGHT_TOKEN = fs.readFileSync(file, 'utf8').trim()
}

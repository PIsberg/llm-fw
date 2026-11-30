import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadConfig } from '../../src/config/config.js'

// #979. In sinkhole mode an elevated start or setup writes one
// "127.0.0.1 <target>" line per target into the machine-wide hosts file, and
// nothing checked that a target was a hostname: an entry holding a newline
// added an arbitrary hosts entry for the whole machine. Config load now
// refuses any targets, extraTargets or proxy.interceptDomains entry that is not
// a hostname (interceptDomains may hold a '*' label, as the built-ins do).
describe('config refuses a target that is not a hostname (#979)', () => {
  let dir: string
  const saved = { ...process.env }

  beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-979-'))
    process.env.LLM_FW_DIR = dir
  })
  afterEach(() => {
    process.env = { ...saved }
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const withFile = (settings: unknown) => fs.writeFileSync(join(dir, 'config.json'), JSON.stringify(settings))

  it('refuses an extraTargets entry that carries a second hosts line, naming the key', async () => {
    withFile({ extraTargets: ['llm.lab.local\n203.0.113.9 login.example.com'] })
    await expect(loadConfig()).rejects.toThrow(/extraTargets/)
  })

  it.each([
    ['a space', 'llm.lab.local 203.0.113.9'],
    ['a port', 'llm.lab.local:8000'],
    ['a tab', 'llm\tlab'],
    ['a comment', 'llm.lab.local#x'],
    ['an empty label', 'llm..local'],
    ['a leading hyphen', '-llm.local'],
    ['a label over 63 characters', 'a'.repeat(64) + '.local'],
    ['a wildcard', '*.lab.local'],
  ])('refuses a target with %s', async (_what, host) => {
    withFile({ targets: ['api.openai.com', host] })
    await expect(loadConfig()).rejects.toThrow(/targets/)
  })

  it('refuses a bad entry from LLM_FW_EXTRA_TARGETS too', async () => {
    process.env.LLM_FW_EXTRA_TARGETS = 'good.local,bad host'
    await expect(loadConfig()).rejects.toThrow(/LLM_FW_EXTRA_TARGETS|extraTargets/)
  })

  it('refuses an interceptDomains entry that is not a domain pattern', async () => {
    withFile({ proxy: { interceptDomains: ['openai.azure.com', 'x.example.com\n127.0.0.1 y'] } })
    await expect(loadConfig()).rejects.toThrow(/interceptDomains/)
  })

  it('keeps ordinary hostnames, IPv4 addresses, and the built-in wildcard patterns', async () => {
    withFile({ extraTargets: ['my-vllm.internal', 'LLM.Lab.Local', '10.0.0.5'], proxy: { interceptDomains: ['openai.azure.com', '*-aiplatform.googleapis.com', 'bedrock-runtime.*.amazonaws.com'] } })
    const config = await loadConfig()
    expect(config.targets).toEqual(expect.arrayContaining(['my-vllm.internal', 'LLM.Lab.Local', '10.0.0.5']))
    expect(config.proxy.interceptDomains).toContain('bedrock-runtime.*.amazonaws.com')
  })

  it('loads the defaults', async () => {
    await expect(loadConfig()).resolves.toBeDefined()
  })
})

import { afterEach, beforeEach, describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../../src/config/config.js'
import { startConfigHotReload, type HotReloadHandle } from '../../src/config/hotReload.js'

// specs/001-provider-usage-cost/contracts/price-entry.md, Refusal: a price the
// module cannot read is refused when the config is, not skipped.
const HOLDS = 'llm-fw: modules.providerCosts.prices holds '
const GOOD = 'anthropic/claude-example input=3 output=15'
const NEGATIVE = 'openai/gpt-example input=-1 output=2'

let dir: string
let handle: HotReloadHandle | undefined
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-provider-prices-'))
  process.env.LLM_FW_DIR = dir
})
afterEach(() => {
  handle?.stop()
  handle = undefined
  delete process.env.LLM_FW_DIR
  fs.rmSync(dir, { recursive: true, force: true })
})

const save = (prices: unknown[], detection = {}): void =>
  fs.writeFileSync(join(dir, 'config.json'), JSON.stringify({ modules: { providerCosts: { prices } }, detection }), 'utf8')
const refusal = (): Promise<string> => loadConfig().then(() => 'not refused', (err: Error) => err.message)

describe('modules.providerCosts.prices in a config file', () => {
  it.each([
    [NEGATIVE, 'input must be a number of 0 or more'],
    ['openai/gpt-example input=cheap output=2', 'input must be a number of 0 or more'],
    ['gpt-example input=1 output=2', 'must start with <provider>/<model>'],
    ['acme/gpt-example input=1 output=2', 'unknown provider acme'],
  ])('001 FR-011 US3-3: %s stops the start and is named', async (entry, what) => {
    save([GOOD, entry])
    const message = await refusal()
    expect(message.startsWith(HOLDS), message).toBe(true)
    expect(message).toContain('"' + entry + '": ' + what)
  })

  it('001 FR-011 US3-3: an entry that is not text stops the start', async () => {
    save([GOOD, 5])
    const message = await refusal()
    expect(message.startsWith(HOLDS), message).toBe(true)
    expect(message).toContain('5')
  })

  it('001 FR-011 US3-1 US3-3: a changed file is not applied while it holds a bad price, and is once it does not', async () => {
    save([GOOD], { heuristicBlockThreshold: 77 })
    const live = await loadConfig()
    expect(live.modules!.providerCosts!.prices).toEqual([GOOD])
    const messages: string[] = []
    handle = startConfigHotReload(live, { debounceMs: 30, log: m => messages.push(m) })

    save([GOOD, NEGATIVE], { heuristicBlockThreshold: 78 })
    await expect.poll(() => messages.join('\n'), { timeout: 5000 }).toContain(HOLDS)
    expect(messages.join('\n')).toContain('"' + NEGATIVE + '": input must be a number of 0 or more')
    expect(live.modules!.providerCosts!.prices).toEqual([GOOD])
    expect(live.detection.heuristicBlockThreshold).toBe(77)

    const better = 'openai/gpt-example input=1 output=2'
    save([GOOD, better], { heuristicBlockThreshold: 78 })
    await expect.poll(() => live.modules!.providerCosts!.prices, { timeout: 5000 }).toEqual([GOOD, better])
    expect(live.detection.heuristicBlockThreshold).toBe(78)
  }, 15_000)
})

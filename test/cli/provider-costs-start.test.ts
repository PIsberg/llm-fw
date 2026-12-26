import { afterEach, beforeEach, describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Lifecycle } from '../../src/cli/lifecycle.js'
import { keepProviderCosts } from '../../src/cli/start.js'
import { DEFAULT_CONFIG } from '../../src/config/config.js'
import type { ProviderCostsModule } from '../../src/modules/builtin/providerCosts.js'
import { ModuleManager } from '../../src/modules/registry.js'
import type { Config } from '../../src/types.js'
import { jsonAnswer } from '../modules/fixtures/providerAnswers.js'

describe('Provider Costs across a restart', () => {
  let dir: string
  beforeEach(() => { dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-provider-costs-')) })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  /** What start does with the modules, and a stop that resolves once llm-fw would exit. */
  const start = () => {
    const modules = new ModuleManager(structuredClone(DEFAULT_CONFIG) as Config)
    let exited!: (code: number) => void
    const exit = new Promise<number>(resolve => { exited = resolve })
    const lifecycle = new Lifecycle({ cleanup: () => {}, exit: exited, log: () => {}, timeoutMs: 5000 })
    keepProviderCosts(modules, dir, lifecycle)
    const stop = (): Promise<number> => {
      lifecycle.stop(0)
      return exit
    }
    return { modules, stop, report: () => (modules.getModule('provider-costs') as ProviderCostsModule).report() }
  }

  it('001 FR-018 SC-007 US4-1: a normal stop loses no figure', async () => {
    const first = start()
    const observe = (target: string, path: string, answer: unknown): void => {
      const { headers, body } = jsonAnswer(answer as Record<string, unknown>)
      first.modules.observeResponse('{}', { target, method: 'POST', path, isLlmRequest: true, parser: null }, { status: 200, headers, body })
    }
    observe('api.anthropic.com', '/v1/messages', { type: 'message', model: 'claude-example', usage: { input_tokens: 1000, output_tokens: 500 } })
    observe('openrouter.ai', '/api/v1/chat/completions', { object: 'chat.completion', model: 'example/model', choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, cost: 0.1234567 } })
    observe('api.openai.com', '/v1/chat/completions', { object: 'chat.completion', model: 'gpt-example', choices: [] })
    const before = first.report()
    expect(before.days.map(d => [d.rows.length, d.unmeasured.length])).toEqual([[2, 1]])

    expect(await first.stop()).toBe(0)
    expect(fs.existsSync(join(dir, 'provider-costs.json'))).toBe(true)
    const second = start()
    expect(second.report()).toEqual(before)
    await second.stop()
  })
})

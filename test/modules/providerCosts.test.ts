import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG } from '../../src/config/config.js'
import { ProviderCostsModule } from '../../src/modules/builtin/providerCosts.js'
import type { CostRow } from '../../src/modules/costLedger.js'
import { pricesRead } from '../../src/modules/priceList.js'
import { providerSlug } from '../../src/modules/prices.js'
import { ModuleManager } from '../../src/modules/registry.js'
import type { CapturedResponse } from '../../src/modules/responseTap.js'
import type { GatewayModuleContext, ModuleTable } from '../../src/modules/types.js'
import type { Config } from '../../src/types.js'
import { LINEAR_TIME_TIMEOUT, underMs } from '../linearTime.js'
import { rowCounts as counts } from './fixtures/clients.js'
import { jsonAnswer, PROVIDER_ANSWERS, sseAnswer, type AnswerBody, type ProviderAnswer } from './fixtures/providerAnswers.js'

const NOTE = 'An estimate at list price, not an invoice. Flat subscriptions are not billed this way.'
const REPORTER = ' Switch on the Stream Usage Reporter to have streams report usage.'

/** Noon, local time, `days` after 2026-12-25. */
const setDay = (days = 0) => vi.setSystemTime(new Date(2026, 11, 25 + days, 12))
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  setDay()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const context = (target: string, path = '/v1/chat/completions', rest: Partial<GatewayModuleContext> = {}): GatewayModuleContext =>
  ({ target, method: 'POST', path, isLlmRequest: true, parser: null, ...rest })
const captured = (answer: AnswerBody, status = 200): CapturedResponse => ({ status, headers: answer.headers, body: answer.body })
const make = (...prices: string[]) => new ProviderCostsModule({ enabled: true, prices })

const chat = (model: string, usage?: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
  jsonAnswer({ object: 'chat.completion', model, choices: [], ...(usage ? { usage } : {}), ...rest })
/** An answer of OpenAI's from a model no price list holds. */
const openai = (mod: ProviderCostsModule, prompt: number, completion = 0, model = 'gpt-example') =>
  mod.observeResponse('{}', context('api.openai.com'), captured(chat(model, { prompt_tokens: prompt, completion_tokens: completion })))
/** An answer of OpenRouter's, which states its cost; without one it has no price. */
const openrouter = (mod: ProviderCostsModule, cost: number | undefined, prompt = 1, model = 'example/model') =>
  mod.observeResponse('{}', context('openrouter.ai'), captured(chat(model, { prompt_tokens: prompt, completion_tokens: 0, ...(cost === undefined ? {} : { cost }) })))
const NO_USAGE = sseAnswer([[null, { object: 'chat.completion.chunk', model: 'gpt-example', choices: [] }]], true)

const send = (mod: ProviderCostsModule, entry: ProviderAnswer, form: 'whole' | 'streamed' = 'whole') =>
  mod.observeResponse(JSON.stringify(entry.request), context(entry.host, entry.path), captured(entry[form]))
const today = (mod: ProviderCostsModule) => mod.report().days.at(-1) ?? { rows: [], unmeasured: [] }
const FORMS = ['whole', 'streamed'] as const
const SAMPLES = PROVIDER_ANSWERS.flatMap(entry => FORMS.map(form => [entry.provider, form, entry] as const))

describe('ProviderCostsModule: what an answer adds', () => {
  it('001 US1-1 FR-007: 1,000 input and 500 output tokens at $3 and $15 per million cost $0.0105', () => {
    const mod = make('openai/gpt-example input=3 output=15')
    openai(mod, 1000, 500)
    const [row] = today(mod).rows
    expect(row).toMatchObject({ provider: 'OpenAI', model: 'gpt-example', answers: 1, input: 1000, cacheRead: 0, output: 500, unpricedTokens: 0, userPrice: true })
    expect(row!.cost).toBeCloseTo(0.0105, 7)
  })

  it('001 US1-2 FR-007: 10,000 cache reads at $0.30 per million add $0.003', () => {
    const mod = make('anthropic/claude-example input=3 cacheRead=0.3 output=15')
    mod.observeResponse('{}', context('api.anthropic.com', '/v1/messages'), captured(jsonAnswer({
      type: 'message', model: 'claude-example', usage: { input_tokens: 1000, cache_read_input_tokens: 10_000, output_tokens: 500 },
    })))
    const [row] = today(mod).rows
    expect(row).toMatchObject({ provider: 'Anthropic', input: 1000, cacheRead: 10_000, output: 500 })
    expect(row!.cost).toBeCloseTo(0.0135, 7)
  })

  it.each(SAMPLES)('001 FR-006 US1-5: %s, %s: its provider, model and counts', (provider, form, entry) => {
    const mod = make()
    send(mod, entry, form)
    expect(today(mod).unmeasured).toEqual([])
    expect(today(mod).rows).toHaveLength(1)
    expect(today(mod).rows[0]).toMatchObject({ provider, model: entry.model, answers: 1, ...counts(entry.usage) })
  })

  // Worked out by hand at $2 input, $0.20 cache read, $2.50 and $4 cache write, $10 output.
  it.each([
    ['OpenAI', 0.00476], ['Anthropic', 0.002274], ['Google', 0.00574], ['Mistral', 0.0016896], ['DeepSeek', 0.00207],
    ['xAI', 0.00402], ['Cohere', 0.000681], ['AWS Bedrock', 0.00899],
  ] as const)('001 SC-002 US1-5: the %s sample costs $%f, whole and streamed', (provider, cost) => {
    const entry = PROVIDER_ANSWERS.find(a => a.provider === provider)!
    for (const form of FORMS) {
      const mod = make(providerSlug(provider) + '/' + entry.model + ' input=2 cacheRead=0.2 cacheWrite=2.5 cacheWriteLong=4 output=10')
      send(mod, entry, form)
      expect(Math.abs(today(mod).rows[0]!.cost! - cost)).toBeLessThan(0.000001)
    }
  })

  // 001 SC-002: OpenRouter, Perplexity and xAI state what the answer cost.
  it.each([['OpenRouter', 0.00123], ['Perplexity', 0.007842], ['xAI', 0.0037756]] as const)('001 SC-002: %s states a cost of $%f', (provider, cost) => {
    const mod = make()
    send(mod, PROVIDER_ANSWERS.find(a => a.provider === provider)!)
    expect(today(mod).rows[0]).toMatchObject({ userPrice: false, unpricedTokens: 0 })
    expect(Math.abs(today(mod).rows[0]!.cost! - cost)).toBeLessThan(0.000001)
  })

  it('001 FR-019: a Bedrock ARN keeps only the part after its last slash, not the account number', () => {
    const mod = make()
    const bedrock = PROVIDER_ANSWERS.find(a => a.provider === 'AWS Bedrock')!
    const arn = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-example-v1:0'
    mod.observeResponse('{}', context(bedrock.host, '/model/' + encodeURIComponent(arn) + '/converse'), captured(bedrock.whole))
    expect(today(mod).rows.map(r => r.model)).toEqual(['us.anthropic.claude-example-v1:0'])
    expect(JSON.stringify(mod.report())).not.toContain('123456789012')
  })

  it('001 FR-020: the model is the answer\'s before the request\'s, without a leading models/, and other when it is no name', () => {
    const mod = make()
    const usage = { prompt_tokens: 1, completion_tokens: 0 }
    const ctx = context('api.openai.com')
    mod.observeResponse('{"model":"alias"}', ctx, captured(chat('gpt-served', usage)))
    mod.observeResponse('{"model":"asked"}', ctx, captured(jsonAnswer({ usage })))
    mod.observeResponse('{}', ctx, captured(chat('models/gemini-example', usage)))
    mod.observeResponse('{"model":"two words"}', ctx, captured(jsonAnswer({ usage })))
    mod.observeResponse('not json', ctx, captured(jsonAnswer({ usage })))
    const rows = Object.fromEntries(today(mod).rows.map(r => [r.model, r.answers]))
    expect(rows).toEqual({ 'gpt-served': 1, asked: 1, 'gemini-example': 1, other: 2 })
  })

  it.each(['llm.example.com', '127.0.0.1', 'api.github.com', 'localhost'])('001 FR-006: %s is no provider of the list, so its answers show as Custom', host => {
    const mod = make()
    mod.observeResponse('{}', context(host), captured(chat('some-model', { prompt_tokens: 5, completion_tokens: 6 })))
    expect(today(mod).rows).toHaveLength(1)
    expect(today(mod).rows[0]).toMatchObject({ provider: 'Custom', model: 'some-model', input: 5, output: 6 })
  })

  it('001 FR-006: adds the same counts as the Usage Meter for every sample', () => {
    const mgr = new ModuleManager(structuredClone(DEFAULT_CONFIG) as Config)
    const mod = mgr.getModule('provider-costs') as ProviderCostsModule | undefined
    expect(mod, 'Provider Costs is a built-in module').toBeDefined()
    const meter = mgr.getModule('usage-meter')!
    const kpi = (key: string) => meter.getStats().kpis!.find(k => k.key === key)!.value
    for (const [, form, entry] of SAMPLES) {
      mgr.observeResponse(JSON.stringify(entry.request), context(entry.host, entry.path), captured(entry[form]))
      const { rows } = today(mod!)
      const sum = (...fields: Array<'answers' | 'input' | 'cacheRead' | 'cacheWrite' | 'cacheWriteLong' | 'output'>) =>
        rows.reduce((n, row) => n + fields.reduce((m, field) => m + row[field], 0), 0)
      expect([sum('answers'), sum('input'), sum('cacheRead'), sum('cacheWrite', 'cacheWriteLong'), sum('output')])
        .toEqual([kpi('responses'), kpi('input'), kpi('cacheRead'), kpi('cacheWrite'), kpi('output')])
    }
  })

  it('001 US2-1 FR-013: a model in no price list has no price, never 0', () => {
    const mod = make()
    openai(mod, 600, 400)
    expect(today(mod).rows[0]).toMatchObject({ input: 600, output: 400, cost: null, unpricedTokens: 1000 })
  })

  it('001 US2-4 FR-013: a tier without an entry of its own has no price; with one it has that price', () => {
    const answer = captured(chat('gpt-example', { prompt_tokens: 1000, completion_tokens: 0 }, { service_tier: 'flex' }))
    const standard = make('openai/gpt-example input=3 output=15')
    standard.observeResponse('{}', context('api.openai.com'), answer)
    expect(today(standard).rows[0]).toMatchObject({ input: 1000, cost: null, unpricedTokens: 1000 })
    const flex = make('openai/gpt-example input=3 output=15', 'openai/gpt-example tier=flex input=1.5 output=7.5')
    flex.observeResponse('{}', context('api.openai.com'), answer)
    expect(today(flex).rows[0]!.cost).toBeCloseTo(0.0015, 7)
  })

  it('001 US3-4 FR-014: a price change counts from the next answer on and leaves the earlier cost', () => {
    const cfg = { enabled: true, prices: ['openai/gpt-example input=1 output=1'] }
    const mod = new ProviderCostsModule(cfg)
    openai(mod, 1_000_000)
    cfg.prices = ['openai/gpt-example input=10 output=10']
    expect(today(mod).rows[0]!.cost).toBeCloseTo(1, 7)
    openai(mod, 1_000_000)
    expect(today(mod).rows[0]!.cost).toBeCloseTo(11, 7)
  })

  it.each([400, 500])('001 FR-005: status %i adds nothing, usage or not', status => {
    const mod = make()
    mod.observeResponse('{}', context('api.openai.com'), captured(chat('gpt-example', { prompt_tokens: 5, completion_tokens: 5 }), status))
    mod.observeResponse('{}', context('api.openai.com'), captured(jsonAnswer({ error: { message: 'no' } }), status))
    expect(mod.report().days).toEqual([])
  })

  it.each<[string, AnswerBody]>([
    ['no usage reported', NO_USAGE],
    ['cut off', sseAnswer([['message_start', { type: 'message_start', message: { model: 'claude-example', usage: { input_tokens: 5 } } }]])],
    ['not readable', { headers: { 'content-type': 'application/json' }, body: Buffer.from('{"model":') }],
  ])('001 US2-2 FR-004: an answer without usage counts once, as "%s"', (reason, answer) => {
    const mod = make()
    mod.observeResponse('{}', context('api.openai.com'), captured(answer))
    expect(today(mod).rows).toEqual([])
    expect(today(mod).unmeasured).toEqual([{ provider: 'OpenAI', reason, answers: 1 }])
  })

  it.each(['cut off', 'not readable'] as const)('001 FR-004 FR-021: an answer nobody could read counts once under its provider, as "%s"', reason => {
    const mod = make()
    mod.observeUnread(context('api.anthropic.com', '/v1/messages'), reason)
    expect(today(mod).rows).toEqual([])
    expect(today(mod).unmeasured).toEqual([{ provider: 'Anthropic', reason, answers: 1 }])
  })

  it('001 FR-001: counts while it is switched on, and keeps its figures while it is off', () => {
    const mgr = new ModuleManager(undefined, false)
    const cfg = { enabled: true, prices: [] }
    const mod = new ProviderCostsModule(cfg)
    mgr.register(mod)
    const observe = () => mgr.observeResponse('{}', context('api.openai.com'), captured(chat('gpt-example', { prompt_tokens: 1, completion_tokens: 0 })))
    observe()
    expect(today(mod).rows[0]!.answers).toBe(1)
    expect(mgr.setModuleEnabled('provider-costs', false)).toBe(true)
    expect(cfg.enabled).toBe(false)
    observe()
    expect(today(mod).rows[0]!.answers).toBe(1)
    mgr.setModuleEnabled('provider-costs', true)
    observe()
    expect(today(mod).rows[0]!.answers).toBe(2)
  })

  it('001 FR-021: leaves the request as it is', () => {
    expect(make().transformRequest('{"model":"gpt-example"}')).toEqual({ body: '{"model":"gpt-example"}', modified: false })
  })

  it('001 FR-010: prices an answer without a network request', () => {
    const connect = vi.spyOn(net.Socket.prototype, 'connect')
    const fetched = vi.spyOn(globalThis, 'fetch')
    const mod = make()
    send(mod, PROVIDER_ANSWERS.find(a => a.provider === 'Anthropic')!)
    expect(today(mod).rows[0]!.cost).toBeGreaterThan(0)
    mod.getStats()
    expect(connect).not.toHaveBeenCalled()
    expect(fetched).not.toHaveBeenCalled()
  })

  it('001 FR-016: the report says what the figures are and when the prices were read', () => {
    expect(make().report()).toEqual({ note: NOTE, pricesRead: pricesRead(), days: [] })
  })

  it('001 FR-019: neither the saved file, the report nor the log holds anything of a prompt, an answer or a client', () => {
    const MARK = 'zq7planted'
    const logged: unknown[] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(...args) })
    const dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-provider-costs-'))
    try {
      const mod = make()
      mod.persistTo(join(dir, 'provider-costs.json'))
      const ctx = context('api.openai.com', '/v1/chat/completions?key=' + MARK, {
        url: '/openai/v1/chat/completions?key=' + MARK, sessionKey: MARK, tenant: MARK, headers: { authorization: 'Bearer ' + MARK, 'x-client': MARK },
      })
      const request = JSON.stringify({ model: 'gpt-example', user: MARK, messages: [{ role: 'user', content: MARK }] })
      const usage = { prompt_tokens: 5, completion_tokens: 6 }
      const choices = [{ message: { content: MARK } }]
      const headers = { 'content-type': 'application/json', 'x-request-id': MARK }
      const answer = (body: unknown): CapturedResponse => ({ status: 200, headers, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) })
      mod.observeResponse(request, ctx, answer({ id: MARK, model: 'gpt-example', choices, usage }))
      mod.observeResponse(request, ctx, answer({ id: MARK, model: MARK + ' in a name', choices, usage }))
      mod.observeResponse(request, ctx, answer({ id: MARK, model: 'gpt-example', choices }))
      mod.observeResponse(request, ctx, answer('no JSON, ' + MARK))
      mod.observeResponse(request, { ...ctx, target: 'bedrock-runtime.us-east-1.amazonaws.com', path: '/model/nova-example/converse?key=' + MARK }, answer({ usage: { inputTokens: 1, outputTokens: 1 } }))
      mod.observeUnread(ctx, 'cut off')
      mod.flush()
      expect(fs.readdirSync(dir)).toEqual(['provider-costs.json'])
      const saved = fs.readFileSync(join(dir, 'provider-costs.json'), 'utf8')
      expect(saved).toContain('gpt-example')
      expect(saved).toContain('nova-example')
      for (const text of [saved, JSON.stringify(mod.report()), JSON.stringify(mod.getStats()), logged.map(String).join('\n')]) expect(text).not.toContain(MARK)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('001 SC-005: measures a 1 MB stream in under 50 ms', { timeout: LINEAR_TIME_TIMEOUT }, () => {
    const entry = PROVIDER_ANSWERS.find(a => a.provider === 'Anthropic')!
    const [start, ...rest] = entry.streamed.body.toString('utf8').split(/(?<=\n\n)/)
    const delta = 'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Ten words or so of an answer, as a model streams it.' } }) + '\n\n'
    const body = Buffer.from(start! + delta.repeat(Math.ceil(1024 * 1024 / delta.length)) + rest.join(''))
    const answer: CapturedResponse = { status: 200, headers: entry.streamed.headers, body }
    const mod = make()
    const work = () => mod.observeResponse(JSON.stringify(entry.request), context(entry.host, entry.path), answer)
    work()
    expect(today(mod).rows[0]).toMatchObject({ answers: 1, ...counts(entry.usage) })
    expect(underMs(50, work)).toBeLessThan(50)
  })
})

const COLUMNS = ['Provider', 'Model', 'Answers', 'Input', 'Cache read', 'Cache write', 'Cache write (long)', 'Output', 'Cost']

/** The card's tables: today, the last 7 days, the last 30 days. */
function tables(mod: ProviderCostsModule): [ModuleTable, ModuleTable, ModuleTable] {
  const { tables: all } = mod.getStats()
  expect(all?.map(t => t.title)).toEqual(['Today', 'Last 7 days', 'Last 30 days'])
  return all as [ModuleTable, ModuleTable, ModuleTable]
}
const costOf = (mod: ProviderCostsModule) => tables(mod)[0].rows[0]!.at(-1)

describe('ProviderCostsModule: the card', () => {
  it('001 FR-015: has a table for today, 7 and 30 days, each with today in it', () => {
    const mod = make()
    // A power of ten per day, so that a sum names its days.
    for (const [days, tokens] of [[-30, 10_000], [-29, 1000], [-7, 100], [-6, 10], [0, 1]] as const) {
      setDay(days)
      openai(mod, tokens)
    }
    for (const table of tables(mod)) expect(table.columns).toEqual(COLUMNS)
    expect(tables(mod).map(t => t.rows[0])).toEqual([
      ['OpenAI', 'gpt-example', '1', '1', '0', '0', '0', '0', 'no price'],
      ['OpenAI', 'gpt-example', '2', '11', '0', '0', '0', '0', 'no price'],
      ['OpenAI', 'gpt-example', '4', '1,111', '0', '0', '0', '0', 'no price'],
    ])
  })

  it('001 US1-4 FR-015: the most expensive row first, then those without a price by tokens, then the total', () => {
    const mod = make()
    openai(mod, 10, 0, 'gpt-small')
    openrouter(mod, 0.25, 100, 'example/cheap')
    openai(mod, 2000, 0, 'gpt-large')
    openrouter(mod, 2.5, 1000, 'example/dear')
    const { rows } = tables(mod)[0]
    expect(rows.map(r => r.slice(0, 4))).toEqual([
      ['OpenRouter', 'example/dear', '1', '1,000'],
      ['OpenRouter', 'example/cheap', '1', '100'],
      ['OpenAI', 'gpt-large', '1', '2,000'],
      ['OpenAI', 'gpt-small', '1', '10'],
      ['Total', '', '4', '3,110'],
    ])
    expect(rows.at(-1)!.at(-1)).toMatch(/^\$2\.75/)
  })

  it('001 US1-4: the total is the sum of the rows, kind by kind', () => {
    const mod = make()
    for (const provider of ['OpenAI', 'Anthropic', 'AWS Bedrock']) send(mod, PROVIDER_ANSWERS.find(a => a.provider === provider)!)
    const { rows } = tables(mod)[0]
    const sums = [2, 3, 4, 5, 6, 7].map(column => rows.slice(0, -1).reduce((n, row) => n + Number(row[column]!.replace(/,/g, '')), 0))
    expect(rows).toHaveLength(4)
    expect(rows.at(-1)!.slice(2, 8).map(cell => Number(cell.replace(/,/g, '')))).toEqual(sums)
    // By hand: 400 + 12 + 30 input, 300 + 4000 + 1000 read, 400 + 200 + 500 and 100 + 100 + 300 written, 250 + 55 + 628 out.
    expect(sums).toEqual([3, 442, 5300, 1100, 500, 933])
  })

  it.each([
    [0.0105, '$0.0105'], [1.5, '$1.50'], [1.23456, '$1.2346'], [0.012, '$0.012'], [1234.5, '$1,234.50'], [0.0001, '$0.0001'], [0.00004, '<$0.0001'], [0, '$0.00'],
  ])('001 FR-015: a cost of %f shows as %s', (cost, cell) => {
    const mod = make()
    openrouter(mod, cost)
    expect(costOf(mod)).toBe(cell)
    expect(tables(mod)[0].rows.at(-1)!.at(-1)).toBe(cell)
  })

  it('001 US2-1 FR-013: says what has no price, in the row and under the table', () => {
    const mod = make()
    openrouter(mod, undefined, 1000)
    expect(costOf(mod)).toBe('no price')
    openrouter(mod, 1.23)
    expect(costOf(mod)).toBe('$1.23 + 1,000 tokens without a price')
    expect(tables(mod)[0].notes).toEqual(['1,000 tokens have no price and are not in the total'])
  })

  it('001 FR-009 US3-2: prices from the shipped list, and marks a price of the user\'s, which goes before it', () => {
    const shipped = make()
    openai(shipped, 1_000_000, 0, 'gpt-6.2-sol')
    expect(costOf(shipped)).toMatch(/^\$\d+\.\d+$/)
    const mod = make('openai/gpt-6.2-sol input=123 output=456')
    openai(mod, 1_000_000, 0, 'gpt-6.2-sol')
    expect(costOf(mod)).toBe('$123.00 (your price)')
  })

  it('001 US2-2 FR-004: counts the answers that were not measured, per provider and reason', () => {
    const mod = make()
    const none = () => mod.observeResponse('{}', context('api.openai.com'), captured(NO_USAGE))
    none()
    none()
    mod.observeUnread(context('api.anthropic.com', '/v1/messages'), 'cut off')
    expect([...tables(mod)[0].notes].sort()).toEqual(['Anthropic: 1 answer not measured (cut off)', 'OpenAI: 2 answers not measured (no usage reported)'])
  })

  it('001 FR-015: says so when there are no answers', () => {
    const mod = make()
    for (const table of tables(mod)) expect(table).toMatchObject({ rows: [], notes: ['No answers yet'] })
    setDay(-3)
    openai(mod, 1)
    setDay()
    expect(tables(mod).map(t => t.notes.includes('No answers yet'))).toEqual([true, false, false])
  })

  it('001 US2-5 FR-016: says that the cost is an estimate, and when the prices were read', () => {
    const mod = make()
    openai(mod, 1)
    mod.observeUnread(context('api.openai.com'), 'cut off')
    expect(mod.getStats().detail).toBe(NOTE + ' Shipped prices read ' + pricesRead() + '.')
  })

  it('001 US2-2: names the Stream Usage Reporter while an answer of the last 30 days had no usage', () => {
    const mod = make()
    setDay(-29)
    mod.observeResponse('{}', context('api.openai.com'), captured(NO_USAGE))
    setDay()
    expect(mod.getStats().detail).toBe(NOTE + ' Shipped prices read ' + pricesRead() + '.' + REPORTER)
    setDay(1)
    expect(mod.getStats().detail).toBe(NOTE + ' Shipped prices read ' + pricesRead() + '.')
  })

  it('001 FR-001: a card of its own without savings figures', () => {
    const mod = make()
    openai(mod, 1)
    expect(mod.getStats()).toMatchObject({
      id: 'provider-costs', name: 'Provider Costs', enabled: true,
      kpis: [], tokensOriginal: 0, tokensPruned: 0, tokensSaved: 0, percentSaved: 0, recentEvents: [],
    })
  })

  it('001 FR-020: the 501st model of a day is added to the row other', () => {
    const mod = make()
    for (let i = 0; i < 501; i++) openai(mod, 1, 0, 'gpt-' + String(i))
    const other = (rows: CostRow[]) => rows.filter(r => r.model === 'other')
    expect(other(today(mod).rows)).toMatchObject([{ provider: 'other', answers: 1 }])
    expect(today(mod).rows).toHaveLength(501)
  })
})

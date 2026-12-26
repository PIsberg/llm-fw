import { describe, it, expect } from 'vitest'
import { AI_PROVIDERS } from '../../src/config/providers.js'
import { parsePrice, PriceBook, providerSlug, type PriceSource } from '../../src/modules/prices.js'
import type { MeasuredAnswer, Usage } from '../../src/modules/usage.js'

const NOON = new Date('2026-12-25T12:00:00Z')

const answer = (usage: Partial<Usage>, rest: Omit<MeasuredAnswer, 'usage'> = {}): MeasuredAnswer =>
  ({ usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, ...usage }, ...rest })
/** 1,000 input tokens: at a rate of n per million they cost n / 1000. */
const THOUSAND = answer({ inputTokens: 1000 })

const source = (provider: string, prices: string[], tierAt?: PriceSource['tierAt']): PriceSource =>
  ({ provider, source: 'https://example.test/prices', read: '2026-12-25', prices, ...(tierAt ? { tierAt } : {}) })
const OPENAI = source('OpenAI', ['openai/gpt-example input=3 cacheRead=0.30 output=15'])

describe('providerSlug', () => {
  it.each([['OpenAI', 'openai'], ['AWS Bedrock', 'aws-bedrock'], ['xAI', 'xai'], ['Custom', 'custom']])('001 FR-011: %s is %s in a price entry', (name, slug) => {
    expect(providerSlug(name)).toBe(slug)
  })
})

describe('parsePrice', () => {
  it('001 FR-011: fills in what an entry leaves out', () => {
    expect(parsePrice('custom/llama-4-70b input=0.20 output=0.60')).toEqual({
      provider: 'custom', model: 'llama-4-70b', tier: '', from: '',
      rates: { input: 0.2, cacheRead: 0.2, cacheWrite: 0.2, cacheWriteLong: 0.2, output: 0.6 },
    })
  })

  it('001 FR-011 FR-012: reads every field, and fills in the second rates within their own set', () => {
    expect(parsePrice('openai/gpt-example tier=fast from=2027-01-01 input=2.50 cacheRead=0.25 cacheWrite=3 cacheWriteLong=5 output=15 above=272000 input=5 cacheWrite=6 output=22.50')).toEqual({
      provider: 'openai', model: 'gpt-example', tier: 'fast', from: '2027-01-01',
      rates: { input: 2.5, cacheRead: 0.25, cacheWrite: 3, cacheWriteLong: 5, output: 15 },
      above: { tokens: 272000, rates: { input: 5, cacheRead: 5, cacheWrite: 6, cacheWriteLong: 6, output: 22.5 } },
    })
  })

  it('001 FR-011: the provider ends at the first slash, and a price may be 0', () => {
    expect(parsePrice('openrouter/anthropic/claude-example:free input=0 output=0')).toMatchObject({
      provider: 'openrouter', model: 'anthropic/claude-example:free', rates: { input: 0, output: 0 },
    })
  })

  it('001 FR-011: takes every built-in provider, and a model name of 100 characters', () => {
    for (const { name } of AI_PROVIDERS) {
      expect(parsePrice(providerSlug(name) + '/m input=1 output=2')).toMatchObject({ provider: providerSlug(name), model: 'm' })
    }
    expect(parsePrice('custom/' + 'm'.repeat(100) + ' input=1 output=2')).toMatchObject({ model: 'm'.repeat(100) })
  })

  const model = 'model must be 1 to 100 of the characters A-Z a-z 0-9 . _ : / @ -'
  it.each([
    ['openai/gpt-example input=-1 output=2', 'input must be a number of 0 or more'],
    ['openai/gpt-example input=cheap output=2', 'input must be a number of 0 or more'],
    ['openai/gpt-example input=1 output=1e3', 'output must be a number of 0 or more'],
    ['openai/gpt-example input=1 cacheRead=-0.5 output=2', 'cacheRead must be a number of 0 or more'],
    ['openai/gpt-example input=1 output=2 above=1000 input=1 output=NaN', 'output must be a number of 0 or more'],
    ['gpt-example input=1 output=2', 'must start with <provider>/<model>'],
    ['acme/gpt-example input=1 output=2', 'unknown provider acme'],
    ['OpenAI/gpt-example input=1 output=2', 'unknown provider OpenAI'],
    ['openai/gpt$example input=1 output=2', model],
    ['openai/' + 'm'.repeat(101) + ' input=1 output=2', model],
    ['openai/gpt-example input=1 output=2 reasoning=3', 'unknown field reasoning'],
    ['openai/gpt-example output=2', 'input is missing'],
    ['openai/gpt-example input=1', 'output is missing'],
    ['openai/gpt-example input=1 output=2 above=1000 output=3', 'input is missing'],
    ['openai/gpt-example input=1 output=2 above=1000 input=3', 'output is missing'],
    ['openai/gpt-example from=soon input=1 output=2', 'from must be a date like 2027-01-01'],
    ['openai/gpt-example from=2027-02-30 input=1 output=2', 'from must be a date like 2027-01-01'],
    ['openai/gpt-example input=1 output=2 above=0 input=3 output=4', 'above must be a whole number above 0'],
    ['openai/gpt-example input=1 output=2 above=1.5 input=3 output=4', 'above must be a whole number above 0'],
  ])('001 FR-011: refuses %s', (entry, reason) => {
    expect(parsePrice(entry)).toBe('"' + entry + '": ' + reason)
  })
})

describe('PriceBook: what an answer costs', () => {
  it('001 FR-007 SC-002: adds up every kind of token at its own rate', () => {
    const book = new PriceBook([source('Anthropic', ['anthropic/claude-example input=2 cacheRead=0.20 cacheWrite=2.50 cacheWriteLong=4 output=10'])], [])
    // 1,000 x 2 + 2,000 x 0.20 + 2,000 x 2.50 + 1,000 x 4 + 500 x 10 = 16,400 millionths
    const usage = { inputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 3000, cacheWrite1hTokens: 1000, outputTokens: 500 }
    const { usd, user } = book.cost('Anthropic', 'claude-example', answer(usage), NOON)
    expect(usd).toBeCloseTo(0.0164, 9)
    expect(user).toBe(false)
  })

  it('001 FR-007 SC-002: the amounts of US1-1 and US1-2', () => {
    const book = new PriceBook([OPENAI], [])
    expect(book.cost('OpenAI', 'gpt-example', answer({ inputTokens: 1000, outputTokens: 500 }), NOON).usd).toBeCloseTo(0.0105, 9)
    expect(book.cost('OpenAI', 'gpt-example', answer({ cacheReadTokens: 10_000 }), NOON).usd).toBeCloseTo(0.003, 9)
  })

  it('001 FR-012: the second rates price the whole answer once the prompt is above the size', () => {
    const book = new PriceBook([source('OpenAI', ['openai/gpt-example input=1 output=10 above=1000 input=2 output=20'])], [])
    const prompt = { cacheReadTokens: 300, cacheWriteTokens: 200, outputTokens: 100 }
    // exactly 1,000 prompt tokens, then one more
    expect(book.cost('OpenAI', 'gpt-example', answer({ ...prompt, inputTokens: 500 }), NOON).usd).toBeCloseTo((1000 * 1 + 100 * 10) / 1e6, 9)
    expect(book.cost('OpenAI', 'gpt-example', answer({ ...prompt, inputTokens: 501 }), NOON).usd).toBeCloseTo((1001 * 2 + 100 * 20) / 1e6, 9)
  })

  it('001 FR-012: a price that starts on a day counts from that day on, in UTC', () => {
    const book = new PriceBook([source('Google', [
      'google/both from=2027-01-01 input=2 output=2', 'google/both input=1 output=1',
      'google/later from=2027-01-01 input=2 output=2',
    ])], [])
    const before = new Date('2026-12-31T23:59:59.999Z')
    const after = new Date('2027-01-01T00:00:00.000Z')
    expect(book.cost('Google', 'both', THOUSAND, before).usd).toBeCloseTo(0.001, 9)
    expect(book.cost('Google', 'both', THOUSAND, after).usd).toBeCloseTo(0.002, 9)
    expect(book.cost('Google', 'later', THOUSAND, before).usd).toBeNull()
    expect(book.cost('Google', 'later', THOUSAND, after).usd).toBeCloseTo(0.002, 9)
  })
})

describe('PriceBook: which price an answer gets', () => {
  const stated = answer({ inputTokens: 1000 }, { costUsd: 0.5 })

  it('001 FR-008 FR-011: a user price comes before the stated cost, and that before the shipped price', () => {
    const shipped = [source('xAI', ['xai/grok-example input=1 output=1'])]
    expect(new PriceBook(shipped, ['xai/grok-example input=7 output=7']).cost('xAI', 'grok-example', stated, NOON)).toEqual({ usd: 0.007, user: true })
    expect(new PriceBook(shipped, []).cost('xAI', 'grok-example', stated, NOON)).toEqual({ usd: 0.5, user: false })
    expect(new PriceBook(shipped, []).cost('xAI', 'grok-example', THOUSAND, NOON)).toEqual({ usd: 0.001, user: false })
  })

  it('001 FR-008: the stated cost counts for OpenRouter, xAI and Perplexity only', () => {
    const book = new PriceBook([OPENAI], [])
    const counted = [...AI_PROVIDERS.map(p => p.name), 'Custom'].filter(name => book.cost(name, 'unlisted', stated, NOON).usd !== null)
    expect(counted).toEqual(['OpenRouter', 'xAI', 'Perplexity'])
    expect(book.cost('OpenAI', 'gpt-example', stated, NOON).usd).toBeCloseTo(0.003, 9)
  })

  it('001 FR-013: a model without a price has none, and a free one costs 0', () => {
    const book = new PriceBook([OPENAI], ['custom/local input=0 output=0'])
    expect(book.cost('OpenAI', 'unlisted', THOUSAND, NOON)).toEqual({ usd: null, user: false })
    expect(book.cost('Custom', 'gpt-example', THOUSAND, NOON)).toEqual({ usd: null, user: false })
    expect(book.cost('Custom', 'local', THOUSAND, NOON)).toEqual({ usd: 0, user: true })
  })

  it('001 FR-013: an answer at another tier never takes the standard price', () => {
    const flex = answer({ inputTokens: 1000 }, { tier: 'flex' })
    expect(new PriceBook([OPENAI], []).cost('OpenAI', 'gpt-example', flex, NOON)).toEqual({ usd: null, user: false })
    const own = new PriceBook([OPENAI], ['openai/gpt-example tier=flex input=2 output=2'])
    expect(own.cost('OpenAI', 'gpt-example', flex, NOON)).toEqual({ usd: 0.002, user: true })
    expect(own.cost('OpenAI', 'gpt-example', THOUSAND, NOON)).toEqual({ usd: 0.003, user: false })
  })

  it.each(['-20261225', '@20261225', '-2026-12-25'])('001 FR-013: a name with the date %s takes the price of the name without it', date => {
    const book = new PriceBook([OPENAI], [])
    expect(book.cost('OpenAI', 'gpt-example' + date, THOUSAND, NOON).usd).toBeCloseTo(0.003, 9)
  })

  it('001 FR-013: an exact name comes before the name without its date', () => {
    const book = new PriceBook([source('OpenAI', ['openai/gpt-example input=3 output=3', 'openai/gpt-example-2026-12-25 input=9 output=9'])], [])
    expect(book.cost('OpenAI', 'gpt-example-2026-12-25', THOUSAND, NOON).usd).toBeCloseTo(0.009, 9)
    expect(book.cost('OpenAI', 'gpt-example-2026-11-01', THOUSAND, NOON).usd).toBeCloseTo(0.003, 9)
  })

  it('001 FR-013: a name that is only similar has no price', () => {
    const book = new PriceBook([OPENAI], [])
    for (const name of ['gpt-example-mini', 'gpt-exampl', 'gpt-example-2026', 'GPT-example', 'gpt-example-preview', 'my-gpt-example', '']) {
      expect([name, book.cost('OpenAI', name, THOUSAND, NOON).usd]).toEqual([name, null])
    }
    expect(book.cost('OpenAI', 'gpt-example', THOUSAND, NOON).usd).toBeCloseTo(0.003, 9)
  })

  it('001 FR-011: the later of two entries for the same thing counts, and one that does not parse is skipped', () => {
    const book = new PriceBook([], ['openai/gpt-example input=1 output=1', 'nonsense', 'openai/gpt-example input=4 output=4', 'openai/other input=-1 output=1'])
    expect(book.cost('OpenAI', 'gpt-example', THOUSAND, NOON)).toEqual({ usd: 0.004, user: true })
    expect(book.cost('OpenAI', 'other', THOUSAND, NOON)).toEqual({ usd: null, user: false })
  })

  it('001 FR-013: a source that charges by the hour names the tier, unless the answer or a user price does', () => {
    const hourly = source('DeepSeek', ['deepseek/example input=1 output=1', 'deepseek/example tier=peak input=2 output=2'], at => (at.getUTCHours() < 4 ? 'peak' : undefined))
    const night = new Date('2026-12-25T03:00:00Z')
    const book = new PriceBook([hourly, OPENAI], [])
    expect(book.cost('DeepSeek', 'example', THOUSAND, NOON).usd).toBeCloseTo(0.001, 9)
    expect(book.cost('DeepSeek', 'example', THOUSAND, night).usd).toBeCloseTo(0.002, 9)
    expect(book.cost('DeepSeek', 'example', answer({ inputTokens: 1000 }, { tier: 'flex' }), night).usd).toBeNull()
    expect(book.cost('OpenAI', 'gpt-example', THOUSAND, night).usd).toBeCloseTo(0.003, 9)
    const own = new PriceBook([hourly], ['deepseek/example input=5 output=5'])
    expect(own.cost('DeepSeek', 'example', THOUSAND, night)).toEqual({ usd: 0.005, user: true })
  })
})

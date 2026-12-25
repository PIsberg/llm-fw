import { describe, it, expect } from 'vitest'
import { pricesRead, SHIPPED_PRICES } from '../../src/modules/priceList.js'
import { parsePrice, PriceBook, providerSlug, type Price } from '../../src/modules/prices.js'
import type { Usage } from '../../src/modules/usage.js'

// A Friday at noon UTC: outside DeepSeek's peak hours, before Google's change of price.
const NOON = new Date('2026-12-25T12:00:00Z')

const usd = (provider: string, model: string, usage: Partial<Usage>, at = NOON) =>
  new PriceBook(SHIPPED_PRICES, []).cost(provider, model, { usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, ...usage } }, at).usd
/** US dollars per million tokens, from the cost of 1,000. */
const rate = (provider: string, model: string, usage: Partial<Usage>, at = NOON) => {
  const cost = usd(provider, model, usage, at)
  return cost === null ? null : Math.round(cost * 1e9) / 1e6
}
const input = (provider: string, model: string, at: string) => rate(provider, model, { inputTokens: 1000 }, new Date(at))
const output = (provider: string, model: string, at: string) => rate(provider, model, { outputTokens: 1000 }, new Date(at))

const parseAll = () => SHIPPED_PRICES.flatMap(s => s.prices.map(entry => ({ source: s, entry, price: parsePrice(entry) })))

describe('the shipped price list', () => {
  it('001 FR-009: covers the six providers, each with its page and the day it was read', () => {
    expect(SHIPPED_PRICES.map(s => providerSlug(s.provider)).sort()).toEqual(['anthropic', 'deepseek', 'google', 'mistral', 'openai', 'xai'])
    for (const s of SHIPPED_PRICES) {
      expect(new URL(s.source).protocol).toBe('https:')
      expect(new Date(s.read + 'T00:00:00Z').toISOString().slice(0, 10)).toBe(s.read)
    }
  })

  it('001 FR-009: every entry parses, under its own provider, at the standard rate but for DeepSeek at peak', () => {
    const parsed = parseAll()
    expect(parsed.filter(p => typeof p.price === 'string').map(p => p.price)).toEqual([])
    const odd = parsed.filter(({ source, price }) => {
      const { provider, tier } = price as Price
      return provider !== providerSlug(source.provider) || (tier !== '' && !(provider === 'deepseek' && tier === 'peak'))
    })
    expect(odd.map(p => p.entry)).toEqual([])
    expect(new Set(parsed.map(p => (p.price as Price).provider)).size).toBe(6)
  })

  it('001 FR-009: holds no price twice', () => {
    const keys = parseAll().map(({ price }) => { const { provider, model, tier, from } = price as Price; return [provider, model, tier, from].join(' ') })
    expect(keys.filter((key, i) => keys.indexOf(key) !== i)).toEqual([])
    expect(keys.length).toBeGreaterThan(0)
  })

  // Read on the six pages on 2026-12-25. A kind the page does not price is charged at the input rate.
  it.each([
    ['OpenAI', 'gpt-6.2-sol', { input: 2, cacheRead: 0.1, cacheWrite: 2.5, cacheWriteLong: 5, output: 10 }],
    ['OpenAI', 'gpt-5.4-mini', { input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, cacheWriteLong: 0.75, output: 4.5 }],
    ['Anthropic', 'claude-opus-5-6', { input: 4, cacheRead: 0.2, cacheWrite: 5, cacheWriteLong: 8, output: 20 }],
    ['Anthropic', 'claude-haiku-5-5', { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, cacheWriteLong: 0.2, output: 0.5 }],
    ['Google', 'gemini-3.1-pro-preview', { input: 2, cacheRead: 0.2, cacheWrite: 2, cacheWriteLong: 2, output: 12 }],
    ['Google', 'gemini-2.5-flash-lite', { input: 0.1, cacheRead: 0.01, cacheWrite: 0.1, cacheWriteLong: 0.1, output: 0.4 }],
    ['Mistral', 'mistral-large-latest', { input: 0.7, cacheRead: 0.07, cacheWrite: 0.7, cacheWriteLong: 0.7, output: 2.1 }],
    ['Mistral', 'mistral-small-latest', { input: 0.15, cacheRead: 0.15, cacheWrite: 0.15, cacheWriteLong: 0.15, output: 0.6 }],
    ['DeepSeek', 'deepseek-flash', { input: 0.15, cacheRead: 0.003, cacheWrite: 0.15, cacheWriteLong: 0.15, output: 0.6 }],
    ['DeepSeek', 'deepseek-v4-pro', { input: 0.66, cacheRead: 0.022, cacheWrite: 0.66, cacheWriteLong: 0.66, output: 1.98 }],
    ['xAI', 'grok-4.7', { input: 2, cacheRead: 0.5, cacheWrite: 2, cacheWriteLong: 2, output: 6 }],
    ['xAI', 'grok-4.3', { input: 1.25, cacheRead: 0.2, cacheWrite: 1.25, cacheWriteLong: 1.25, output: 2.5 }],
  ])('001 FR-009: %s %s at the rates its page gives', (provider, model, rates) => {
    expect({
      input: rate(provider, model, { inputTokens: 1000 }),
      cacheRead: rate(provider, model, { cacheReadTokens: 1000 }),
      cacheWrite: rate(provider, model, { cacheWriteTokens: 1000 }),
      cacheWriteLong: rate(provider, model, { cacheWriteTokens: 1000, cacheWrite1hTokens: 1000 }),
      output: rate(provider, model, { outputTokens: 1000 }),
    }).toEqual(rates)
  })

  it.each([
    ['OpenAI', 'gpt-6.2-sol', 272_000, 2, 4],
    ['Anthropic', 'claude-haiku-5-5', 100_000, 0.1, 0.5],
    ['Google', 'gemini-3.1-pro-preview', 200_000, 2, 4],
    ['xAI', 'grok-4.7', 199_999, 2, 4],
  ])('001 FR-012: %s %s has other rates above %i prompt tokens', (provider, model, tokens, below, above) => {
    expect(usd(provider, model, { inputTokens: tokens })).toBeCloseTo(tokens * below / 1e6, 9)
    expect(usd(provider, model, { inputTokens: tokens + 1 })).toBeCloseTo((tokens + 1) * above / 1e6, 9)
  })

  it.each(['gemini-3.8-flash', 'gemini-3.6-flash'])('001 FR-009: %s changes price on 2027-01-01, UTC', model => {
    expect([input('Google', model, '2026-12-31T23:59:59Z'), output('Google', model, '2026-12-31T23:59:59Z')]).toEqual([0.75, 3.75])
    expect([input('Google', model, '2027-01-01T00:00:00Z'), output('Google', model, '2027-01-01T00:00:00Z')]).toEqual([1.5, 7.5])
  })

  it.each([
    // 2026-12-28 is a Monday, 2026-12-26 a Saturday.
    ['2026-12-28T00:59:59Z', 0.15], ['2026-12-28T01:00:00Z', 0.3], ['2026-12-28T03:59:59Z', 0.3], ['2026-12-28T04:00:00Z', 0.15],
    ['2026-12-28T06:00:00Z', 0.3], ['2026-12-28T09:59:59Z', 0.3], ['2026-12-28T10:00:00Z', 0.15], ['2026-12-26T02:00:00Z', 0.15],
  ])('001 FR-009: DeepSeek at %s costs $%d per million input tokens', (at, usdPerMillion) => {
    expect(input('DeepSeek', 'deepseek-flash', at)).toBe(usdPerMillion)
  })

  it('001 FR-009: pricesRead is the oldest day a page was read', () => {
    expect(pricesRead()).toBe(SHIPPED_PRICES.map(s => s.read).sort()[0])
  })
})

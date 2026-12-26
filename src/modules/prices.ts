import { AI_PROVIDERS } from '../config/providers.js'
import type { MeasuredAnswer, Usage } from './usage.js'

/** US dollars per million tokens. */
export interface Rates {
  input: number
  cacheRead: number
  cacheWrite: number
  cacheWriteLong: number
  output: number
}

/** A price entry, read. Its text form is specs/001-provider-usage-cost/contracts/price-entry.md. */
export interface Price {
  /** The provider's short name: openai, aws-bedrock, custom. */
  provider: string
  model: string
  /** The service tier it is for; empty for the standard rate. */
  tier: string
  /** The first day it applies, in UTC; empty for always. */
  from: string
  rates: Rates
  /** The rates of the whole answer once its prompt has more tokens than this. */
  above?: { tokens: number; rates: Rates }
}

/** One provider's published prices. */
export interface PriceSource {
  provider: string
  /** The page the prices were read on, and the day. */
  source: string
  read: string
  prices: readonly string[]
  /** The tier of an answer that names none, for a provider that charges by the hour. */
  tierAt?: (at: Date) => string | undefined
}

/** What a model name may hold: it reaches the dashboard page and the saved figures. */
export const MODEL_NAME = /^[A-Za-z0-9._:/@-]{1,100}$/

/** A provider's name as a price entry writes it. */
export function providerSlug(name: string): string {
  return name.toLowerCase().replaceAll(' ', '-')
}

const PROVIDERS = new Set([...AI_PROVIDERS.map(p => providerSlug(p.name)), 'custom'])
// The providers whose answers state their cost in US dollars. Another
// endpoint's cost field has no unit llm-fw knows.
const STATES_COST = new Set(['openrouter', 'xai', 'perplexity'])
const RATES = ['input', 'cacheRead', 'cacheWrite', 'cacheWriteLong', 'output'] as const

const isRate = (name: string): name is keyof Rates => (RATES as readonly string[]).includes(name)

function isDay(text: string): boolean {
  const at = new Date(text + 'T00:00:00Z')
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(at.getTime()) && at.toISOString().startsWith(text)
}

/** Why an entry is refused. */
class Refusal extends Error {}

/** The rates with the omitted ones filled in. */
function complete(set: Partial<Rates>): Rates {
  const { input, output } = set
  if (input === undefined) throw new Refusal('input is missing')
  if (output === undefined) throw new Refusal('output is missing')
  const cacheWrite = set.cacheWrite ?? input
  return { input, cacheRead: set.cacheRead ?? input, cacheWrite, cacheWriteLong: set.cacheWriteLong ?? cacheWrite, output }
}

function parseFields(fields: string[]): Pick<Price, 'tier' | 'from' | 'rates' | 'above'> {
  let tier = ''
  let from = ''
  let tokens: number | undefined
  const first: Partial<Rates> = {}
  const second: Partial<Rates> = {}
  for (const field of fields) {
    const eq = field.indexOf('=')
    const name = eq < 0 ? field : field.slice(0, eq)
    const value = eq < 0 ? '' : field.slice(eq + 1)
    if (isRate(name)) {
      if (!/^\d+(\.\d+)?$/.test(value)) throw new Refusal(name + ' must be a number of 0 or more')
      const set = tokens === undefined ? first : second
      set[name] = Number(value)
    } else if (name === 'tier') {
      tier = value
    } else if (name === 'from') {
      if (!isDay(value)) throw new Refusal('from must be a date like 2027-01-01')
      from = value
    } else if (name === 'above') {
      if (!/^[1-9]\d*$/.test(value)) throw new Refusal('above must be a whole number above 0')
      tokens = Number(value)
    } else {
      throw new Refusal('unknown field ' + name)
    }
  }
  const price = { tier, from, rates: complete(first) }
  return tokens === undefined ? price : { ...price, above: { tokens, rates: complete(second) } }
}

function parseEntry(entry: string): Price {
  const [name = '', ...fields] = entry.trim().split(/\s+/)
  const slash = name.indexOf('/')
  if (slash < 1) throw new Refusal('must start with <provider>/<model>')
  const provider = name.slice(0, slash)
  const model = name.slice(slash + 1)
  if (!PROVIDERS.has(provider)) throw new Refusal('unknown provider ' + provider)
  if (!MODEL_NAME.test(model)) throw new Refusal('model must be 1 to 100 of the characters A-Z a-z 0-9 . _ : / @ -')
  return { provider, model, ...parseFields(fields) }
}

/** The price an entry states, or, as text, the entry and why it is refused. */
export function parsePrice(entry: string): Price | string {
  let result: Price | string
  try {
    result = parseEntry(entry)
  } catch (err) {
    if (!(err instanceof Refusal)) throw err
    result = '"' + entry + '": ' + err.message
  }
  return result
}

/** What is wrong with the first of a user's entries that is, or null. A config file can hold anything. */
export function priceRefusal(entries: readonly unknown[]): string | null {
  for (const entry of entries) {
    const price = typeof entry === 'string' ? parsePrice(entry) : JSON.stringify(entry) + ': must be text'
    if (typeof price === 'string') return price
  }
  return null
}

/** Prices by provider, model and tier; the entries of one key differ in `from`. */
type Prices = Map<string, Price[]>

const keyOf = (provider: string, model: string, tier: string): string => provider + '/' + model + ' ' + tier

function index(entries: readonly string[]): Prices {
  const prices: Prices = new Map()
  for (const entry of entries) {
    const price = parsePrice(entry)
    // Refused where the entry is read; one that comes this far prices nothing.
    if (typeof price === 'string') continue
    const key = keyOf(price.provider, price.model, price.tier)
    const same = prices.get(key)
    if (same) same.push(price)
    else prices.set(key, [price])
  }
  return prices
}

// The date some providers put at the end of a model's name.
const DATE_AT_END = /(?:[-@]20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|-20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))$/

function find(prices: Prices, provider: string, model: string, tier: string, day: string): Price | undefined {
  for (const name of new Set([model, model.replace(DATE_AT_END, '')])) {
    let best: Price | undefined
    for (const price of prices.get(keyOf(provider, name, tier)) ?? []) {
      // The latest that has begun; of two alike, the later entry.
      if (price.from <= day && (!best || price.from >= best.from)) best = price
    }
    if (best) return best
  }
  return undefined
}

function amount(price: Price, usage: Usage): number {
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  const rates = price.above && prompt > price.above.tokens ? price.above.rates : price.rates
  const long = usage.cacheWrite1hTokens ?? 0
  return (usage.inputTokens * rates.input + usage.cacheReadTokens * rates.cacheRead
    + (usage.cacheWriteTokens - long) * rates.cacheWrite + long * rates.cacheWriteLong
    + usage.outputTokens * rates.output) / 1e6
}

/** Finds the price of an answer: the user's, the provider's own figure, then the shipped one. */
export class PriceBook {
  private readonly shipped: Prices
  private readonly user: Prices
  private readonly tierAt: Map<string, PriceSource['tierAt']>

  constructor(shipped: readonly PriceSource[], user: readonly string[]) {
    this.shipped = index(shipped.flatMap(s => s.prices))
    this.user = index(user)
    this.tierAt = new Map(shipped.map(s => [providerSlug(s.provider), s.tierAt]))
  }

  /** What an answer that ended at `at` costs; null when nothing prices it, which is not the same as free. */
  cost(provider: string, model: string, answer: MeasuredAnswer, at: Date): { usd: number | null; user: boolean } {
    const slug = providerSlug(provider)
    const day = at.toISOString().slice(0, 10)
    const own = find(this.user, slug, model, answer.tier ?? '', day)
    if (own) return { usd: amount(own, answer.usage), user: true }
    if (answer.costUsd !== undefined && STATES_COST.has(slug)) return { usd: answer.costUsd, user: false }
    const listed = find(this.shipped, slug, model, answer.tier ?? this.tierAt.get(slug)?.(at) ?? '', day)
    return { usd: listed ? amount(listed, answer.usage) : null, user: false }
  }
}

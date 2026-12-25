import type { MeasuredAnswer } from './usage.js'

export interface Rates {
  input: number
  cacheRead: number
  cacheWrite: number
  cacheWriteLong: number
  output: number
}

export interface Price {
  provider: string
  model: string
  tier: string
  from: string
  rates: Rates
  above?: { tokens: number; rates: Rates }
}

export interface PriceSource {
  provider: string
  source: string
  read: string
  prices: readonly string[]
  tierAt?: (at: Date) => string | undefined
}

export function providerSlug(_name: string): string {
  throw new Error('not implemented')
}

export function parsePrice(_entry: string): Price | string {
  throw new Error('not implemented')
}

export class PriceBook {
  constructor(_shipped: readonly PriceSource[], _user: readonly string[]) {
    throw new Error('not implemented')
  }

  cost(_provider: string, _model: string, _answer: MeasuredAnswer, _at: Date): { usd: number | null; user: boolean } {
    throw new Error('not implemented')
  }
}

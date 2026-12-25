import type { PriceSource } from './prices.js'

export const SHIPPED_PRICES: readonly PriceSource[] = []

export function pricesRead(): string {
  throw new Error('not implemented')
}

import type { UnmeasuredReason, Usage } from './usage.js'

export interface CostRow {
  provider: string
  model: string
  answers: number
  input: number
  cacheRead: number
  cacheWrite: number
  cacheWriteLong: number
  output: number
  cost: number | null
  unpricedTokens: number
  userPrice: boolean
}

export interface CostDay {
  day: string
  rows: CostRow[]
  unmeasured: Array<{ provider: string; reason: UnmeasuredReason; answers: number }>
}

export class CostLedger {
  add(_at: Date, _provider: string, _model: string, _usage: Usage, _cost: { usd: number | null; user: boolean }): void {
    throw new Error('not implemented')
  }

  addUnmeasured(_at: Date, _provider: string, _reason: UnmeasuredReason): void {
    throw new Error('not implemented')
  }

  days(_now: Date): CostDay[] {
    throw new Error('not implemented')
  }

  total(_now: Date, _days: number): Omit<CostDay, 'day'> {
    throw new Error('not implemented')
  }

  persistTo(_file: string): void {
    throw new Error('not implemented')
  }

  flush(): void {
    throw new Error('not implemented')
  }

  clear(): void {
    throw new Error('not implemented')
  }
}

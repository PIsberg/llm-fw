import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CostLedger } from '../../src/modules/costLedger.js'
import type { Usage } from '../../src/modules/usage.js'

/** Noon, local time, `days` after 2026-12-25. */
const day = (days = 0) => new Date(2026, 11, 25 + days, 12)
const name = (days = 0) => {
  const d = day(days)
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
}

const tokens = (usage: Partial<Usage> = {}): Usage => ({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, ...usage })
const ONE = tokens({ inputTokens: 1 })
const usd = (amount: number | null, user = false) => ({ usd: amount, user })
const row = (provider: string, model: string, rest: Record<string, unknown> = {}) => ({
  provider, model, answers: 1, input: 1, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 0, cost: 0.5, unpricedTokens: 0, userPrice: false, ...rest,
})

describe('CostLedger: adding up', () => {
  it('001 FR-018: one row per provider and model, its answers added up', () => {
    const ledger = new CostLedger()
    const usage = tokens({ inputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 300, cacheWrite1hTokens: 100, outputTokens: 50 })
    ledger.add(day(), 'Anthropic', 'claude-example', usage, usd(0.25))
    ledger.add(day(), 'Anthropic', 'claude-example', usage, usd(0.5))
    ledger.add(day(), 'AWS Bedrock', 'claude-example', ONE, usd(0.5))
    const [today, ...rest] = ledger.days(day())
    expect(rest).toEqual([])
    expect(today!.day).toBe('2026-12-25')
    expect(today!.unmeasured).toEqual([])
    expect(today!.rows).toHaveLength(2)
    expect(today!.rows).toContainEqual(row('Anthropic', 'claude-example', { answers: 2, input: 200, cacheRead: 2000, cacheWrite: 400, cacheWriteLong: 200, output: 100, cost: 0.75 }))
    expect(today!.rows).toContainEqual(row('AWS Bedrock', 'claude-example'))
  })

  it('001 FR-018: a cost is null until an answer has a price, and unpriced tokens count every kind', () => {
    const ledger = new CostLedger()
    const unpriced = tokens({ inputTokens: 1, cacheReadTokens: 20, cacheWriteTokens: 300, cacheWrite1hTokens: 100, outputTokens: 4000 })
    ledger.add(day(), 'Groq', 'llama', unpriced, usd(null))
    expect(ledger.days(day())[0]!.rows[0]).toMatchObject({ answers: 1, cost: null, unpricedTokens: 4321, userPrice: false })
    ledger.add(day(), 'Groq', 'llama', ONE, usd(0.5, true))
    ledger.add(day(), 'Groq', 'llama', ONE, usd(0.25))
    expect(ledger.days(day())[0]!.rows[0]).toMatchObject({ answers: 3, cost: 0.75, unpricedTokens: 4321, userPrice: true })
  })

  it('001 FR-018: unmeasured answers count per provider and reason', () => {
    const ledger = new CostLedger()
    ledger.addUnmeasured(day(), 'OpenAI', 'cut off')
    ledger.addUnmeasured(day(), 'OpenAI', 'cut off')
    ledger.addUnmeasured(day(), 'OpenAI', 'no usage reported')
    const [today] = ledger.days(day())
    expect(today!.rows).toEqual([])
    expect(today!.unmeasured).toHaveLength(2)
    expect(today!.unmeasured).toContainEqual({ provider: 'OpenAI', reason: 'cut off', answers: 2 })
    expect(today!.unmeasured).toContainEqual({ provider: 'OpenAI', reason: 'no usage reported', answers: 1 })
  })

  it('001 FR-018: an answer counts on the local day it ended, and days run from the oldest', () => {
    const ledger = new CostLedger()
    ledger.add(new Date(2026, 11, 26, 0, 0, 0, 0), 'OpenAI', 'new', ONE, usd(0.5))
    ledger.add(new Date(2026, 11, 25, 23, 59, 59, 999), 'OpenAI', 'old', ONE, usd(0.5))
    expect(ledger.days(day(1)).map(d => [d.day, d.rows.map(r => r.model)])).toEqual([['2026-12-25', ['old']], ['2026-12-26', ['new']]])
  })

  it('001 FR-018: a total covers the days asked for, today included', () => {
    const ledger = new CostLedger()
    for (const ago of [0, 6, 7, 29, 30]) {
      ledger.add(day(-ago), 'OpenAI', 'gpt-example', ONE, usd(0.5))
      ledger.addUnmeasured(day(-ago), 'OpenAI', 'cut off')
    }
    for (const [days, answers] of [[1, 1], [7, 2], [30, 4]] as const) {
      expect(ledger.total(day(), days)).toEqual({
        rows: [row('OpenAI', 'gpt-example', { answers, input: answers, cost: answers * 0.5 })],
        unmeasured: [{ provider: 'OpenAI', reason: 'cut off', answers }],
      })
    }
  })
})

describe('CostLedger: what it keeps', () => {
  it('001 FR-020: a pair beyond 500 in a day is added to other, the first 500 keep their rows', () => {
    const ledger = new CostLedger()
    for (let i = 0; i < 503; i++) ledger.add(day(), 'Custom', 'model-' + i, ONE, usd(0.5))
    ledger.add(day(), 'Custom', 'model-0', ONE, usd(0.5))
    const { rows } = ledger.days(day())[0]!
    expect(rows).toHaveLength(501)
    expect(rows).toContainEqual(row('other', 'other', { answers: 3, input: 3, cost: 1.5 }))
    expect(rows).toContainEqual(row('Custom', 'model-0', { answers: 2, input: 2, cost: 1 }))
    expect(rows.reduce((sum, r) => sum + r.answers, 0)).toBe(504)
    // The next day starts afresh.
    ledger.add(day(1), 'Custom', 'model-502', ONE, usd(0.5))
    expect(ledger.days(day(1))[1]!.rows).toEqual([row('Custom', 'model-502')])
  })

  it('001 FR-020: a model name that is empty, too long or has other characters is other under its provider', () => {
    const ledger = new CostLedger()
    for (const model of ['', 'm'.repeat(101), 'two words', '<img src=x>', 'a,b', 'a\nb']) ledger.add(day(), 'Custom', model, ONE, usd(0.5))
    for (const model of ['m'.repeat(100), 'Org/a_b.c:d@1-2']) ledger.add(day(), 'Custom', model, ONE, usd(0.5))
    const { rows } = ledger.days(day())[0]!
    expect(rows).toHaveLength(3)
    expect(rows).toContainEqual(row('Custom', 'other', { answers: 6, input: 6, cost: 3 }))
    expect(rows).toContainEqual(row('Custom', 'm'.repeat(100)))
    expect(rows).toContainEqual(row('Custom', 'Org/a_b.c:d@1-2'))
  })

  it('001 FR-018 US4-2: a day is kept 90 days, on reading and on adding', () => {
    const ledger = new CostLedger()
    ledger.add(day(), 'OpenAI', 'first', ONE, usd(0.5))
    ledger.add(day(1), 'OpenAI', 'second', ONE, usd(0.5))
    expect(ledger.days(day(90)).map(d => d.day)).toEqual([name(0), name(1)])
    expect(ledger.days(day(91)).map(d => d.day)).toEqual([name(1)])
    ledger.add(day(92), 'OpenAI', 'third', ONE, usd(0.5))
    // Adding on day 92 dropped the two older days: an earlier clock does not bring them back.
    expect(ledger.days(day(2)).map(d => d.day)).not.toContain(name(0))
    expect(ledger.days(day(2)).map(d => d.day)).not.toContain(name(1))
    expect(ledger.days(day(92)).map(d => d.day)).toEqual([name(92)])
  })
})

describe('CostLedger: the saved file', () => {
  let dir: string
  let file: string
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers({ now: day() })
    dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-cost-ledger-'))
    file = join(dir, 'provider-costs.json')
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const opened = () => { const ledger = new CostLedger(); ledger.persistTo(file); return ledger }
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; days: Array<{ day: string; rows: unknown[] }> }

  // A provider's count may be any number; two of these add up to Infinity,
  // which JSON writes as null.
  it('001 SC-007: counts too large to add up do not cost the figures around them', () => {
    const ledger = opened()
    ledger.add(day(), 'OpenAI', 'gpt-example', ONE, usd(0.5))
    for (let i = 0; i < 2; i++) ledger.add(day(), 'Custom', 'huge', tokens({ inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE }), usd(null))
    for (let i = 0; i < 2; i++) ledger.add(day(), 'Custom', 'dear', ONE, usd(Number.MAX_VALUE))
    ledger.flush()
    const again = opened().days(day())
    expect(warn).not.toHaveBeenCalled()
    expect(again[0]!.rows).toContainEqual(row('OpenAI', 'gpt-example'))
    expect(again).toEqual(ledger.days(day()))
  })

  it('001 FR-018 SC-007: is written at most 5 seconds after a change, however often it changes', () => {
    const ledger = opened()
    ledger.add(day(), 'OpenAI', 'gpt-example', ONE, usd(0.5))
    vi.advanceTimersByTime(3000)
    ledger.add(day(), 'OpenAI', 'gpt-example', ONE, usd(0.5))
    vi.advanceTimersByTime(2000)
    expect(saved().days).toHaveLength(1)
    vi.advanceTimersByTime(3000)
    expect(saved()).toEqual({
      version: 1,
      days: [{ day: '2026-12-25', rows: [row('OpenAI', 'gpt-example', { answers: 2, input: 2, cost: 1 })], unmeasured: [] }],
    })
    expect(fs.readdirSync(dir)).toEqual(['provider-costs.json'])
  })

  it('001 SC-007 US4-1: flush writes at once, and the next start has every figure', () => {
    const ledger = opened()
    ledger.add(day(-1), 'Anthropic', 'claude-example', tokens({ inputTokens: 5, cacheWriteTokens: 9, cacheWrite1hTokens: 4 }), usd(0.1, true))
    ledger.add(day(), 'Groq', 'llama', ONE, usd(null))
    ledger.addUnmeasured(day(), 'Groq', 'not readable')
    ledger.flush()
    const next = opened()
    expect(next.days(day())).toEqual(ledger.days(day()))
    expect(next.days(day())).toHaveLength(2)
    next.add(day(), 'Groq', 'llama', ONE, usd(null))
    expect(next.days(day())[1]!.rows).toEqual([row('Groq', 'llama', { answers: 2, input: 2, cost: null, unpricedTokens: 2 })])
    expect(warn).not.toHaveBeenCalled()
  })

  it('001 FR-018 US4-2: loading leaves out a day of 91 days ago and keeps one of 90', () => {
    const old = (ago: number) => ({ day: name(-ago), rows: [row('OpenAI', 'gpt-example')], unmeasured: [] })
    fs.writeFileSync(file, JSON.stringify({ version: 1, days: [old(91), old(90), old(0)] }))
    const ledger = opened()
    expect(ledger.days(day()).map(d => d.day)).toEqual([name(-90), name(0)])
    // Gone when loaded, not only hidden when read: yesterday's clock does not bring it back.
    expect(ledger.days(day(-1)).map(d => d.day)).not.toContain(name(-91))
  })

  it('001 FR-018: clear empties the ledger and the file at once, for good', () => {
    const ledger = opened()
    ledger.add(day(), 'OpenAI', 'gpt-example', ONE, usd(0.5))
    ledger.flush()
    ledger.add(day(), 'OpenAI', 'gpt-example', ONE, usd(0.5))
    ledger.clear()
    expect(ledger.days(day())).toEqual([])
    expect(opened().days(day())).toEqual([])
    vi.advanceTimersByTime(10_000)
    ledger.flush()
    expect(opened().days(day())).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('001 US4-5: a missing file starts empty without a warning', () => {
    expect(opened().days(day())).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  const withRow = (rest: Record<string, unknown>) =>
    JSON.stringify({ version: 1, days: [{ day: '2026-12-25', rows: [row('OpenAI', 'gpt-example', rest)], unmeasured: [] }] })
  it.each([
    ['no JSON', '{"version":1,"days":['],
    ['a list', '[]'],
    ['another version', '{"version":2,"days":[]}'],
    ['days that are no list', '{"version":1,"days":{}}'],
    ['a day that is no date', '{"version":1,"days":[{"day":"yesterday","rows":[],"unmeasured":[]}]}'],
    ['a day without rows', '{"version":1,"days":[{"day":"2026-12-25","unmeasured":[]}]}'],
    ['a negative count', withRow({ input: -1 })],
    ['a cost in words', withRow({ cost: 'much' })],
    ['a model name that is markup', withRow({ model: '<img src=x>' })],
    ['a reason it does not know', '{"version":1,"days":[{"day":"2026-12-25","rows":[],"unmeasured":[{"provider":"OpenAI","reason":"because","answers":1}]}]}'],
  ])('001 US4-5: a file with %s starts empty with one warning, and the next save replaces it', (_what, text) => {
    fs.writeFileSync(file, text)
    const ledger = opened()
    expect(ledger.days(day())).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    ledger.add(day(), 'OpenAI', 'new', ONE, usd(0.5))
    ledger.flush()
    expect(saved()).toEqual({ version: 1, days: [{ day: '2026-12-25', rows: [row('OpenAI', 'new')], unmeasured: [] }] })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

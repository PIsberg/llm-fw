import fs from 'node:fs'
import { dirname } from 'node:path'
import { createLogger } from '../logger.js'
import { MODEL_NAME } from './prices.js'
import { capped, type UnmeasuredReason, type Usage } from './usage.js'

const log = createLogger('provider-costs')

const KEEP_DAYS = 90
const MAX_PAIRS = 500
const SAVE_DELAY_MS = 5000
const OTHER = 'other'
const PROVIDER_NAME = /^[A-Za-z0-9 ._-]{1,100}$/
const REASONS: readonly unknown[] = ['no usage reported', 'cut off', 'not readable'] satisfies UnmeasuredReason[]
const COUNTS = ['answers', 'input', 'cacheRead', 'cacheWrite', 'cacheWriteLong', 'output', 'unpricedTokens'] as const

/** What the answers of one provider and model add up to. The five token counts do not overlap. */
export interface CostRow {
  provider: string
  model: string
  answers: number
  input: number
  cacheRead: number
  cacheWrite: number
  cacheWriteLong: number
  output: number
  /** US dollars; null while no answer of the row had a price. */
  cost: number | null
  /** The tokens of the answers that had none. */
  unpricedTokens: number
  /** Whether a price of the user's was used. */
  userPrice: boolean
}

export interface CostDay {
  /** The machine's local date, YYYY-MM-DD. */
  day: string
  rows: CostRow[]
  unmeasured: Array<{ provider: string; reason: UnmeasuredReason; answers: number }>
}

type Unmeasured = CostDay['unmeasured'][number]

/** One day, or several added up, by provider and model and by provider and reason. */
class Figures {
  readonly rows = new Map<string, CostRow>()
  readonly unmeasured = new Map<string, Unmeasured>()

  addRow(row: CostRow): void {
    const key = row.provider + '\n' + row.model
    const sum = this.rows.get(key) ?? { ...row, answers: 0, input: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 0, unpricedTokens: 0, cost: null }
    for (const field of COUNTS) sum[field] = capped(sum[field] + row[field])
    if (row.cost !== null) sum.cost = capped((sum.cost ?? 0) + row.cost)
    sum.userPrice ||= row.userPrice
    this.rows.set(key, sum)
  }

  addUnmeasured(entry: Unmeasured): void {
    const key = entry.provider + '\n' + entry.reason
    const sum = this.unmeasured.get(key)
    if (sum) sum.answers = capped(sum.answers + entry.answers)
    else this.unmeasured.set(key, { ...entry })
  }

  /** Whether the day can hold this pair in a row of its own. */
  hasRoomFor(provider: string, model: string): boolean {
    const own = this.rows.size - (this.rows.has(OTHER + '\n' + OTHER) ? 1 : 0)
    return own < MAX_PAIRS || this.rows.has(provider + '\n' + model)
  }

  list(): Omit<CostDay, 'day'> {
    return { rows: [...this.rows.values()].map(r => ({ ...r })), unmeasured: [...this.unmeasured.values()].map(u => ({ ...u })) }
  }
}

/** The local date of `at`, or of the day `back` days before it. */
function localDay(at: Date, back = 0): string {
  const d = new Date(at.getFullYear(), at.getMonth(), at.getDate() - back)
  return [String(d.getFullYear()).padStart(4, '0'), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const isName = (v: unknown, pattern: RegExp): v is string => typeof v === 'string' && pattern.test(v)

const isRow = (v: unknown): v is CostRow =>
  isObj(v) && isName(v.provider, PROVIDER_NAME) && isName(v.model, MODEL_NAME) && COUNTS.every(field => isAmount(v[field]))
  && (v.cost === null || isAmount(v.cost)) && typeof v.userPrice === 'boolean'
const isUnmeasured = (v: unknown): v is Unmeasured =>
  isObj(v) && isName(v.provider, PROVIDER_NAME) && REASONS.includes(v.reason) && isAmount(v.answers)
const isDay = (v: unknown): v is CostDay =>
  isObj(v) && isName(v.day, /^\d{4}-\d{2}-\d{2}$/) && Array.isArray(v.rows) && v.rows.every(isRow)
  && Array.isArray(v.unmeasured) && v.unmeasured.every(isUnmeasured)

/** The days a saved file holds, with the fields known here only; null when it is not such a file. */
function parseSaved(text: string): Map<string, Figures> | null {
  let saved: unknown
  try {
    saved = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObj(saved) || saved.version !== 1 || !Array.isArray(saved.days) || !saved.days.every(isDay)) return null
  const days = new Map<string, Figures>()
  for (const { day, rows, unmeasured } of saved.days) {
    const figures = days.get(day) ?? new Figures()
    days.set(day, figures)
    for (const { provider, model, answers, input, cacheRead, cacheWrite, cacheWriteLong, output, cost, unpricedTokens, userPrice } of rows) {
      figures.addRow({ provider, model, answers, input, cacheRead, cacheWrite, cacheWriteLong, output, cost, unpricedTokens, userPrice })
    }
    for (const { provider, reason, answers } of unmeasured) figures.addUnmeasured({ provider, reason, answers })
  }
  return days
}

/**
 * The daily figures of Provider Costs: names, days, counts and amounts, never
 * anything of a prompt, an answer or a client. Kept for 90 days, in a file
 * once `persistTo` names one.
 */
export class CostLedger {
  private byDay = new Map<string, Figures>()
  private file: string | undefined
  private unsaved = false
  private saveTimer: NodeJS.Timeout | undefined

  /** Count an answer that ended at `at`. */
  add(at: Date, provider: string, model: string, usage: Usage, cost: { usd: number | null; user: boolean }): void {
    const figures = this.figuresOf(at)
    let pair = { provider, model: MODEL_NAME.test(model) ? model : OTHER }
    if (!figures.hasRoomFor(pair.provider, pair.model)) pair = { provider: OTHER, model: OTHER }
    const long = usage.cacheWrite1hTokens ?? 0
    const tokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens
    figures.addRow({
      ...pair, answers: 1, input: usage.inputTokens, cacheRead: usage.cacheReadTokens,
      cacheWrite: usage.cacheWriteTokens - long, cacheWriteLong: long, output: usage.outputTokens,
      cost: cost.usd, unpricedTokens: cost.usd === null ? tokens : 0, userPrice: cost.user,
    })
    this.changed()
  }

  /** Count an answer that ended at `at` and whose usage is not known. */
  addUnmeasured(at: Date, provider: string, reason: UnmeasuredReason): void {
    this.figuresOf(at).addUnmeasured({ provider, reason, answers: 1 })
    this.changed()
  }

  /** The days that have answers, from the oldest. */
  days(now: Date): CostDay[] {
    this.dropOld(now)
    return [...this.byDay].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, figures]) => ({ day, ...figures.list() }))
  }

  /** The last `days` days added up, today included. */
  total(now: Date, days: number): Omit<CostDay, 'day'> {
    this.dropOld(now)
    const sum = new Figures()
    const first = localDay(now, days - 1)
    for (const [day, figures] of this.byDay) {
      if (day < first) continue
      for (const row of figures.rows.values()) sum.addRow(row)
      for (const entry of figures.unmeasured.values()) sum.addUnmeasured(entry)
    }
    return sum.list()
  }

  /** Keep the figures in `file`: load what is there, then save each change within SAVE_DELAY_MS. */
  persistTo(file: string): void {
    this.file = file
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('could not read the saved provider costs; starting with none', { file, err })
      return
    }
    const saved = parseSaved(text)
    // The file is named, not quoted: what is in it is not known.
    if (!saved) log.warn('the saved provider costs are damaged; starting with none', { file })
    this.byDay = saved ?? new Map<string, Figures>()
    this.dropOld(new Date())
  }

  /** Save now, if there is a file and something to save. */
  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    if (!this.file || !this.unsaved) return
    try {
      fs.mkdirSync(dirname(this.file), { recursive: true })
      const tmp = this.file + '.tmp'
      const days = [...this.byDay].map(([day, figures]) => ({ day, ...figures.list() }))
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, days }), 'utf8')
      fs.renameSync(tmp, this.file)
      this.unsaved = false
    } catch (err) {
      log.warn('could not save provider costs; they stay in memory', { err })
    }
  }

  /** Delete every figure, the saved ones at once. */
  clear(): void {
    this.byDay.clear()
    this.unsaved = true
    this.flush()
  }

  private figuresOf(at: Date): Figures {
    this.dropOld(at)
    const day = localDay(at)
    const figures = this.byDay.get(day) ?? new Figures()
    this.byDay.set(day, figures)
    return figures
  }

  private dropOld(now: Date): void {
    const oldest = localDay(now, KEEP_DAYS)
    for (const day of this.byDay.keys()) {
      if (day >= oldest) continue
      this.byDay.delete(day)
      this.changed()
    }
  }

  private changed(): void {
    this.unsaved = true
    if (!this.file || this.saveTimer) return
    this.saveTimer = setTimeout(() => this.flush(), SAVE_DELAY_MS)
    this.saveTimer.unref()
  }
}

import { AI_PROVIDERS, identifyService } from '../../config/providers.js'
import type { ProviderCostsConfig } from '../../types.js'
import { CostLedger, type CostDay, type CostRow } from '../costLedger.js'
import { pricesRead, SHIPPED_PRICES } from '../priceList.js'
import { MODEL_NAME, PriceBook } from '../prices.js'
import type { CapturedResponse } from '../responseTap.js'
import type { GatewayModule, GatewayModuleContext, ModuleStats, ModuleTable, ModuleTransformResult } from '../types.js'
import { readAnswer, type UnmeasuredReason } from '../usage.js'

const NOTE = 'An estimate at list price, not an invoice. Flat subscriptions are not billed this way.'
const COLUMNS = ['Provider', 'Model', 'Answers', 'Input', 'Cache read', 'Cache write', 'Cache write (long)', 'Output', 'Cost']
const PERIODS = [{ title: 'Today', days: 1 }, { title: 'Last 7 days', days: 7 }, { title: 'Last 30 days', days: 30 }]

type Figures = Omit<CostDay, 'day'>

const PROVIDER_NAMES = new Set(AI_PROVIDERS.map(p => p.name))
function providerOf(host: string): string {
  const service = identifyService(host)
  return PROVIDER_NAMES.has(service) ? service : 'Custom'
}

/** The model a Bedrock path names. */
function pathModel(path: string): string | undefined {
  const id = /\/model\/([^/?]+)\/(?:converse|invoke)/.exec(path)?.[1]
  if (id === undefined) return undefined
  try {
    return decodeURIComponent(id)
  } catch {
    return id
  }
}

function requestModel(body: string): string | undefined {
  try {
    const { model } = JSON.parse(body) as { model?: unknown }
    return typeof model === 'string' ? model : undefined
  } catch {
    return undefined
  }
}

/** The name to show: of an ARN, which holds an AWS account number, only what follows its last slash. */
function plainName(model: string): string {
  if (model.startsWith('arn:')) return model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : ''
  return model.startsWith('models/') ? model.slice('models/'.length) : model
}

// The dashboard is in English, whatever the machine's own number format.
const whole = (n: number): string => n.toLocaleString('en-US')
const plural = (n: number, word: string): string => whole(n) + ' ' + word + (n === 1 ? '' : 's')

function dollars(cost: number): string {
  if (cost > 0 && cost < 0.0001) return '<$0.0001'
  return '$' + cost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
}

function costCell(row: CostRow): string {
  if (row.cost === null) return 'no price'
  const unpriced = row.unpricedTokens > 0 ? ' + ' + plural(row.unpricedTokens, 'token') + ' without a price' : ''
  return dollars(row.cost) + unpriced + (row.userPrice ? ' (your price)' : '')
}

const cells = (row: CostRow): string[] => [
  row.provider, row.model, ...[row.answers, row.input, row.cacheRead, row.cacheWrite, row.cacheWriteLong, row.output].map(whole), costCell(row),
]

const tokensOf = (row: CostRow): number => row.input + row.cacheRead + row.cacheWrite + row.cacheWriteLong + row.output

function totalOf(rows: CostRow[]): CostRow {
  const sum = (field: 'answers' | 'input' | 'cacheRead' | 'cacheWrite' | 'cacheWriteLong' | 'output' | 'unpricedTokens'): number =>
    rows.reduce((n, row) => n + row[field], 0)
  return {
    provider: 'Total', model: '', answers: sum('answers'), input: sum('input'), cacheRead: sum('cacheRead'),
    cacheWrite: sum('cacheWrite'), cacheWriteLong: sum('cacheWriteLong'), output: sum('output'), unpricedTokens: sum('unpricedTokens'),
    cost: rows.every(row => row.cost === null) ? null : rows.reduce((n, row) => n + (row.cost ?? 0), 0), userPrice: false,
  }
}

function tableOf(title: string, { rows, unmeasured }: Figures): ModuleTable {
  if (rows.length === 0 && unmeasured.length === 0) return { title, columns: COLUMNS, rows: [], notes: ['No answers yet'] }
  const total = totalOf(rows)
  const notes = unmeasured.map(u => u.provider + ': ' + plural(u.answers, 'answer') + ' not measured (' + u.reason + ')')
  if (total.unpricedTokens > 0) notes.unshift(plural(total.unpricedTokens, 'token') + ' have no price and are not in the total')
  // Those without a price sort below a cost of 0.
  const ranked = [...rows].sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || tokensOf(b) - tokensOf(a))
  return { title, columns: COLUMNS, rows: rows.length > 0 ? [...ranked, total].map(cells) : [], notes }
}

/**
 * Adds up, per day, provider and model, the tokens the providers bill and
 * what they cost at list price. Only reads: a request and its answer pass
 * unchanged. The formats, the prices, the card and the saved file are
 * specified in specs/001-provider-usage-cost/contracts/.
 */
export class ProviderCostsModule implements GatewayModule {
  readonly id = 'provider-costs'
  readonly name = 'Provider Costs'
  readonly description = 'Adds up the tokens each provider and model bills and what they cost at list price'

  // The live config object, so hot reload and the dashboard toggle reach it.
  private readonly cfg: ProviderCostsConfig
  private readonly ledger = new CostLedger()
  private book: { prices: readonly string[]; costs: PriceBook } | undefined

  constructor(cfg: ProviderCostsConfig) {
    this.cfg = cfg
  }

  get enabled(): boolean {
    return this.cfg.enabled
  }

  set enabled(value: boolean) {
    this.cfg.enabled = value
  }

  transformRequest(body: string): ModuleTransformResult {
    return { body, modified: false }
  }

  observeResponse(requestBody: string, ctx: GatewayModuleContext, response: CapturedResponse): void {
    if (response.status < 200 || response.status >= 300) return
    const at = new Date()
    const provider = providerOf(ctx.target)
    const answer = readAnswer(response.body, response.headers)
    if ('unmeasured' in answer) {
      this.ledger.addUnmeasured(at, provider, answer.unmeasured)
      return
    }
    // The request is parsed last: it can be megabytes, and most answers name their model.
    const model = plainName(pathModel(ctx.path) ?? answer.model ?? requestModel(requestBody) ?? '')
    const cost = MODEL_NAME.test(model) ? this.prices().cost(provider, model, answer, at) : { usd: null, user: false }
    this.ledger.add(at, provider, model, answer.usage, cost)
  }

  observeUnread(ctx: GatewayModuleContext, reason: UnmeasuredReason): void {
    this.ledger.addUnmeasured(new Date(), providerOf(ctx.target), reason)
  }

  /** The figures per day, for scripts. */
  report(): { note: string; pricesRead: string; days: CostDay[] } {
    return { note: NOTE, pricesRead: pricesRead(), days: this.ledger.days(new Date()) }
  }

  /** Keep the figures in `file` across restarts. */
  persistTo(file: string): void {
    this.ledger.persistTo(file)
  }

  /** Save now, on a normal stop. */
  flush(): void {
    this.ledger.flush()
  }

  /** Delete every figure, the saved ones included. */
  clear(): void {
    this.ledger.clear()
  }

  getStats(): ModuleStats {
    const now = new Date()
    const periods = PERIODS.map(({ title, days }) => ({ title, figures: this.ledger.total(now, days) }))
    const { rows, unmeasured } = periods.at(-1)!.figures
    const noUsage = unmeasured.some(u => u.reason === 'no usage reported')
    return {
      id: this.id,
      name: this.name,
      enabled: this.enabled,
      totalInvocations: [...rows, ...unmeasured].reduce((n, { answers }) => n + answers, 0),
      tokensOriginal: 0,
      tokensPruned: 0,
      tokensSaved: 0,
      percentSaved: 0,
      recentEvents: [],
      kpis: [],
      detail: NOTE + ' Shipped prices read ' + pricesRead() + '.' + (noUsage ? ' Switch on the Stream Usage Reporter to have streams report usage.' : ''),
      clearPath: '/api/provider-costs',
      tables: periods.map(({ title, figures }) => tableOf(title, figures)),
    }
  }

  // A reload or a dashboard edit puts another array in the config; the
  // costs already in the ledger stay as they are.
  private prices(): PriceBook {
    const { prices } = this.cfg
    if (this.book?.prices !== prices) this.book = { prices, costs: new PriceBook(SHIPPED_PRICES, prices) }
    return this.book.costs
  }
}

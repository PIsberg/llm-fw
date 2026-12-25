import zlib from 'node:zlib'
import { EventStreamDecoder } from '../detection/mcp/eventStream.js'
import { decodeContentEncoding } from '../proxy/contentEncoding.js'

/** Tokens a provider billed for one response, normalised across providers. */
export interface Usage {
  /** Input tokens billed at the full rate: neither read from nor written to a cache. */
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  /**
   * The part of cacheWriteTokens written with the provider's long lifetime, at
   * twice the input price: one hour at Anthropic and Bedrock, 12 hours at
   * OpenAI. Only when it is above zero.
   */
  cacheWrite1hTokens?: number
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
/** `n`, or the largest number whose sums stay exact and finite: JSON has no Infinity. */
export const capped = (n: number): number => Math.min(n, Number.MAX_SAFE_INTEGER)
// A count a provider can have meant; undefined for null, a negative and the like.
const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? capped(v) : undefined)

// A usage block sits in a response of at most a few megabytes. The capture is
// capped on the wire, but a compressed body is not capped in what it expands
// to: 200 MB of one byte gzips to about 200 KB.
const MAX_DECODED = 16 * 1024 * 1024

// Null when the body cannot be decoded or expands past `maxDecoded`
// (zlib throws a RangeError there).
function decode(body: Buffer, encoding: string, maxDecoded: number): string | null {
  try {
    const opts = { maxOutputLength: maxDecoded }
    const enc = encoding.toLowerCase().trim()
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(body, opts).toString('utf8')
    if (enc === 'br') return zlib.brotliDecompressSync(body, opts).toString('utf8')
    if (enc === 'deflate') return zlib.inflateSync(body, opts).toString('utf8')
    return body.toString('utf8')
  } catch {
    return null
  }
}

type ResponseHeaders = Record<string, string | string[] | number | undefined>

/**
 * The JSON a response body carries, decoded per `content-encoding`: the body
 * itself, or the data of each server-sent event in order. Null when the body
 * cannot be decoded, or is a JSON object that does not parse.
 */
export function responseEvents(body: Buffer, headers: ResponseHeaders, maxDecoded = MAX_DECODED): unknown[] | null {
  const text = decode(body, String(headers['content-encoding'] ?? ''), maxDecoded)
  if (text === null) return null
  const trimmed = text.trimStart()
  if (trimmed.startsWith('{')) {
    try {
      return [JSON.parse(trimmed) as unknown]
    } catch {
      return null
    }
  }
  const events: unknown[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload.startsWith('{')) continue
    try {
      events.push(JSON.parse(payload))
    } catch {
      // a partial or non-JSON event; the rest of the stream may still be read
    }
  }
  return events
}

export type UnmeasuredReason = 'no usage reported' | 'cut off' | 'not readable'

export interface MeasuredAnswer {
  usage: Usage
  /** The model the answer names. */
  model?: string
  /** The service tier that answered, when it is not the standard one. */
  tier?: string
  /** What the answer says it cost, in US dollars. */
  costUsd?: number
}

export type AnswerReading = MeasuredAnswer | { unmeasured: UnmeasuredReason }

// What the usage blocks of an answer have said so far, under the provider's
// own split: some count the cached tokens in the prompt, some beside it.
// Later events win count by count, and a count an event leaves out or sends
// as null keeps its value: Anthropic sends input and cache counts in
// message_start and the final output in the last message_delta.
interface Counts {
  /** Every input token, cached or not. */
  prompt?: number | undefined
  /** The input tokens that were neither read from nor written to a cache. */
  uncached?: number | undefined
  cacheRead?: number | undefined
  cacheWrite?: number | undefined
  cacheWriteLong?: number | undefined
  toolPrompt?: number | undefined
  output?: number | undefined
  thoughts?: number | undefined
  /** Prompt and output together: some providers report reasoning only here. */
  total?: number | undefined
}

/** The counts of a usage block, by the shapes in the order they are told apart. */
function usageCounts(u: Obj): Counts {
  if ('prompt_tokens' in u) {
    const details = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : {}
    return {
      prompt: count(u.prompt_tokens), cacheRead: count(details.cached_tokens), cacheWrite: count(details.cache_write_tokens),
      output: count(u.completion_tokens), total: count(u.total_tokens),
    }
  }
  if (isObj(u.input_tokens_details)) {
    const details = u.input_tokens_details
    const written = isObj(details.cache_write_tokens_details) ? details.cache_write_tokens_details : {}
    return {
      prompt: count(u.input_tokens), cacheRead: count(details.cached_tokens), cacheWrite: count(details.cache_write_tokens),
      cacheWriteLong: count(written.ttl_12h_tokens), output: count(u.output_tokens),
    }
  }
  if (isObj(u.billed_units)) {
    return { prompt: count(u.billed_units.input_tokens), cacheRead: count(u.cached_tokens), output: count(u.billed_units.output_tokens) }
  }
  if ('inputTokens' in u || 'outputTokens' in u) {
    const details: unknown[] = Array.isArray(u.cacheDetails) ? u.cacheDetails : []
    const hour = details.find((d): d is Obj => isObj(d) && d.ttl === '1h')
    return {
      uncached: count(u.inputTokens), cacheRead: count(u.cacheReadInputTokens), cacheWrite: count(u.cacheWriteInputTokens),
      cacheWriteLong: count(hour?.inputTokens), output: count(u.outputTokens),
    }
  }
  const written = isObj(u.cache_creation) ? u.cache_creation : {}
  return {
    uncached: count(u.input_tokens), cacheRead: count(u.cache_read_input_tokens), cacheWrite: count(u.cache_creation_input_tokens),
    cacheWriteLong: count(written.ephemeral_1h_input_tokens), output: count(u.output_tokens),
  }
}

/** The counts Titan and Llama put on the answer itself (Bedrock's invoke). */
function bareCounts(data: Obj): Counts {
  if ('inputTextTokenCount' in data) {
    const results: unknown[] | undefined = Array.isArray(data.results) ? data.results : undefined
    return {
      uncached: count(data.inputTextTokenCount),
      output: results
        ? results.reduce<number>((sum, r) => sum + ((isObj(r) ? count(r.tokenCount) : 0) ?? 0), 0)
        : count(data.totalOutputTextTokenCount),
    }
  }
  if ('generation_token_count' in data) return { uncached: count(data.prompt_token_count), output: count(data.generation_token_count) }
  return {}
}

function geminiCounts(m: Obj): Counts {
  return {
    prompt: count(m.promptTokenCount), cacheRead: count(m.cachedContentTokenCount), toolPrompt: count(m.toolUsePromptTokenCount),
    output: count(m.candidatesTokenCount), thoughts: count(m.thoughtsTokenCount),
  }
}

function toUsage(c: Counts): Usage {
  const cacheReadTokens = c.cacheRead ?? 0
  const cacheWriteTokens = c.cacheWrite ?? 0
  const uncached = c.uncached ?? Math.max(0, (c.prompt ?? 0) - cacheReadTokens - cacheWriteTokens)
  const long = Math.min(c.cacheWriteLong ?? 0, cacheWriteTokens)
  return {
    inputTokens: uncached + (c.toolPrompt ?? 0),
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens: Math.max((c.output ?? 0) + (c.thoughts ?? 0), (c.total ?? 0) - (c.prompt ?? 0)),
    ...(long > 0 ? { cacheWrite1hTokens: long } : {}),
  }
}

const STANDARD_TIERS = new Set(['default', 'auto', 'standard', 'on_demand'])

/** A service tier as a price entry names it: '' for the standard one. */
function tierName(value: string): string {
  const tier = value.toLowerCase()
  if (STANDARD_TIERS.has(tier) || tier.endsWith('unspecified')) return ''
  return tier === 'on_demand_priority' || tier === 'on_demand_flex' ? tier.slice('on_demand_'.length) : tier
}

/** Reads the events of one answer in order, then says what they added up to. */
class AnswerReader {
  private readonly counts: Counts = {}
  private model: string | undefined
  // By field, in the order a tier of several parts is written.
  private readonly tiers: Record<'service' | 'traffic' | 'speed' | 'geo', string> = { service: '', traffic: '', speed: '', geo: '' }
  private costUsd: number | undefined
  private failed = false
  // An Anthropic stream has begun, and no message_delta has said how it ended.
  private open = false

  constructor(headers: ResponseHeaders) {
    this.tier('service', headers['x-amzn-bedrock-service-tier'])
  }

  read(data: unknown): void {
    if (!isObj(data)) return
    // Where a provider wraps its answer: Anthropic's message_start in
    // message, the Responses API, Cloud Code and Cohere v1 in response.
    const message = isObj(data.message) ? data.message : {}
    const response = isObj(data.response) ? data.response : {}
    if (data.type === 'error' || (data.error !== undefined && data.error !== null)) this.failed = true
    if (data.type === 'message_start') this.open = true
    this.model ??= str(data.model) ?? str(data.modelVersion) ?? str(message.model) ?? str(response.model) ?? str(response.modelVersion)
    this.tier('service', data.service_tier ?? response.service_tier ?? (isObj(data.serviceTier) ? data.serviceTier.type : undefined))

    const usage = [
      data.usage, message.usage, response.usage,
      isObj(data.x_groq) ? data.x_groq.usage : undefined,
      // Cohere's message-end, and Nova's last chunk under Bedrock's invoke.
      isObj(data.delta) ? data.delta.usage : undefined,
      isObj(data.metadata) ? data.metadata.usage : undefined,
      data.meta, response.meta,
    ].find(isObj)
    if (usage) {
      this.add(usageCounts(usage))
      this.billing(usage)
      if (data.type === 'message_delta') this.open = false
    }
    const gemini = [data.usageMetadata, response.usageMetadata].find(isObj)
    if (gemini) {
      this.add(geminiCounts(gemini))
      this.tier('service', gemini.serviceTier)
      this.tier('traffic', gemini.trafficType)
    }
    this.add(bareCounts(data))
  }

  result(streamFailed: boolean, stream: boolean): AnswerReading {
    if (this.open) return { unmeasured: 'cut off' }
    if (Object.keys(this.counts).length === 0) {
      return { unmeasured: streamFailed || (stream && this.failed) ? 'cut off' : 'no usage reported' }
    }
    const { service, traffic, speed, geo } = this.tiers
    const tier = [...new Set([service, traffic, speed, geo])].filter(Boolean).join('+')
    return {
      usage: toUsage(this.counts),
      ...(this.model === undefined ? {} : { model: this.model }),
      ...(tier ? { tier } : {}),
      ...(this.costUsd === undefined ? {} : { costUsd: this.costUsd }),
    }
  }

  private add(next: Counts): void {
    for (const [key, value] of Object.entries(next) as Array<[keyof Counts, number | undefined]>) {
      if (value !== undefined) this.counts[key] = value
    }
  }

  private billing(usage: Obj): void {
    this.tier('service', usage.service_tier)
    this.tier('speed', usage.speed)
    const geo = str(usage.inference_geo)
    if (geo) this.tiers.geo = geo === 'us' ? 'us' : ''
    const ticks = count(usage.cost_in_usd_ticks)
    this.costUsd = count(isObj(usage.cost) ? usage.cost.total_cost : usage.cost) ?? (ticks === undefined ? this.costUsd : ticks / 1e10)
  }

  private tier(field: 'service' | 'traffic' | 'speed', value: unknown): void {
    const name = str(value)
    if (name) this.tiers[field] = tierName(name)
  }
}

interface AnswerEvents {
  events: unknown[]
  stream: boolean
  /** An event stream said that it failed. */
  failed: boolean
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// Each event that does not parse costs an exception, and the provider decides
// how many an answer has: 1 MB of them took over a second.
const MAX_BROKEN = 100

/** Parses the JSON objects of a stream until MAX_BROKEN have not parsed. */
class ObjectParser {
  private broken = 0

  get gaveUp(): boolean {
    return this.broken >= MAX_BROKEN
  }

  parse(text: string): unknown {
    if (this.gaveUp || !text.trimStart().startsWith('{')) return undefined
    const data = tryJson(text)
    if (data === undefined) this.broken++
    return data
  }
}

// Bedrock's streams. Under invoke, each frame holds a base64 JSON object.
function awsEvents(body: Buffer): AnswerEvents {
  let failed = false
  const parser = new ObjectParser()
  const events = new EventStreamDecoder().push(body).map(({ headers, payload }) => {
    if (headers[':message-type'] === 'exception' || headers[':message-type'] === 'error') failed = true
    const data = parser.parse(payload.toString('utf8'))
    return isObj(data) && typeof data.bytes === 'string' ? parser.parse(Buffer.from(data.bytes, 'base64').toString('utf8')) : data
  })
  return { events, stream: true, failed }
}

// The object a line of a stream holds, after "data:" or by itself. Written to
// skip every other line without cutting it out: an answer may have a million.
const DATA_OBJECT = /(?<![^\n])data:[ \t]*(\{[^\n]*)/g
const LINE_OBJECT = /(?<![^\n])(\{[^\n]*)/g

function lineEvents(text: string, pattern: RegExp): AnswerEvents {
  const events: unknown[] = []
  const parser = new ObjectParser()
  for (const [, object] of text.matchAll(pattern)) {
    if (parser.gaveUp) break
    events.push(parser.parse(object!))
  }
  return { events, stream: true, failed: false }
}

// Null when the text is neither JSON, one JSON object per line, nor
// server-sent events.
function textEvents(text: string): AnswerEvents | null {
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const whole = tryJson(trimmed)
    // Gemini streams a JSON array when it is not asked for server-sent events.
    if (whole !== undefined) return { events: Array.isArray(whole) ? whole : [whole], stream: Array.isArray(whole), failed: false }
    const first = trimmed.slice(0, trimmed.indexOf('\n') + 1)
    return trimmed.startsWith('{') && isObj(tryJson(first)) ? lineEvents(trimmed, LINE_OBJECT) : null
  }
  return /(?<![^\n])data:/.test(text) ? lineEvents(text, DATA_OBJECT) : null
}

/**
 * What a provider's answer reports: its usage, and with it the model, the
 * service tier and the cost when it states them; or why there is no usage to
 * read. Knows every format in
 * specs/001-provider-usage-cost/contracts/usage-formats.md.
 */
export function readAnswer(body: Buffer, headers: ResponseHeaders, maxDecoded = MAX_DECODED): AnswerReading {
  let answer: AnswerEvents | null
  try {
    const decoded = decodeContentEncoding(body, String(headers['content-encoding'] ?? ''), maxDecoded)
    answer = String(headers['content-type'] ?? '').includes('application/vnd.amazon.eventstream')
      ? awsEvents(decoded)
      : textEvents(decoded.toString('utf8'))
  } catch {
    answer = null
  }
  if (!answer) return { unmeasured: 'not readable' }
  const reader = new AnswerReader(headers)
  for (const event of answer.events) reader.read(event)
  return reader.result(answer.failed, answer.stream)
}

/** The usage of an answer (`readAnswer`), or null when it has none that can be read. */
export function parseUsage(body: Buffer, headers: ResponseHeaders, maxDecoded = MAX_DECODED): Usage | null {
  const reading = readAnswer(body, headers, maxDecoded)
  return 'usage' in reading ? reading.usage : null
}

import { Transform, type TransformCallback } from 'node:stream'
import { canonicalPath } from '../detection/canonicalPath.js'
import { getParser } from '../detection/parsers.js'
import { createLogger } from '../logger.js'
import type { ResponseGuard, ResponseScope } from './responseGuard.js'

const log = createLogger('batch-results')

/** The path that serves the results of an Anthropic message batch, a JSON Lines file (#1081). */
export function isBatchResultsPath(path: string): boolean {
  return /^\/v1\/messages\/batches\/[^/]+\/results$/.test(canonicalPath(path))
}

/** Headers that ask for a part of the file. Dropped where it is read, so the answer is whole. */
export const BATCH_RANGE_HEADERS: ReadonlySet<string> = new Set(['range', 'if-range'])

/** A line's result when its answer is withheld: the shape of one the provider could not produce. */
function withheldLine(customId: unknown, reason: string): string {
  return JSON.stringify({
    custom_id: customId,
    result: {
      type: 'errored',
      // Not api_error: clients send such a request again, and pay for the same answer.
      error: { type: 'error', request_id: null, error: { type: 'invalid_request_error', message: `llm-fw withheld this result: ${reason}` } },
    },
  })
}

/**
 * The results file of a message batch on its way to the client, for the proxy
 * and the gateway. Each line holds the answer to one request, and goes through
 * the gates a JSON answer goes through. Block mode acts on the line: a file
 * holds up to 100,000 answers, and one bad one is no reason to lose the rest.
 * Lines are read one at a time as they stream, and an untouched line keeps its
 * bytes. A line over `maxLine` bytes passes unread, as an answer that size does.
 */
export class BatchResultsGuard extends Transform {
  private readonly parser = getParser('/v1/messages')
  private pending: Buffer[] = []
  private pendingBytes = 0
  /** Inside a line too long to read, up to its line break. */
  private skipping = false

  constructor(
    private readonly guard: ResponseGuard,
    private readonly scope: ResponseScope,
    private readonly mcpActive: boolean,
    private readonly maxLine: number,
  ) {
    super()
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.split(chunk).then(() => done(), done)
  }

  override _flush(done: TransformCallback): void {
    this.endLine().then(() => done(), done)
  }

  private async split(chunk: Buffer): Promise<void> {
    let start = 0
    for (let at = chunk.indexOf(0x0a); at !== -1; at = chunk.indexOf(0x0a, start)) {
      this.add(chunk.subarray(start, at + 1))
      await this.endLine()
      start = at + 1
    }
    this.add(chunk.subarray(start))
  }

  private add(part: Buffer): void {
    if (part.length === 0) return
    if (this.skipping) { this.push(part); return }
    this.pending.push(part)
    this.pendingBytes += part.length
    if (this.pendingBytes <= this.maxLine) return
    this.guard.emitMcp('passed', `Batch result too large to inspect (over ${this.maxLine}B)`, '', this.scope)
    this.push(Buffer.concat(this.pending))
    this.pending = []
    this.pendingBytes = 0
    this.skipping = true
  }

  private async endLine(): Promise<void> {
    this.skipping = false
    if (this.pendingBytes === 0) return
    const line = Buffer.concat(this.pending)
    this.pending = []
    this.pendingBytes = 0
    const text = line.toString('utf8')
    const rewritten = await this.inspect(text)
    this.push(rewritten === null ? line : `${rewritten}${/\r?\n$/.exec(text)?.[0] ?? ''}`)
  }

  /** The line to send instead of `text`, or null to send it as it came. */
  private async inspect(text: string): Promise<string | null> {
    let entry: { custom_id?: unknown; result?: { message?: unknown } } | null
    try { entry = JSON.parse(text) as typeof entry } catch { return null }
    const message = entry?.result?.message
    if (!entry?.result || !message || typeof message !== 'object') return null
    try {
      const body = JSON.stringify(message)
      const out = await this.guard.inspectJson(body, this.scope, this.parser, this.mcpActive)
      if ('withheld' in out) return withheldLine(entry.custom_id, out.withheld.error)
      if (out.body === body) return null
      entry.result.message = JSON.parse(out.body)
      return JSON.stringify(entry)
    } catch (err) {
      log.error(`could not inspect a batch result from ${this.scope.target}: ${(err as Error)?.message ?? String(err)}`)
      return this.scope.observing ? null : withheldLine(entry.custom_id, 'it could not be inspected')
    }
  }
}

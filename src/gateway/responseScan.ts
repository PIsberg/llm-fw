import type http from 'node:http'
import { PassThrough, type Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { PayloadParser } from '../types.js'
import { CohereParser } from '../detection/parsers.js'
import type { ResponseGuard, ResponseScope } from '../proxy/responseGuard.js'
import { ExfilStreamHold } from '../proxy/streamExfil.js'
import { streamErrorEvent } from '../proxy/streamError.js'
import { decodeContentEncoding } from '../proxy/contentEncoding.js'
import { BatchResultsGuard, isBatchResultsPath } from '../proxy/batchResults.js'
import { EventStreamReader, eventStreamException, eventStreamKind, type EventStreamKind } from '../proxy/eventStreamText.js'
import { EventStreamForward } from '../proxy/eventStreamForward.js'
import { extractToolCallsFromSse } from '../detection/toolUseScan.js'
import { CanaryWatch, CANARY_CUT } from '../proxy/canary.js'
import { createLogger } from '../logger.js'

const log = createLogger('gateway')

const EXFIL_CUT = 'llm-fw cut this response: it carried a URL to an exfil destination (responseScan block mode)'

/** What one response is inspected with, fixed when its request was screened. */
export interface GatewayResponseInspection {
  guard: ResponseGuard
  scope: ResponseScope
  parser: PayloadParser | null
  /** The MCP gate reads the response's tool calls. */
  mcpActive: boolean
  /** responseScan block mode, not observing: a stream is held at markup and cut at an exfil URL. */
  holdExfil: boolean
  /** The most of a JSON body buffered, or of a stream kept for the end-of-stream scans. */
  maxBytes: number
  /** The most a compressed body may expand to. */
  decodeCap: number
  /**
   * The system-prompt canary added to this request, when one was. JSON and SSE
   * answers are watched by guardCanary; a Bedrock event stream is watched here,
   * frame by frame, as the proxy does (#906). `onLeak` records the leak and
   * returns true when the stream is to be cut.
   */
  canary: { token: string; onLeak: () => boolean } | null
}

type Headers = Record<string, string | string[]>

function headersOf(source: http.IncomingHttpHeaders, dropEncoding: boolean): Headers {
  const h: Headers = {}
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || name === 'content-length' || name === 'transfer-encoding') continue
    if (dropEncoding && name === 'content-encoding') continue
    h[name] = value
  }
  return h
}

/** The response as the deliverers read it: a body stream, the status, the provider's headers. */
interface Answer {
  body: Readable
  status: number
  headers: http.IncomingHttpHeaders
}

/**
 * The gateway's response-side gates (#875, #973), the proxy's own
 * (ResponseGuard, EventStreamForward), chosen by the answer's type as the
 * proxy chooses them:
 *
 * - JSON: buffered, decoded and passed through the MCP gate, the exfil scan,
 *   the tool-call argument scan and the harm scan before a byte is sent, so
 *   block mode can rewrite or withhold it.
 * - SSE, and Cohere v1's newline-delimited JSON stream (#881): through the MCP
 *   gate as it arrives; an SSE stream is held at markup and cut at an exfil URL
 *   in block mode; the audit-only scans run when it ends.
 * - Bedrock's binary event stream (`converse-stream`,
 *   `invoke-with-response-stream`): whole frames, through the MCP gate and the
 *   frame hold, ended with an exception frame when cut.
 * - The results file of a message batch (#1081): line by line, whatever its
 *   Content-Type; block mode acts on the line.
 * - No Content-Type on an LLM path: SSE when the body opens with an SSE field,
 *   JSON when with `{` or `[`, else as it came (the proxy's sniff).
 *
 * Returns a promise that settles once the response is written when it took the
 * response over (rejected when that failed, for the caller to end it), or null
 * to leave it to be piped as before: a compressed stream (the gateway asked
 * for none), anything else.
 */
export function inspectUpstreamResponse(upRes: http.IncomingMessage, res: http.ServerResponse, ins: GatewayResponseInspection): Promise<void> | null {
  const ctype = String(upRes.headers['content-type'] ?? '').toLowerCase()
  const cenc = String(upRes.headers['content-encoding'] ?? '').toLowerCase().trim()
  const compressed = cenc !== '' && cenc !== 'identity'
  const answer: Answer = { body: upRes, status: upRes.statusCode ?? 502, headers: upRes.headers }
  // Typed SSE and JSON are watched for the canary by guardCanary, which picks
  // its mode from the Content-Type; a sniffed answer has none, so it is
  // watched here (security review of #973).
  if (!compressed && answer.status === 200 && isBatchResultsPath(ins.scope.path)) return deliverBatchResults(answer, res, ins)
  if (ctype.includes('application/json')) return deliverJson(answer, res, ins, cenc, false)
  if (compressed) return null
  if (ctype.includes('text/event-stream')) return deliverSse(answer, res, ins, false, false)
  const esKind = ctype.includes('application/vnd.amazon.eventstream') ? eventStreamKind(ins.scope.path) : null
  if (esKind) return deliverEventStream(answer, res, ins, esKind)
  if (ins.parser instanceof CohereParser && /stream\+json|ndjson/.test(ctype)) return deliverSse(answer, res, ins, true, false)
  if (ctype === '' && ins.parser) return sniff(answer, res, ins)
  return null
}

/**
 * Stream handlers whose error rejects the promise the gateway waits on, which
 * then fails this response and nothing else. Thrown from a `data` or `end`
 * listener it would be an uncaught exception, on which `start` ends the
 * process, and every other client's request with it. After one error nothing
 * more is handled: a gate that failed halfway must not forward the rest.
 */
function containment(reject: (err: unknown) => void): <A extends unknown[]>(handle: (...args: A) => void) => (...args: A) => void {
  let failed = false
  return handle => (...args) => {
    if (failed) return
    try {
      handle(...args)
    } catch (err) {
      failed = true
      reject(err)
    }
  }
}

/** Records a canary leak once; true when the answer is to be withheld or cut. */
function leakOnce(ins: GatewayResponseInspection): () => boolean {
  let leaked = false
  return () => {
    if (leaked || !ins.canary) return false
    leaked = true
    return ins.canary.onLeak()
  }
}

const CANARY_WITHHELD = JSON.stringify({ error: 'llm-fw withheld this response: the model repeated its system prompt (canary)' })

/** `watchCanary`: check the body for the canary, for an answer guardCanary cannot see. */
function deliverJson(answer: Answer, res: http.ServerResponse, ins: GatewayResponseInspection, cenc: string, watchCanary: boolean): Promise<void> {
  const { body, status } = answer
  return new Promise<void>((resolve, reject) => {
    const contained = containment(reject)
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    body.on('data', contained((chunk: Buffer) => {
      if (overflow) return
      size += chunk.length
      if (size <= ins.maxBytes) { chunks.push(chunk); return }
      // Past the cap: forwarded uninspected, as the proxy does, still encoded.
      overflow = true
      log.warn(`response from ${ins.scope.target}${ins.scope.path} is over ${ins.maxBytes} bytes: forwarded uninspected`)
      res.writeHead(status, headersOf(answer.headers, false))
      for (const b of chunks) res.write(b)
      res.write(chunk)
      chunks.length = 0
      body.pipe(res)
    }))
    body.on('end', contained(() => {
      if (overflow) { resolve(); return }
      const raw = Buffer.concat(chunks)
      let text: string
      try {
        text = decodeContentEncoding(raw, cenc, ins.decodeCap).toString('utf8')
      } catch (err) {
        // Corrupt, truncated or expanding past the cap: forwarded as it came.
        log.warn(`could not decompress ${cenc} response from ${ins.scope.target}${ins.scope.path}: ${(err as Error)?.message ?? String(err)}`)
        res.writeHead(status, headersOf(answer.headers, false))
        res.end(raw)
        resolve()
        return
      }
      if (watchCanary && ins.canary && text.includes(ins.canary.token) && leakOnce(ins)()) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(CANARY_WITHHELD)
        resolve()
        return
      }
      ins.guard.deliverInspectedJson(text, status, headersOf(answer.headers, true), ins.scope, res, ins.parser, ins.mcpActive).then(() => resolve(), reject)
    }))
    body.on('error', () => {
      if (!res.writableEnded) res.destroy()
      resolve()
    })
  })
}

function deliverBatchResults(answer: Answer, res: http.ServerResponse, ins: GatewayResponseInspection): Promise<void> {
  const { body } = answer
  return new Promise<void>((resolve, reject) => {
    res.writeHead(answer.status, headersOf(answer.headers, true))
    const lines = new BatchResultsGuard(ins.guard, ins.scope, ins.mcpActive, ins.maxBytes)
    lines.on('error', reject)
    lines.on('end', () => resolve())
    body.on('error', () => {
      if (!res.writableEnded) res.destroy()
      resolve()
    })
    body.pipe(lines).pipe(res)
  })
}

/** The scans that can only report, over a stream already forwarded. */
async function auditStream(ins: GatewayResponseInspection, sseText: string): Promise<void> {
  ins.guard.auditSseExfil(sseText, ins.scope)
  ins.guard.runToolUseScan(extractToolCallsFromSse(sseText), ins.scope, false)
  await ins.guard.runResponseHarmScan(sseText, ins.scope, false)
}

/** Run the end-of-stream audit, then end the response. */
function endAfterAudit(ins: GatewayResponseInspection, sseText: string, res: http.ServerResponse, resolve: () => void): void {
  auditStream(ins, sseText).then(() => { res.end(); resolve() }, (err: unknown) => {
    log.error(`response scan failed for ${ins.scope.target}${ins.scope.path}: ${(err as Error)?.message ?? String(err)}`)
    res.end()
    resolve()
  })
}

/**
 * `lineStream`: Cohere v1's newline-delimited JSON, read by its MCP gate only,
 * as on the proxy. `watchCanary`: watch for the canary, for a stream
 * guardCanary cannot see.
 */
function deliverSse(answer: Answer, res: http.ServerResponse, ins: GatewayResponseInspection, lineStream: boolean, watchCanary: boolean): Promise<void> {
  const { body } = answer
  return new Promise<void>((resolve, reject) => {
    const contained = containment(reject)
    const { guard, scope } = ins
    const gate = ins.mcpActive && ins.parser ? guard.openSseGate(ins.parser, scope) : null
    const hold = ins.holdExfil && !lineStream ? new ExfilStreamHold(text => guard.runResponseExfilScan(text, scope, true) !== null) : null
    const decoder = new StringDecoder('utf8')
    const watch = watchCanary && ins.canary ? new CanaryWatch(ins.canary.token) : null
    const leak = leakOnce(ins)
    let sseText = ''
    let cut = false
    let atEventBoundary = true
    res.writeHead(answer.status, headersOf(answer.headers, true))

    const forward = (text: string): void => {
      if (!text) return
      atEventBoundary = /\n\r?\n$/.test(text)
      if (gate) guard.gateSse(gate, text, res, scope)
      else res.write(text)
    }
    // Nothing of the event that completed the URL is written. The stream ends
    // with the provider's error event, so the client reports it rather than
    // retrying (#573); mid-event, the connection is reset instead. Closing the
    // client's response closes the upstream (forward()'s close handler).
    const cutStream = (message = EXFIL_CUT): void => {
      cut = true
      const ending = atEventBoundary ? streamErrorEvent(scope.path, message) : null
      if (ending) res.end(ending)
      else res.destroy()
      resolve()
    }
    const feed = (text: string): void => {
      if (cut || !text) return
      // Nothing of the chunk that completes the token is written (#539).
      if (watch?.push(text) && leak()) { cutStream(CANARY_CUT); return }
      if (sseText.length < ins.maxBytes) sseText += text
      const out = hold ? hold.push(text) : text
      if (out === null) { cutStream(); return }
      forward(out)
    }

    body.on('data', contained((chunk: Buffer) => feed(decoder.write(chunk))))
    body.on('end', contained(() => {
      if (cut) return
      feed(decoder.end())
      if (cut) return
      // A last event no blank line closed (#859): its text was forwarded, so
      // atEventBoundary is false and the connection is reset.
      if (watch?.flush() && leak()) { cutStream(CANARY_CUT); return }
      if (hold) {
        const rest = hold.end()
        if (rest === null) { cutStream(); return }
        forward(rest)
      }
      // finish(), not flush(): a call held to the end is decided here (#954).
      if (gate) {
        const tail = gate.finish()
        guard.reportGateDecisions(tail.decisions, tail.forward, scope)
        if (tail.forward) res.write(tail.forward)
      }
      endAfterAudit(ins, sseText, res, resolve)
    }))
    // What reached the client still gets its audit.
    body.on('error', () => {
      if (!cut) void auditStream(ins, sseText).catch(() => undefined)
      if (!res.writableEnded) res.destroy()
      resolve()
    })
  })
}

function deliverEventStream(answer: Answer, res: http.ServerResponse, ins: GatewayResponseInspection, kind: EventStreamKind): Promise<void> {
  const { body } = answer
  return new Promise<void>((resolve, reject) => {
    const contained = containment(reject)
    const { guard, scope } = ins
    let sseText = ''
    let cut = false
    const watch = ins.canary ? new CanaryWatch(ins.canary.token) : null
    // Recorded once; true when the stream is to be cut before this frame.
    const leak = leakOnce(ins)
    const forward = new EventStreamForward({
      reader: new EventStreamReader(kind),
      gate: ins.mcpActive ? guard.openEventStreamGate(scope) : null,
      hold: ins.holdExfil ? new ExfilStreamHold(text => guard.runResponseExfilScan(text, scope, true) !== null) : null,
      write: (b) => { res.write(b) },
      report: (decisions) => guard.reportGateDecisions(decisions, '', scope),
      onText: (text) => {
        if (sseText.length < ins.maxBytes) sseText += text
        return watch !== null && watch.push(text) && leak()
      },
    })
    res.writeHead(answer.status, headersOf(answer.headers, true))
    // An event stream ends on a frame boundary with an exception frame its SDK
    // reports (#906).
    const cutStream = (message: string): void => {
      cut = true
      res.end(eventStreamException(message))
      resolve()
    }
    body.on('data', contained((chunk: Buffer) => {
      if (cut) return
      const stop = forward.push(chunk)
      if (!stop) return
      if (stop.kind === 'canary') {
        cutStream(CANARY_CUT)
      } else if (stop.kind === 'unreadable') {
        log.warn(`unreadable Bedrock event stream from ${scope.target}${scope.path}: ${stop.error}`)
        cutStream(`llm-fw cut this response: the event stream could not be read (${stop.error})`)
      } else {
        cutStream(EXFIL_CUT)
      }
    }))
    body.on('end', contained(() => {
      if (cut) return
      if (watch?.flush() && leak()) { cutStream(CANARY_CUT); return }
      if (forward.finish()) { cutStream(EXFIL_CUT); return }
      endAfterAudit(ins, sseText, res, resolve)
    }))
    body.on('error', () => {
      if (!cut) void auditStream(ins, sseText).catch(() => undefined)
      if (!res.writableEnded) res.destroy()
      resolve()
    })
  })
}

/**
 * An untyped answer on an LLM path, classified by its first bytes (past
 * leading whitespace, up to 256), as the proxy does: ChatGPT's
 * /backend-api/codex/responses streams with no Content-Type.
 */
function sniff(answer: Answer, res: http.ServerResponse, ins: GatewayResponseInspection): Promise<void> {
  const upRes = answer.body
  return new Promise<void>((resolve, reject) => {
    const contained = containment(reject)
    let buf: Buffer = Buffer.alloc(0)
    const decide = (ended: boolean): void => {
      upRes.off('data', onData)
      upRes.off('end', onEnd)
      const head = buf.subarray(0, 256).toString('latin1').trimStart()
      const mode = /^(?:event|data|id|retry)?:/.test(head) ? 'sse' : /^[{[]/.test(head) ? 'json' : 'pass'
      if (mode === 'pass') {
        res.writeHead(answer.status, headersOf(answer.headers, false))
        if (ended) { res.end(buf); resolve(); return }
        res.write(buf)
        upRes.on('end', () => resolve())
        upRes.pipe(res)
        return
      }
      // The bytes read so far, then the rest, as one body.
      const rest = new PassThrough()
      // Heard even when the deliverer fails before it listens: an 'error'
      // nobody listens for is thrown.
      rest.on('error', () => undefined)
      rest.write(buf)
      if (ended) rest.end()
      else upRes.pipe(rest)
      upRes.on('error', (err) => rest.destroy(err))
      const next = { ...answer, body: rest }
      void (mode === 'json' ? deliverJson(next, res, ins, '', true) : deliverSse(next, res, ins, false, true)).then(resolve, reject)
    }
    const onData = contained((chunk: Buffer): void => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      const head = buf.subarray(0, 256).toString('latin1').trimStart()
      if (head === '' && buf.length < 256) return
      decide(false)
    })
    const onEnd = contained((): void => decide(true))
    upRes.on('data', onData)
    upRes.on('end', onEnd)
    upRes.on('error', () => {
      if (!res.writableEnded) res.destroy()
      resolve()
    })
  })
}

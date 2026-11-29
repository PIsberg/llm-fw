import type http from 'node:http'
import { StringDecoder } from 'node:string_decoder'
import type { PayloadParser } from '../types.js'
import type { ResponseGuard, ResponseScope } from '../proxy/responseGuard.js'
import { ExfilStreamHold } from '../proxy/streamExfil.js'
import { streamErrorEvent } from '../proxy/streamError.js'
import { decodeContentEncoding } from '../proxy/contentEncoding.js'
import { extractToolCallsFromSse } from '../detection/toolUseScan.js'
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
}

type Headers = Record<string, string | string[]>

function headersOf(upRes: http.IncomingMessage, dropEncoding: boolean): Headers {
  const h: Headers = {}
  for (const [name, value] of Object.entries(upRes.headers)) {
    if (value === undefined || name === 'content-length' || name === 'transfer-encoding') continue
    if (dropEncoding && name === 'content-encoding') continue
    h[name] = value
  }
  return h
}

/**
 * The gateway's response-side gates (#875), the proxy's own (ResponseGuard):
 * a JSON answer is buffered, decoded and passed through the MCP gate, the exfil
 * scan, the tool-call argument scan and the harm scan before a byte is sent,
 * so block mode can rewrite or withhold it; an uncompressed SSE stream goes
 * through the MCP gate as it arrives, is held at markup and cut at an exfil
 * URL in block mode, and gets the audit-only scans when it ends.
 *
 * Returns a promise that settles once the response is written when it took the
 * response over, or null to leave it to be piped as before: a compressed
 * stream, Bedrock's binary event stream, Cohere's line stream, anything else.
 */
export function inspectUpstreamResponse(upRes: http.IncomingMessage, res: http.ServerResponse, ins: GatewayResponseInspection): Promise<void> | null {
  const ctype = String(upRes.headers['content-type'] ?? '').toLowerCase()
  const cenc = String(upRes.headers['content-encoding'] ?? '').toLowerCase().trim()
  const compressed = cenc !== '' && cenc !== 'identity'
  const status = upRes.statusCode ?? 502
  if (ctype.includes('application/json')) return deliverJson(upRes, res, ins, status, cenc)
  if (ctype.includes('text/event-stream') && !compressed) return deliverSse(upRes, res, ins, status)
  return null
}

function deliverJson(upRes: http.IncomingMessage, res: http.ServerResponse, ins: GatewayResponseInspection, status: number, cenc: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    upRes.on('data', (chunk: Buffer) => {
      if (overflow) return
      size += chunk.length
      if (size <= ins.maxBytes) { chunks.push(chunk); return }
      // Past the cap: forwarded uninspected, as the proxy does, still encoded.
      overflow = true
      log.warn(`response from ${ins.scope.target}${ins.scope.path} is over ${ins.maxBytes} bytes: forwarded uninspected`)
      res.writeHead(status, headersOf(upRes, false))
      for (const b of chunks) res.write(b)
      res.write(chunk)
      chunks.length = 0
      upRes.pipe(res)
    })
    upRes.on('end', () => {
      if (overflow) { resolve(); return }
      const raw = Buffer.concat(chunks)
      let text: string
      try {
        text = decodeContentEncoding(raw, cenc, ins.decodeCap).toString('utf8')
      } catch (err) {
        // Corrupt, truncated or expanding past the cap: forwarded as it came.
        log.warn(`could not decompress ${cenc} response from ${ins.scope.target}${ins.scope.path}: ${(err as Error)?.message ?? String(err)}`)
        res.writeHead(status, headersOf(upRes, false))
        res.end(raw)
        resolve()
        return
      }
      ins.guard.deliverInspectedJson(text, status, headersOf(upRes, true), ins.scope, res, ins.parser, ins.mcpActive).then(
        () => resolve(),
        (err: unknown) => {
          log.error(`response inspection failed for ${ins.scope.target}${ins.scope.path}: ${(err as Error)?.message ?? String(err)}`)
          if (res.headersSent) res.destroy()
          else { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'response inspection failed' })) }
          resolve()
        },
      )
    })
    upRes.on('error', () => {
      if (!res.writableEnded) res.destroy()
      resolve()
    })
  })
}

function deliverSse(upRes: http.IncomingMessage, res: http.ServerResponse, ins: GatewayResponseInspection, status: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const { guard, scope } = ins
    const gate = ins.mcpActive && ins.parser ? guard.openSseGate(ins.parser, scope) : null
    const hold = ins.holdExfil ? new ExfilStreamHold(text => guard.runResponseExfilScan(text, scope, true) !== null) : null
    const decoder = new StringDecoder('utf8')
    let sseText = ''
    let cut = false
    let atEventBoundary = true
    res.writeHead(status, headersOf(upRes, true))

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
    const cutStream = (): void => {
      cut = true
      const ending = atEventBoundary ? streamErrorEvent(scope.path, EXFIL_CUT) : null
      if (ending) res.end(ending)
      else res.destroy()
      resolve()
    }
    const feed = (text: string): void => {
      if (cut || !text) return
      if (sseText.length < ins.maxBytes) sseText += text
      const out = hold ? hold.push(text) : text
      if (out === null) { cutStream(); return }
      forward(out)
    }
    // Already forwarded, so these only report.
    const audit = async (): Promise<void> => {
      guard.auditSseExfil(sseText, scope)
      guard.runToolUseScan(extractToolCallsFromSse(sseText), scope, false)
      await guard.runResponseHarmScan(sseText, scope, false)
    }

    upRes.on('data', (chunk: Buffer) => feed(decoder.write(chunk)))
    upRes.on('end', () => {
      if (cut) return
      feed(decoder.end())
      if (cut) return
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
      audit().then(() => { res.end(); resolve() }, (err: unknown) => {
        log.error(`response scan failed for ${scope.target}${scope.path}: ${(err as Error)?.message ?? String(err)}`)
        res.end()
        resolve()
      })
    })
    // What reached the client still gets its audit.
    upRes.on('error', () => {
      if (!cut) void audit().catch(() => undefined)
      if (!res.writableEnded) res.destroy()
      resolve()
    })
  })
}

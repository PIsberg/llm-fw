import type http from 'node:http'
import { Worker } from 'node:worker_threads'
import type { GatewayModule, ModuleStats } from '../../../src/modules/types.js'
import type { Usage } from '../../../src/modules/usage.js'
import { open } from './client.mjs'

export interface ClientRequest {
  port: number
  path: string
  method?: string
  headers?: Record<string, string>
  body?: string
  /** Through the proxy, to this host, whose certificate comes from this CA. */
  tunnel?: { host: string; ca: string }
}

export interface ClientAnswer {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
  /** False when the connection ended before the answer did. */
  whole: boolean
}

/** Sends a request; with `leave`, goes away as soon as part of the answer is there. */
export function send(request: ClientRequest, leave = false): Promise<ClientAnswer> {
  return new Promise((resolve, reject) => {
    open(request, res => {
      const chunks: Buffer[] = []
      const done = (whole: boolean) => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), whole }) }
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        if (leave) res.destroy()
      })
      res.on('end', () => { done(res.complete) })
      res.on('error', () => { done(false) })
      res.on('close', () => { done(res.complete) })
    }, reject)
  })
}

/** The same from a thread of its own; `doneAt` is when it had the whole answer. */
export async function sendFromThread(request: ClientRequest): Promise<{ status: number; body: Buffer; doneAt: number }> {
  const worker = new Worker(new URL('./client.mjs', import.meta.url), { workerData: { clientRequest: request } })
  try {
    const answer = await new Promise<{ status: number; body: Uint8Array; doneAt: number }>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
    })
    return { ...answer, body: Buffer.from(answer.body) }
  } finally {
    await worker.terminate()
  }
}

/** A module that only reads answers, with what `observe` does. */
export class StandInModule implements GatewayModule {
  readonly name = 'Stand-in'
  readonly description = ''
  enabled = false

  constructor(readonly id: string, private readonly observe: () => void) {}

  transformRequest(body: string) {
    return { body, modified: false }
  }

  observeResponse(): void {
    this.observe()
  }

  observeUnread(): void {
    this.observe()
  }

  getStats(): ModuleStats {
    return { id: this.id, name: this.name, enabled: this.enabled, totalInvocations: 0, tokensOriginal: 0, tokensPruned: 0, tokensSaved: 0, percentSaved: 0, recentEvents: [] }
  }
}

/** Holds the main thread for 500 ms per answer; `until` is when it let go. */
export function blockingModule(): { module: StandInModule; until: () => number } {
  let until = 0
  const module = new StandInModule('blocking', () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
    until = Date.now()
  })
  return { module, until: () => until }
}

/** Response headers without the two that differ for every request. */
export const steady = (headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders => ({ ...headers, date: '', 'x-request-id': '' })

/** The counts of a row in the Provider Costs figures for this usage. */
export function rowCounts(u: Usage) {
  const long = u.cacheWrite1hTokens ?? 0
  return { input: u.inputTokens, cacheRead: u.cacheReadTokens, cacheWrite: u.cacheWriteTokens - long, cacheWriteLong: long, output: u.outputTokens }
}

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { GatewayServer } from '../../src/gateway/gateway.js'
import { Pipeline } from '../../src/detection/pipeline.js'
import { EventBus } from '../../src/dashboard/eventBus.js'
import { DEFAULT_CONFIG } from '../../src/config/config.js'
import { CLIENT_STALL_FACTOR } from '../../src/proxy/clientStall.js'
import type { Config } from '../../src/types.js'

/**
 * A client that stops reading an answer (#1087). The gateway pauses the
 * provider's connection then, whose idle timer went on running and ended the
 * answer as if the provider had gone silent. The timer now stops while the
 * answer waits on the client, and a client that takes nothing for
 * at least CLIENT_STALL_FACTOR times that limit is closed.
 */

vi.spyOn(Pipeline.prototype, 'init').mockResolvedValue(undefined)
vi.spyOn(Pipeline.prototype, 'inspect').mockImplementation(async (_path, body) => ({
  result: { action: 'pass', stage: 'heuristic', score: 0 } as never,
  body,
  withheld: 0,
}))

const TOKEN = 'client-stall-token'
const GATEWAY_PORT = 18_297
const UPSTREAM_TIMEOUT_MS = 400
const STALL_MS = UPSTREAM_TIMEOUT_MS * CLIENT_STALL_FACTOR
/** The limit falls between STALL_MS and twice that (clientStall.ts), so a client is closed by now. */
const STALLED_BY_MS = STALL_MS * 3
/** Later still: a client that is not closed by the limit is caught, not cut by the provider's own timer. */
const AWAY_MS = STALL_MS * 3.5
/** Far more than the socket buffers on the way hold, so the provider is paused. */
const SIZE = 48 * 1024 * 1024

const LINE = JSON.stringify({ custom_id: 'r', result: { type: 'succeeded', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(4000) }] } } }) + '\n'
const EVENT = 'data: ' + JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(4000) } }] }) + '\n\n'
/** The three ways the gateway hands an answer on that pause the provider, and SSE, which does not. */
const KINDS = {
  piped: { path: '/stand/v1/files/f/content', type: 'application/octet-stream', unit: 'x'.repeat(4096) },
  'over the inspection cap': { path: '/stand/v1/chat/completions', type: 'application/json', unit: ' '.repeat(4096) },
  'batch results': { path: '/stand/v1/messages/batches/b/results', type: 'application/x-jsonl', unit: LINE },
  sse: { path: '/stand/v1/chat/completions', type: 'text/event-stream', unit: EVENT },
}
type Kind = keyof typeof KINDS

let kind: Kind = 'piped'
/** The provider stops after the whole body, without ending its answer. */
let neverEnds = false
let providerGone: Promise<number> = Promise.resolve(0)

const block = (unit: string): Buffer => Buffer.from(unit.repeat(Math.ceil(65_536 / unit.length)))

interface Seen { bytes: number; outcome: 'end' | 'aborted' | 'hung'; endedAt: number }

/** Reads one chunk, takes nothing for `pauseMs`, then reads the rest. */
function slowClient(pauseMs: number): Promise<Seen> {
  return new Promise((resolve) => {
    let bytes = 0
    const hung = setTimeout(() => { req.destroy(); resolve({ bytes, outcome: 'hung', endedAt: Date.now() }) }, 12_000)
    const done = (outcome: 'end' | 'aborted') => { clearTimeout(hung); resolve({ bytes, outcome, endedAt: Date.now() }) }
    const req = http.request({
      host: '127.0.0.1', port: GATEWAY_PORT, method: 'GET', path: KINDS[kind].path, agent: false,
      headers: { 'x-llm-fw-key': TOKEN },
    }, (res) => {
      res.once('data', () => {
        res.pause()
        setTimeout(() => res.resume(), pauseMs)
      })
      res.on('data', (c: Buffer) => { bytes += c.length })
      res.on('end', () => done('end'))
      res.on('error', () => done('aborted'))
    })
    req.on('error', () => done('aborted'))
    req.end()
  })
}

describe('Gateway: a client that stops reading its answer (#1087)', { timeout: 40_000 }, () => {
  let upstream: http.Server
  let gateway: GatewayServer
  let bus: EventBus
  const previousDir = process.env.LLM_FW_DIR
  const tempDir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-gw-client-stall-'))

  beforeAll(async () => {
    process.env.LLM_FW_DIR = tempDir
    upstream = http.createServer((_req, res) => {
      providerGone = new Promise(r => res.once('close', () => r(Date.now())))
      const { type, unit } = KINDS[kind]
      const chunk = block(unit)
      res.writeHead(200, { 'Content-Type': type })
      let sent = 0
      const next = (): void => {
        while (sent < SIZE) {
          sent += chunk.length
          if (!res.write(chunk)) { res.once('drain', next); return }
        }
        if (!neverEnds) res.end()
      }
      next()
    })
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', () => r()))
    const config: Config = {
      ...structuredClone(DEFAULT_CONFIG),
      gateway: {
        enabled: true, port: GATEWAY_PORT, bindHost: '127.0.0.1',
        requireAuth: true, authToken: TOKEN, defaultProvider: 'stand',
        providers: {
          stand: { name: 'Stand', host: '127.0.0.1', port: (upstream.address() as { port: number }).port, protocol: 'http', auth: 'bearer' },
        },
      },
    }
    config.proxy.upstreamTimeoutMs = UPSTREAM_TIMEOUT_MS
    bus = new EventBus(config.dashboard)
    gateway = new GatewayServer(config, bus)
    await gateway.init()
    gateway.start()
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    await gateway.stop()
    bus.destroy()
    upstream.closeAllConnections()
    await new Promise<void>(r => upstream.close(() => r()))
    if (previousDir === undefined) delete process.env.LLM_FW_DIR
    else process.env.LLM_FW_DIR = previousDir
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it.each(['piped', 'over the inspection cap', 'batch results', 'sse'] as const)('gives the whole answer to a client that paused past the provider limit: %s', async (k) => {
    kind = k
    neverEnds = false
    const seen = await slowClient(UPSTREAM_TIMEOUT_MS * 2.5)
    expect(seen.outcome).toBe('end')
    expect(seen.bytes).toBeGreaterThanOrEqual(SIZE)
  })

  it.each(['piped', 'over the inspection cap', 'batch results'] as const)('still cuts an answer whose provider goes silent after the client caught up: %s', async (k) => {
    kind = k
    neverEnds = true
    const seen = await slowClient(UPSTREAM_TIMEOUT_MS * 2.5)
    expect(seen.bytes).toBeGreaterThanOrEqual(SIZE)
    expect(seen.outcome).toBe('aborted')
  })

  // Holding the provider's connection for ever is the opposite failure.
  it.each(['piped', 'over the inspection cap', 'batch results'] as const)('closes a client that never reads again, and the provider with it: %s', async (k) => {
    kind = k
    neverEnds = true
    const started = Date.now()
    const client = slowClient(AWAY_MS)
    await new Promise(r => setTimeout(r, 200)) // the request has reached the provider
    const gone = await Promise.race([providerGone, new Promise<number>(r => setTimeout(() => r(0), STALLED_BY_MS))])
    expect(gone).toBeGreaterThan(0)
    expect(gone - started).toBeGreaterThanOrEqual(STALL_MS * 0.9)
    expect((await client).outcome).toBe('aborted')
  })

  // An inspected stream does not pause its provider: what the client leaves
  // waits in this process, and was kept there until the client went away.
  it('drops a finished stream its client never reads', async () => {
    kind = 'sse'
    neverEnds = false
    const seen = await slowClient(AWAY_MS)
    expect(seen.outcome).toBe('aborted')
    expect(seen.bytes).toBeLessThan(SIZE)
  })
})

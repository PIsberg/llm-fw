import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { GatewayServer } from '../../src/gateway/gateway.js'
import { EventBus } from '../../src/dashboard/eventBus.js'
import { DEFAULT_CONFIG } from '../../src/config/config.js'
import type { Config } from '../../src/types.js'

// #976. With key custody the gateway adds the operator's provider key itself,
// and a loopback caller needed no token, so any account on the machine spent
// that key as an untenanted caller. With a custody key configured, a loopback
// caller now presents the per-user local token; without one, the caller pays
// with its own key and loopback stays token-free.
const LOCAL = 'e'.repeat(48)
const PROMPT = JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'Summarise the release notes for me.' }] })

async function harness(port: number, apiKey: string | undefined) {
  const seen: http.IncomingHttpHeaders[] = []
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers)
    req.resume()
    req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}'))
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()))
  const upstreamPort = (upstream.address() as { port: number }).port
  const config: Config = {
    ...DEFAULT_CONFIG,
    dlp: { ...DEFAULT_CONFIG.dlp, enabled: false },
    gateway: {
      enabled: true,
      port,
      bindHost: '127.0.0.1',
      defaultProvider: 'testprovider',
      providers: {
        testprovider: { name: 'Test', host: '127.0.0.1', port: upstreamPort, protocol: 'http', auth: 'x-api-key', ...(apiKey ? { apiKey } : {}) },
      },
    },
  }
  const gateway = new GatewayServer(config, new EventBus(config.dashboard), undefined, undefined, undefined, undefined, undefined, { localToken: LOCAL })
  await gateway.init()
  gateway.start()
  const post = (headers: Record<string, string> = {}): Promise<number> => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(PROMPT), ...headers },
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)) })
    req.on('error', reject)
    req.end(PROMPT)
  })
  const close = async () => {
    await gateway.stop()
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
  return { seen, post, close }
}

describe('gateway with key custody: loopback callers present the local token (#976)', { timeout: 30000 }, () => {
  let tempDir: string
  let h: Awaited<ReturnType<typeof harness>>

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-gateway-local-token-'))
    process.env.LLM_FW_DIR = tempDir
    h = await harness(18341, 'operator-secret-key')
  })

  afterAll(async () => {
    await h?.close()
    delete process.env.LLM_FW_DIR
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('refuses a loopback caller without the token and never spends the operator key', async () => {
    h.seen.length = 0
    expect(await h.post()).toBe(401)
    expect(await h.post({ 'x-llm-fw-key': 'f'.repeat(48) })).toBe(401)
    expect(h.seen).toHaveLength(0)
  })

  it('admits the local token in X-Llm-Fw-Key and forwards neither it nor anything but the operator key', async () => {
    h.seen.length = 0
    expect(await h.post({ 'x-llm-fw-key': LOCAL })).toBe(200)
    expect(h.seen).toHaveLength(1)
    expect(h.seen[0]!['x-api-key']).toBe('operator-secret-key')
    expect(JSON.stringify(h.seen[0])).not.toContain(LOCAL)
  })

  it('admits the local token as a bearer and strips it before the provider sees it', async () => {
    h.seen.length = 0
    expect(await h.post({ Authorization: `Bearer ${LOCAL}` })).toBe(200)
    expect(h.seen).toHaveLength(1)
    expect(JSON.stringify(h.seen[0])).not.toContain(LOCAL)
  })
})

describe('gateway without key custody: loopback stays token-free (#976)', { timeout: 30000 }, () => {
  let tempDir: string
  let h: Awaited<ReturnType<typeof harness>>

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-gateway-local-token-'))
    process.env.LLM_FW_DIR = tempDir
    h = await harness(18342, undefined)
  })

  afterAll(async () => {
    await h?.close()
    delete process.env.LLM_FW_DIR
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('serves a loopback caller that brings its own provider key, with no gateway token', async () => {
    h.seen.length = 0
    expect(await h.post({ 'x-api-key': 'caller-own-key' })).toBe(200)
    expect(h.seen[0]!['x-api-key']).toBe('caller-own-key')
  })
})

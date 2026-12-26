import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DEFAULT_CONFIG } from '../../src/config/config.js'
import { EventBus } from '../../src/dashboard/eventBus.js'
import { Pipeline } from '../../src/detection/pipeline.js'
import { ProviderCostsModule } from '../../src/modules/builtin/providerCosts.js'
import { ModuleManager } from '../../src/modules/registry.js'
import { CertFactory } from '../../src/proxy/certs.js'
import { ProxyServer } from '../../src/proxy/proxy.js'
import { UpstreamResolver } from '../../src/proxy/upstream.js'
import type { Config } from '../../src/types.js'
import { blockingModule, rowCounts, send, sendFromThread, steady, type ClientRequest } from '../modules/fixtures/clients.js'
import { PRICED, PROVIDER_ANSWERS, type AnswerBody } from '../modules/fixtures/providerAnswers.js'
import { issueUpstreamCert, trustCA } from './lib/tls-trust.js'

/**
 * Provider Costs behind the forward proxy, through a real CONNECT tunnel and
 * TLS on both legs. gateway-provider-costs.e2e.test.ts has the other formats
 * and what must not count; both compare with the same samples, so an answer
 * adds the same on either way.
 */
const REFUSED = 'REFUSE THIS ONE'
vi.spyOn(UpstreamResolver.prototype, 'resolve').mockResolvedValue('127.0.0.1')
vi.spyOn(Pipeline.prototype, 'init').mockResolvedValue(undefined)
vi.spyOn(Pipeline.prototype, 'inspect').mockImplementation(async (_path, body) => ({
  result: (body.includes(REFUSED) ? { action: 'block', stage: 'heuristic', score: 100 } : { action: 'pass', stage: 'heuristic', score: 0 }) as never,
  body,
  withheld: 0,
}))

const PORT = 18_346
const ANTHROPIC = PROVIDER_ANSWERS.find(a => a.provider === 'Anthropic')!

let respond: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => { res.end() }
let received: string[] = []

/** Sends `answer` as the provider would: whole with its length, or in two chunks. */
const serve = (answer: AnswerBody, status = 200, streamed = false) => {
  respond = (_req, res) => {
    if (!streamed) {
      res.writeHead(status, { ...answer.headers, 'content-length': String(answer.body.length) })
      res.end(answer.body)
      return
    }
    const half = answer.body.length >> 1
    res.writeHead(status, answer.headers)
    res.write(answer.body.subarray(0, half))
    setImmediate(() => { res.end(answer.body.subarray(half)) })
  }
}
/** Starts an answer that never ends; `thenClose` drops the connection instead. */
const serveHalf = (answer: AnswerBody, thenClose: boolean) => {
  respond = (_req, res) => {
    res.writeHead(200, answer.headers)
    res.write(answer.body.subarray(0, answer.body.length >> 1))
    if (thenClose) setTimeout(() => res.destroy(), 20)
  }
}

describe('Provider Costs behind the proxy', { timeout: 60_000 }, () => {
  const tempDir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-proxy-costs-'))
  const previousDir = process.env.LLM_FW_DIR
  let provider: https.Server
  let proxy: ProxyServer
  let bus: EventBus
  let manager: ModuleManager
  let ca: string
  let restoreTrust: () => void

  const request = (body: unknown = ANTHROPIC.request): ClientRequest =>
    ({ port: PORT, path: ANTHROPIC.path, body: JSON.stringify(body), tunnel: { host: ANTHROPIC.host, ca } })
  const figures = () => {
    const mod = manager.getModule('provider-costs')
    expect(mod, 'Provider Costs is a built-in module').toBeInstanceOf(ProviderCostsModule)
    const { days } = (mod as ProviderCostsModule).report()
    return { rows: days.flatMap(d => d.rows), unmeasured: days.flatMap(d => d.unmeasured) }
  }

  beforeAll(async () => {
    process.env.LLM_FW_DIR = tempDir
    ca = new CertFactory().generateCA().cert
    const cert = issueUpstreamCert(ANTHROPIC.host)
    restoreTrust = trustCA(cert.ca)
    provider = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        received.push(body)
        respond(req, res)
      })
    })
    await new Promise<void>(r => provider.listen(0, '127.0.0.1', () => { r() }))
    const { port } = provider.address() as { port: number }

    // The target's port comes from CONNECT, so point the proxy's dial at the provider.
    const realConnect = tls.connect
    vi.spyOn(tls, 'connect').mockImplementation(((options: tls.ConnectionOptions, cb?: () => void) =>
      realConnect(options.socket ? options : { ...options, port }, cb)) as typeof tls.connect)

    const config = structuredClone(DEFAULT_CONFIG) as Config
    config.proxy.port = PORT
    config.targets = [ANTHROPIC.host]
    config.modules!.providerCosts!.prices = [PRICED.price]
    config.dlp = { ...config.dlp, enabled: false }
    config.dos = { ...config.dos, enabled: false }
    bus = new EventBus(config.dashboard)
    manager = new ModuleManager(config)
    proxy = new ProxyServer(config, bus, undefined, undefined, manager)
    proxy.start()
    await new Promise(r => setTimeout(r, 50))
  })

  afterEach(() => {
    const mod = manager.getModule('provider-costs') as ProviderCostsModule | undefined
    mod?.clear()
    received = []
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    restoreTrust()
    await proxy.stop()
    bus.destroy()
    provider.closeAllConnections()
    await new Promise<void>(r => provider.close(() => { r() }))
    if (previousDir === undefined) delete process.env.LLM_FW_DIR
    else process.env.LLM_FW_DIR = previousDir
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it.each(['whole', 'streamed'] as const)('001 FR-002 FR-021 SC-004 US1-6: the same bytes of a %s answer with the module on and off, and its usage counted', async form => {
    serve(ANTHROPIC[form], 200, form === 'streamed')
    const on = await send(request())
    expect(on).toMatchObject({ status: 200, whole: true })
    expect(on.body.equals(ANTHROPIC[form].body)).toBe(true)
    manager.setModuleEnabled('provider-costs', false)
    const off = await send(request())
    manager.setModuleEnabled('provider-costs', true)
    expect(off.status).toBe(200)
    expect(off.body.equals(on.body)).toBe(true)
    expect(steady(off.headers)).toEqual(steady(on.headers))
    expect(received).toEqual([request().body, request().body])

    await vi.waitFor(() => { expect(figures().rows).toHaveLength(1) })
    // US1-6: gateway-provider-costs.e2e.test.ts has the same tokens and cost.
    expect(figures()).toMatchObject({
      rows: [{ provider: 'Anthropic', model: ANTHROPIC.model, answers: 1, ...rowCounts(ANTHROPIC.usage), cost: expect.closeTo(PRICED.cost, 9), unpricedTokens: 0 }],
      unmeasured: [],
    })
  })

  it.each(['whole', 'streamed'] as const)('001 FR-021 SC-005: a client has the %s answer while a module still reads it', async form => {
    const { module, until } = blockingModule()
    manager.register(module)
    module.enabled = true
    try {
      serve(ANTHROPIC[form], 200, form === 'streamed')
      const answer = await sendFromThread(request())
      expect(answer.status).toBe(200)
      expect(answer.body.equals(ANTHROPIC[form].body)).toBe(true)
      expect(until()).toBeGreaterThan(0)
      expect(answer.doneAt).toBeLessThan(until())
    } finally {
      module.enabled = false
    }
  })

  it.each([
    ['the client abandons', false],
    ['the provider breaks off', true],
  ])('001 FR-004 US2-3: an answer %s counts once, as cut off', async (_name, providerCloses) => {
    serveHalf(ANTHROPIC.streamed, providerCloses)
    const answer = await send(request(), !providerCloses)
    expect(answer).toMatchObject({ status: 200, whole: false })
    await vi.waitFor(() => { expect(figures().unmeasured).toHaveLength(1) }, 5000)
    expect(figures()).toEqual({ rows: [], unmeasured: [{ provider: 'Anthropic', reason: 'cut off', answers: 1 }] })
  })

  it('001 FR-005: a request llm-fw refuses adds nothing', async () => {
    serve(ANTHROPIC.whole)
    expect((await send(request({ ...ANTHROPIC.request, messages: [{ role: 'user', content: REFUSED }] }))).status).toBe(422)
    expect(received).toEqual([])
    expect((await send(request())).status).toBe(200)
    await vi.waitFor(() => { expect(figures().rows).toHaveLength(1) })
    expect(figures()).toMatchObject({ rows: [{ answers: 1 }], unmeasured: [] })
  })
})

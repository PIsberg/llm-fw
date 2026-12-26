import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DEFAULT_CONFIG } from '../../src/config/config.js'
import { EventBus } from '../../src/dashboard/eventBus.js'
import { Pipeline } from '../../src/detection/pipeline.js'
import { GatewayServer } from '../../src/gateway/gateway.js'
import { ProviderCostsModule } from '../../src/modules/builtin/providerCosts.js'
import { ModuleManager } from '../../src/modules/registry.js'
import type { Config } from '../../src/types.js'
import { LOCAL } from '../dashboard/localAuth.js'
import { blockingModule, rowCounts, send, sendFromThread, steady, StandInModule, type ClientRequest } from '../modules/fixtures/clients.js'
import { jsonAnswer, PRICED, PROVIDER_ANSWERS, sseAnswer, type AnswerBody } from '../modules/fixtures/providerAnswers.js'

/**
 * Provider Costs behind the gateway: what a client receives with it on and
 * off, and that each successful model answer counts once. The provider is a
 * local server, which is no provider's host, so its rows say Custom; /anthropic
 * reaches the same server under Anthropic's host name.
 * Detection is a stand-in: whether a request passes is not the question here.
 */
const REFUSED = 'REFUSE THIS ONE'
vi.spyOn(Pipeline.prototype, 'init').mockResolvedValue(undefined)
vi.spyOn(Pipeline.prototype, 'inspect').mockImplementation(async (_path, body) => ({
  result: (body.includes(REFUSED) ? { action: 'block', stage: 'heuristic', score: 100 } : { action: 'pass', stage: 'heuristic', score: 0 }) as never,
  body,
  withheld: 0,
}))

const TOKEN = 'gw-provider-costs-token'
const PORT = 18_345
/** Largest answer kept for the modules. */
const KEPT = 256 * 1024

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

const request = (path: string, body?: unknown, method = 'POST', slug = 'provider'): ClientRequest => ({
  port: PORT, method, path: '/' + slug + path, headers: { 'x-llm-fw-key': TOKEN }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const ANTHROPIC = PROVIDER_ANSWERS.find(a => a.provider === 'Anthropic')!
const OPENAI = PROVIDER_ANSWERS.find(a => a.provider === 'OpenAI')!
const SAMPLES = PROVIDER_ANSWERS.flatMap(entry => (['whole', 'streamed'] as const).map(form => [entry.provider, form, entry] as const))
const NO_USAGE = sseAnswer([[null, { object: 'chat.completion.chunk', model: 'gpt-example', choices: [] }]], true)

describe('Provider Costs behind the gateway', { timeout: 60_000 }, () => {
  const tempDir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-gw-costs-'))
  const previousDir = process.env.LLM_FW_DIR
  let provider: http.Server
  let gateway: GatewayServer
  let bus: EventBus
  let config: Config
  let manager: ModuleManager

  const costs = (): ProviderCostsModule => {
    const mod = manager.getModule('provider-costs')
    expect(mod, 'Provider Costs is a built-in module').toBeInstanceOf(ProviderCostsModule)
    return mod as ProviderCostsModule
  }
  const rows = () => costs().report().days.flatMap(d => d.rows)
  /** Answers by outcome: 'measured', or the reason they were not. */
  const counted = () => {
    const sums: Record<string, number> = {}
    for (const day of costs().report().days) {
      for (const row of day.rows) sums.measured = (sums.measured ?? 0) + row.answers
      for (const u of day.unmeasured) sums[u.reason] = (sums[u.reason] ?? 0) + u.answers
    }
    return sums
  }
  const send200 = async (req: ClientRequest) => {
    const answer = await send(req)
    expect(answer.status).toBe(200)
    return answer
  }

  beforeAll(async () => {
    process.env.LLM_FW_DIR = tempDir
    provider = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        received.push(body)
        respond(req, res)
      })
    })
    await new Promise<void>(r => provider.listen(0, '127.0.0.1', () => { r() }))
    const { port } = provider.address() as { port: number }

    // Anthropic's host is dialled at the local server; nothing leaves this machine.
    const realRequest = http.request
    vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions, cb?: (res: http.IncomingMessage) => void) =>
      realRequest(options.host === ANTHROPIC.host ? { ...options, host: '127.0.0.1' } : options, cb)) as typeof http.request)

    config = structuredClone(DEFAULT_CONFIG) as Config
    config.modules!.providerCosts!.prices = [PRICED.price]
    config.dlp = { ...config.dlp, enabled: false }
    // Two hundred requests in a few seconds, many of them alike.
    config.dos = { ...config.dos, enabled: false }
    config.proxy.maxBodyBytes = KEPT
    config.gateway = {
      ...config.gateway!, enabled: true, port: PORT, bindHost: '127.0.0.1', requireAuth: true, authToken: TOKEN, defaultProvider: 'provider',
      providers: {
        provider: { name: 'Provider', host: '127.0.0.1', port, protocol: 'http', auth: 'bearer', apiKey: 'test-key' },
        anthropic: { name: 'Anthropic', host: ANTHROPIC.host, port, protocol: 'http', auth: 'x-api-key', apiKey: 'test-key' },
      },
    }
    bus = new EventBus(config.dashboard)
    manager = new ModuleManager(config)
    gateway = new GatewayServer(config, bus, undefined, undefined, manager, undefined, undefined, LOCAL)
    await gateway.init()
    gateway.start()
    await new Promise(r => setTimeout(r, 50))
  })

  afterEach(() => {
    manager.setModuleEnabled('response-cache', false)
    const mod = manager.getModule('provider-costs') as ProviderCostsModule | undefined
    mod?.clear()
    received = []
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    await gateway.stop()
    bus.destroy()
    provider.closeAllConnections()
    await new Promise<void>(r => provider.close(() => { r() }))
    if (previousDir === undefined) delete process.env.LLM_FW_DIR
    else process.env.LLM_FW_DIR = previousDir
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it.each(SAMPLES)('001 FR-002 FR-021 SC-004 US1-6: %s, %s: the same bytes with the module on and off, and its usage counted', async (_name, form, entry) => {
    serve(entry[form], 200, form === 'streamed')
    const req = request(entry.path, form === 'streamed' ? { ...entry.request, stream: true } : entry.request)
    const on = await send200(req)
    expect(on.whole).toBe(true)
    expect(on.body.equals(entry[form].body)).toBe(true)
    manager.setModuleEnabled('provider-costs', false)
    const off = await send200(req)
    manager.setModuleEnabled('provider-costs', true)
    expect(off.body.equals(on.body)).toBe(true)
    expect(steady(off.headers)).toEqual(steady(on.headers))
    expect(received).toEqual([req.body, req.body])

    await vi.waitFor(() => { expect(counted()).toEqual({ measured: 1 }) })
    expect(rows()).toMatchObject([{ provider: 'Custom', model: entry.model, answers: 1, ...rowCounts(entry.usage) }])
  })

  // proxy-provider-costs.e2e.test.ts has the same answer, price and cost.
  it.each(['whole', 'streamed'] as const)('001 US1-6: a %s answer adds the tokens and the cost it adds through the proxy, under its provider', async form => {
    serve(ANTHROPIC[form], 200, form === 'streamed')
    await send200(request(ANTHROPIC.path, ANTHROPIC.request, 'POST', 'anthropic'))
    await vi.waitFor(() => { expect(counted()).toEqual({ measured: 1 }) })
    expect(rows()).toMatchObject([{ provider: 'Anthropic', model: ANTHROPIC.model, answers: 1, ...rowCounts(ANTHROPIC.usage), cost: expect.closeTo(PRICED.cost, 9), unpricedTokens: 0 }])
  })

  // The answer leaves before the modules read it, so reading holds up nobody.
  it.each(['whole', 'streamed'] as const)('001 FR-021 SC-005: a client has the %s answer while a module still reads it', async form => {
    const { module, until } = blockingModule()
    manager.register(module)
    module.enabled = true
    try {
      serve(ANTHROPIC[form], 200, form === 'streamed')
      const answer = await sendFromThread(request(ANTHROPIC.path, ANTHROPIC.request))
      expect(answer.status).toBe(200)
      expect(answer.body.equals(ANTHROPIC[form].body)).toBe(true)
      expect(until()).toBeGreaterThan(0)
      expect(answer.doneAt).toBeLessThan(until())
    } finally {
      module.enabled = false
    }
  })

  it('001 SC-003 FR-004 US2-3: of 100 mixed answers each counts once, as measured or with its reason', async () => {
    const damaged: AnswerBody = { headers: { 'content-type': 'application/json' }, body: Buffer.from('{"model":"gpt-example","usage":{"prompt_') }
    for (let i = 0; i < 100; i++) {
      const entry = PROVIDER_ANSWERS[i % PROVIDER_ANSWERS.length]!
      const req = request(entry.path, entry.request)
      switch (i % 6) {
        case 0: serve(entry.whole); await send200(req); break
        case 1: serve(entry.streamed, 200, true); await send200(req); break
        case 2: serve(NO_USAGE, 200, true); await send200(req); break
        case 3: serve(damaged); await send200(req); break
        case 4: {
          serveHalf(ANTHROPIC.streamed, true)
          expect((await send200(request(ANTHROPIC.path, ANTHROPIC.request))).whole).toBe(false)
          break
        }
        default: {
          serveHalf(ANTHROPIC.streamed, false)
          expect((await send(request(ANTHROPIC.path, ANTHROPIC.request), true)).status).toBe(200)
        }
      }
    }
    await vi.waitFor(() => { expect(counted()).toEqual({ measured: 34, 'no usage reported': 17, 'not readable': 17, 'cut off': 32 }) }, 5000)
  })

  it('001 FR-004: an answer larger than what is kept for the modules counts as not readable', async () => {
    const large = sseAnswer([[null, { choices: [{ delta: { content: 'x'.repeat(KEPT) } }] }], [null, { model: 'gpt-example', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }]])
    serve(large, 200, true)
    const answer = await send200(request('/v1/chat/completions', { model: 'gpt-example', messages: [], stream: true }))
    expect(answer.body.equals(large.body)).toBe(true)
    await vi.waitFor(() => { expect(counted()).toEqual({ 'not readable': 1 }) })
  })

  // Each is followed by an answer that counts, so that nothing is still on its way.
  const countsOnly = async (measured: number) => {
    serve(OPENAI.whole)
    await send200(request(OPENAI.path, { ...OPENAI.request, input: 'The one that counts.' }))
    await vi.waitFor(() => { expect(counted().measured).toBeGreaterThanOrEqual(measured) })
    expect(counted()).toEqual({ measured })
  }

  it.each([
    ['an answer with an error status', 429, () => { serve(ANTHROPIC.whole, 429) }, request(ANTHROPIC.path, ANTHROPIC.request)],
    ['a token count', 200, () => { serve(jsonAnswer({ input_tokens: 12 })) }, request('/v1/messages/count_tokens', ANTHROPIC.request)],
    ['a model listing', 200, () => { serve(jsonAnswer({ object: 'list', data: [] })) }, request('/v1/models', undefined, 'GET')],
    ['a request llm-fw refuses', 422, () => { serve(ANTHROPIC.whole) }, request(ANTHROPIC.path, { ...ANTHROPIC.request, messages: [{ role: 'user', content: REFUSED }] })],
  ] as const)('001 FR-005: %s adds nothing', async (_name, status, prepare, req) => {
    prepare()
    expect((await send(req)).status).toBe(status)
    await countsOnly(1)
  })

  it('001 FR-005: an answer from the response cache adds nothing', async () => {
    expect(manager.setModuleEnabled('response-cache', true)).toBe(true)
    serve(ANTHROPIC.whole)
    const req = request(ANTHROPIC.path, ANTHROPIC.request)
    const first = await send200(req)
    const again = await send200(req)
    expect(again.headers['x-llm-fw-cache']).toBe('hit')
    expect(again.body.equals(first.body)).toBe(true)
    await countsOnly(2)
  })

  it('001 FR-021: a module that throws leaves the answer and the figures intact', async () => {
    const broken = new StandInModule('broken', () => { throw new Error('broken') })
    manager.register(broken)
    broken.enabled = true
    try {
      serve(ANTHROPIC.streamed, 200, true)
      expect((await send200(request(ANTHROPIC.path, ANTHROPIC.request))).body.equals(ANTHROPIC.streamed.body)).toBe(true)
      serveHalf(ANTHROPIC.streamed, true)
      expect((await send200(request(ANTHROPIC.path, ANTHROPIC.request))).whole).toBe(false)
      await vi.waitFor(() => { expect(counted()).toEqual({ measured: 1, 'cut off': 1 }) })
    } finally {
      broken.enabled = false
    }
  })
})

import { describe, it, expect } from 'vitest'
import zlib from 'node:zlib'
import { AI_PROVIDERS, identifyService } from '../../src/config/providers.js'
import { encodeFrame } from '../../src/detection/mcp/eventStream.js'
import { parseUsage, readAnswer, type Usage } from '../../src/modules/usage.js'
import { LINEAR_TIME_TIMEOUT, underMs } from '../linearTime.js'
import { awsAnswer, jsonAnswer, PROVIDER_ANSWERS, sseAnswer, type AnswerBody } from './fixtures/providerAnswers.js'

const json = (v: unknown) => Buffer.from(JSON.stringify(v))
const sse = (events: Array<[string | null, unknown]>) =>
  Buffer.from(events.map(([event, data]) => (event ? `event: ${event}\n` : '') + `data: ${JSON.stringify(data)}\n\n`).join('') + 'data: [DONE]\n\n')

describe('parseUsage — Anthropic', () => {
  it('reads a non-streaming message: input is the uncached part, cache fields are separate', () => {
    expect(parseUsage(json({
      type: 'message',
      usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 55 },
    }), {})).toEqual({ inputTokens: 12, cacheWriteTokens: 300, cacheReadTokens: 4000, outputTokens: 55 })
  })

  it('reads a stream: input and cache from message_start, output from the last message_delta', () => {
    const body = sse([
      ['message_start', { type: 'message_start', message: { usage: { input_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 2048, output_tokens: 1 } } }],
      ['content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } }],
      ['message_delta', { type: 'message_delta', usage: { output_tokens: 20 } }],
      ['message_delta', { type: 'message_delta', usage: { output_tokens: 42 } }],
    ])
    expect(parseUsage(body, { 'content-type': 'text/event-stream' }))
      .toEqual({ inputTokens: 9, cacheWriteTokens: 0, cacheReadTokens: 2048, outputTokens: 42 })
  })
})

describe('parseUsage — OpenAI', () => {
  it('reads chat completions: cached tokens are part of prompt_tokens', () => {
    expect(parseUsage(json({
      object: 'chat.completion',
      usage: { prompt_tokens: 1000, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 768 } },
    }), {})).toEqual({ inputTokens: 232, cacheWriteTokens: 0, cacheReadTokens: 768, outputTokens: 30 })
  })

  it('reads the usage chunk of a stream sent with include_usage', () => {
    const body = sse([
      [null, { object: 'chat.completion.chunk', choices: [{ delta: { content: 'x' } }], usage: null }],
      [null, { object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 50, completion_tokens: 5 } }],
    ])
    expect(parseUsage(body, { 'content-type': 'text/event-stream' }))
      .toEqual({ inputTokens: 50, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 5 })
  })

  it('reads the Responses API, streaming and not', () => {
    const usage = { input_tokens: 400, output_tokens: 8, input_tokens_details: { cached_tokens: 100 } }
    const expected = { inputTokens: 300, cacheWriteTokens: 0, cacheReadTokens: 100, outputTokens: 8 }
    expect(parseUsage(json({ object: 'response', usage }), {})).toEqual(expected)
    expect(parseUsage(sse([['response.completed', { type: 'response.completed', response: { usage } }]]), { 'content-type': 'text/event-stream' }))
      .toEqual(expected)
  })
})

describe('parseUsage — Gemini', () => {
  it('reads usageMetadata, the last one in a stream', () => {
    expect(parseUsage(json({ usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 7, cachedContentTokenCount: 20 } }), {}))
      .toEqual({ inputTokens: 50, cacheWriteTokens: 0, cacheReadTokens: 20, outputTokens: 7 })
    const body = sse([
      [null, { usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 1 } }],
      [null, { usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 9 } }],
    ])
    expect(parseUsage(body, { 'content-type': 'text/event-stream' }))
      .toEqual({ inputTokens: 70, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 9 })
  })

  // #594: Antigravity and Gemini CLI reach Gemini through Google's Cloud Code
  // API, which wraps every response event in `response`.
  it('reads usageMetadata inside a Cloud Code `response` envelope', () => {
    const body = sse([
      [null, { response: { candidates: [], usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 1 } }, traceId: 't' }],
      [null, { response: { candidates: [], usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 9, cachedContentTokenCount: 30 } }, traceId: 't' }],
    ])
    expect(parseUsage(body, { 'content-type': 'text/event-stream' }))
      .toEqual({ inputTokens: 40, cacheWriteTokens: 0, cacheReadTokens: 30, outputTokens: 9 })
  })
})

describe('parseUsage — transport', () => {
  it('decodes a gzip body', () => {
    const body = zlib.gzipSync(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 2 } }))
    expect(parseUsage(body, { 'content-encoding': 'gzip' }))
      .toEqual({ inputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 2 })
  })

  it('returns null when there is no usage to read', () => {
    expect(parseUsage(Buffer.from('not json'), {})).toBeNull()
    expect(parseUsage(json({ error: { message: 'overloaded' } }), {})).toBeNull()
    expect(parseUsage(zlib.gzipSync('x').subarray(0, 5), { 'content-encoding': 'gzip' })).toBeNull()
  })

  it('stops decoding a compressed body that expands past the cap', { timeout: LINEAR_TIME_TIMEOUT }, () => {
    // The capture is capped on the wire, but 64 MB of one byte gzips to about
    // 64 KB: without an output cap the meter inflated all of it.
    const bomb = zlib.gzipSync(Buffer.concat([Buffer.from('{"usage":{"input_tokens":1,"output_tokens":1},"pad":"'), Buffer.alloc(64 * 1024 * 1024, 48), Buffer.from('"}')]))
    for (const [encoding, body] of [['gzip', bomb], ['br', zlib.brotliCompressSync(zlib.gunzipSync(bomb))], ['deflate', zlib.deflateSync(zlib.gunzipSync(bomb))]] as const) {
      expect(underMs(2000, () => { expect(parseUsage(body, { 'content-encoding': encoding }, 1024 * 1024)).toBeNull() })).toBeLessThan(2000)
    }
  })
})

const read = ({ body, headers }: AnswerBody) => readAnswer(body, headers)
const usageOf = (answer: AnswerBody) => {
  const reading = read(answer)
  return 'usage' in reading ? reading.usage : reading
}
const tokens = (inputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, outputTokens: number): Usage =>
  ({ inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens })
/** Bedrock's invoke-with-response-stream: each JSON object in base64 in a chunk frame. */
const bedrockChunks = (...objects: unknown[]) =>
  awsAnswer(objects.map(o => ['chunk', { bytes: Buffer.from(JSON.stringify(o)).toString('base64') }]))

describe('readAnswer: the usage of every built-in provider', () => {
  it.each(PROVIDER_ANSWERS)('001 FR-002 FR-003 SC-001 US1-3: $provider, whole', ({ whole, usage }) => {
    expect(usageOf(whole)).toEqual(usage)
  })

  it.each(PROVIDER_ANSWERS)('001 FR-002 FR-003 SC-001 US1-5: $provider, streamed, reports the same', ({ streamed, usage }) => {
    expect(usageOf(streamed)).toEqual(usage)
  })

  it('001 FR-002 FR-006: parseUsage reads the same from all of AI_PROVIDERS', () => {
    const got = PROVIDER_ANSWERS.map(a => [identifyService(a.host), parseUsage(a.whole.body, a.whole.headers), parseUsage(a.streamed.body, a.streamed.headers)])
    expect(got).toEqual(PROVIDER_ANSWERS.map(a => [a.provider, a.usage, a.usage]))
    expect(got.map(([name]) => name)).toEqual(AI_PROVIDERS.map(p => p.name))
  })
})

describe('readAnswer: further formats of the same providers', () => {
  const geminiPart = (candidatesTokenCount: number, thoughtsTokenCount: number) =>
    ({ candidates: [], modelVersion: 'gemini-3.8-flash', usageMetadata: { promptTokenCount: 70, cachedContentTokenCount: 30, candidatesTokenCount, thoughtsTokenCount } })
  const cohereMeta = { api_version: { version: '1' }, billed_units: { input_tokens: 45, output_tokens: 60 }, tokens: { input_tokens: 540, output_tokens: 62 }, cached_tokens: 5 }
  const claudeInput = { input_tokens: 7, cache_read_input_tokens: 90, cache_creation_input_tokens: 11 }
  const novaUsage = { inputTokens: 21, outputTokens: 34, totalTokens: 55 }

  const cases: Array<[string, AnswerBody, Usage]> = [
    ['OpenAI chat completions, cache writes part of prompt_tokens',
      jsonAnswer({ object: 'chat.completion', usage: { prompt_tokens: 1000, completion_tokens: 30, total_tokens: 1030, prompt_tokens_details: { cached_tokens: 700, cache_write_tokens: 200 } } }),
      tokens(100, 700, 200, 30)],
    ['Google Cloud Code, the gemini object under response',
      sseAnswer([[null, { response: geminiPart(1, 0), traceId: 't' }], [null, { response: geminiPart(9, 12), traceId: 't' }]]),
      tokens(40, 30, 0, 21)],
    ['Google streamed as a JSON array', jsonAnswer([geminiPart(1, 0), geminiPart(9, 12)]), tokens(40, 30, 0, 21)],
    ['Cohere v1', jsonAnswer({ response_id: 'h1', text: 'Hello.', meta: cohereMeta }), tokens(40, 5, 0, 60)],
    ['Cohere v1 streamed as one object per line',
      {
        headers: { 'content-type': 'application/stream+json' },
        body: Buffer.from([
          { is_finished: false, event_type: 'stream-start', generation_id: 'g' },
          { is_finished: false, event_type: 'text-generation', text: 'Hello.' },
          { is_finished: true, event_type: 'stream-end', finish_reason: 'COMPLETE', response: { text: 'Hello.', meta: cohereMeta } },
        ].map(line => JSON.stringify(line) + '\n').join('')),
      },
      tokens(40, 5, 0, 60)],
    ['Bedrock invoke, Claude', jsonAnswer({ type: 'message', usage: { ...claudeInput, output_tokens: 13 } }), tokens(7, 90, 11, 13)],
    ['Bedrock invoke, Claude streamed',
      bedrockChunks(
        { type: 'message_start', message: { usage: { ...claudeInput, output_tokens: 1 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello.' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 13 } },
      ),
      tokens(7, 90, 11, 13)],
    ['Bedrock invoke, Nova', jsonAnswer({ output: { message: { role: 'assistant', content: [{ text: 'Hello.' }] } }, usage: novaUsage }), tokens(21, 0, 0, 34)],
    ['Bedrock invoke, Nova streamed', bedrockChunks({ messageStart: { role: 'assistant' } }, { metadata: { usage: novaUsage } }), tokens(21, 0, 0, 34)],
    ['Bedrock invoke, Titan, its results added up',
      jsonAnswer({ inputTextTokenCount: 5, results: [{ tokenCount: 8, outputText: 'Hello' }, { tokenCount: 3, outputText: '.' }] }),
      tokens(5, 0, 0, 11)],
    ['Bedrock invoke, Titan streamed',
      bedrockChunks(
        { outputText: 'Hel', index: 0, totalOutputTextTokenCount: null, completionReason: null, inputTextTokenCount: 5 },
        { outputText: 'lo.', index: 0, totalOutputTextTokenCount: 11, completionReason: 'FINISH', inputTextTokenCount: 5 },
      ),
      tokens(5, 0, 0, 11)],
    ['Bedrock invoke, Llama', jsonAnswer({ generation: 'Hello.', prompt_token_count: 17, generation_token_count: 4, stop_reason: 'stop' }), tokens(17, 0, 0, 4)],
    ['Bedrock invoke, Llama streamed',
      bedrockChunks(
        { generation: 'Hel', prompt_token_count: 17, generation_token_count: 1, stop_reason: null },
        { generation: 'lo.', prompt_token_count: null, generation_token_count: 4, stop_reason: 'stop' },
      ),
      tokens(17, 0, 0, 4)],
  ]

  it.each(cases)('001 FR-002 FR-003: %s', (_name, answer, usage) => {
    expect(usageOf(answer)).toEqual(usage)
  })
})

describe('readAnswer: counts that are missing or make no sense', () => {
  it('001 FR-003: a null count in message_delta keeps what message_start gave', () => {
    expect(usageOf(sseAnswer([
      ['message_start', { type: 'message_start', message: { usage: { input_tokens: 9, cache_creation_input_tokens: 30, cache_read_input_tokens: 2048, output_tokens: 1 } } }],
      ['message_delta', { type: 'message_delta', usage: { input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens: 42 } }],
    ]))).toEqual(tokens(9, 2048, 30, 42))
  })

  it('001 FR-003: a missing, null, negative or non-finite count is 0', () => {
    expect(usageOf(jsonAnswer({ usage: { prompt_tokens: 10, completion_tokens: null } }))).toEqual(tokens(10, 0, 0, 0))
    expect(usageOf(jsonAnswer({ usage: { input_tokens: 5, cache_read_input_tokens: -8, output_tokens: 3 } }))).toEqual(tokens(5, 0, 0, 3))
    const infinite = Buffer.from('{"usage":{"input_tokens":1e999,"output_tokens":3}}')
    expect(usageOf({ headers: {}, body: infinite })).toEqual(tokens(0, 0, 0, 3))
  })

  it('001 FR-003: more cached than prompt tokens does not make the input negative', () => {
    expect(usageOf(jsonAnswer({ usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 25 } } })))
      .toEqual(tokens(0, 25, 0, 1))
  })
})

describe('readAnswer: what else an answer says', () => {
  // Cohere and Bedrock Converse do not name the model in the answer.
  const named = ({ provider, model }: { provider: string; model: string }) => (provider === 'Cohere' || provider === 'AWS Bedrock' ? undefined : model)

  const modelOf = (answer: AnswerBody) => {
    const reading = read(answer)
    return 'usage' in reading ? reading.model : reading
  }

  it.each(PROVIDER_ANSWERS)('001 FR-004: the model $provider names, whole and streamed', answer => {
    expect(modelOf(answer.whole)).toBe(named(answer))
    expect(modelOf(answer.streamed)).toBe(named(answer))
  })

  const chatTier = (service_tier: unknown) => jsonAnswer({ service_tier, usage: { prompt_tokens: 1, completion_tokens: 1 } })
  const claudeTier = (extra: Record<string, unknown>) => jsonAnswer({ usage: { input_tokens: 1, output_tokens: 1, ...extra } })
  const geminiTier = (extra: Record<string, unknown>) => jsonAnswer({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, ...extra } })
  const responsesTier = (first: string, last: string) => sseAnswer([
    ['response.created', { type: 'response.created', response: { service_tier: first, usage: null } }],
    ['response.completed', { type: 'response.completed', response: { service_tier: last, usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1 } } }],
  ])
  const converse = { inputTokens: 1, outputTokens: 1 }
  const invokeTier = (tier: string): AnswerBody => {
    const answer = jsonAnswer({ prompt_token_count: 1, generation_token_count: 1 })
    return { ...answer, headers: { ...answer.headers, 'x-amzn-bedrock-service-tier': tier } }
  }

  it.each<[string, AnswerBody]>([
    ['OpenAI default', chatTier('default')],
    ['OpenAI auto', chatTier('auto')],
    ['OpenAI standard', chatTier('standard')],
    ['Groq on_demand', chatTier('on_demand')],
    ['a null tier', chatTier(null)],
    ['a request for auto the stream ends as default', responsesTier('auto', 'default')],
    ['a stream whose last value is default', responsesTier('flex', 'default')],
    ['Anthropic standard', claudeTier({ service_tier: 'standard', speed: 'standard', inference_geo: 'global' })],
    ['Google ON_DEMAND', geminiTier({ trafficType: 'ON_DEMAND' })],
    ['Google STANDARD', geminiTier({ serviceTier: 'STANDARD' })],
    ['Google unspecified', geminiTier({ trafficType: 'TRAFFIC_TYPE_UNSPECIFIED', serviceTier: 'SERVICE_TIER_UNSPECIFIED' })],
    ['Bedrock default', jsonAnswer({ usage: converse, serviceTier: { type: 'default' } })],
    ['Bedrock invoke default', invokeTier('default')],
  ])('001 FR-008: %s is the standard rate, so no tier', (_name, answer) => {
    const reading = read(answer)
    expect(reading).toHaveProperty('usage')
    expect('tier' in reading ? reading.tier : undefined).toBeUndefined()
  })

  it.each<[string, AnswerBody]>([
    ['flex', chatTier('flex')],
    ['priority', chatTier('priority')],
    ['performance', chatTier('performance')],
    ['flex', responsesTier('auto', 'flex')],
    ['batch', claudeTier({ service_tier: 'batch' })],
    ['fast', claudeTier({ service_tier: 'standard', speed: 'fast' })],
    ['us', claudeTier({ inference_geo: 'us' })],
    ['priority+fast+us', claudeTier({ inference_geo: 'us', speed: 'fast', service_tier: 'priority' })],
    ['priority', geminiTier({ trafficType: 'ON_DEMAND_PRIORITY' })],
    ['flex', geminiTier({ trafficType: 'ON_DEMAND_FLEX' })],
    ['provisioned_throughput', geminiTier({ trafficType: 'PROVISIONED_THROUGHPUT' })],
    ['flex', geminiTier({ serviceTier: 'FLEX' })],
    ['reserved', jsonAnswer({ usage: converse, serviceTier: { type: 'reserved' } })],
    ['priority', awsAnswer([['messageStop', {}], ['metadata', { usage: converse, serviceTier: { type: 'priority' } }]])],
    ['flex', invokeTier('flex')],
  ])('001 FR-008 US2-4: tier %s', (tier, answer) => {
    expect(read(answer)).toHaveProperty('tier', tier)
  })

  it('001 FR-008: a fast message_start keeps its tier when message_delta does not repeat it', () => {
    expect(read(sseAnswer([
      ['message_start', { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1, speed: 'fast' } } }],
      ['message_delta', { type: 'message_delta', usage: { output_tokens: 2 } }],
    ]))).toHaveProperty('tier', 'fast')
  })

  it.each([['OpenRouter', 0.00123], ['Perplexity', 0.007842], ['xAI', 0.0037756]])('001 FR-008: the cost %s states, in US dollars', (provider, usd) => {
    const answer = PROVIDER_ANSWERS.find(a => a.provider === provider)!
    for (const body of [answer.whole, answer.streamed]) {
      const reading = read(body)
      expect('usage' in reading ? reading.costUsd : reading).toBeCloseTo(usd, 9)
    }
  })

  it('001 FR-008: no stated cost where the answer has none', () => {
    const openai = PROVIDER_ANSWERS.find(a => a.provider === 'OpenAI')!
    const reading = read(openai.whole)
    expect(reading).toHaveProperty('usage')
    expect('usage' in reading ? reading.costUsd : reading).toBeUndefined()
  })
})

describe('readAnswer: why there is no usage', () => {
  const chunk = { object: 'chat.completion.chunk', choices: [{ delta: { content: 'x' } }] }
  const messageStart: [string, unknown] = ['message_start', { type: 'message_start', message: { usage: { input_tokens: 9, output_tokens: 1 } } }]
  const exception = Buffer.concat([
    awsAnswer([['messageStart', { role: 'assistant' }]]).body,
    encodeFrame({ ':exception-type': 'modelStreamErrorException', ':content-type': 'application/json', ':message-type': 'exception' }, Buffer.from('{"message":"failed"}')),
  ])

  it.each<[string, AnswerBody]>([
    ['a body that does not decode', { headers: { 'content-encoding': 'gzip' }, body: zlib.gzipSync('{"usage":{}}').subarray(0, 8) }],
    ['a body that is no JSON', { headers: {}, body: Buffer.from('upstream said hello') }],
    ['JSON that stops half way', { headers: { 'content-type': 'application/json' }, body: Buffer.from('{"usage":{"input_tokens":1') }],
  ])('001 FR-004: %s is not readable', (_name, answer) => {
    expect(read(answer)).toEqual({ unmeasured: 'not readable' })
  })

  it('001 FR-004: a body that expands past maxDecoded is not readable', () => {
    const body = zlib.gzipSync(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 }, pad: '0'.repeat(4096) }))
    const headers = { 'content-encoding': 'gzip' }
    expect(readAnswer(body, headers, 1024)).toEqual({ unmeasured: 'not readable' })
    expect(readAnswer(body, headers, 8192)).toHaveProperty('usage', tokens(1, 0, 0, 1))
  })

  it.each<[string, AnswerBody]>([
    ['a stream that ends in an error event', sseAnswer([[null, chunk], ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]])],
    ['an event stream that ends in an exception', { headers: { 'content-type': 'application/vnd.amazon.eventstream' }, body: exception }],
    ['an Anthropic stream without a message_delta', sseAnswer([messageStart, ['content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } }]])],
    ['an Anthropic stream with an error after message_start', sseAnswer([messageStart, ['error', { type: 'error', error: { type: 'api_error', message: 'failed' } }]])],
  ])('001 FR-004: %s was cut off', (_name, answer) => {
    expect(read(answer)).toEqual({ unmeasured: 'cut off' })
  })

  it.each<[string, AnswerBody]>([
    ['a whole answer', jsonAnswer({ object: 'chat.completion', choices: [] })],
    ['a stream', sseAnswer([[null, chunk], [null, { ...chunk, usage: null }]], true)],
    ['a Bedrock invoke answer of another model', jsonAnswer({ outputs: [{ text: 'Hello.' }] })],
  ])('001 FR-004 US2-2: %s without usage reports none', (_name, answer) => {
    expect(read(answer)).toEqual({ unmeasured: 'no usage reported' })
  })

  // zstd landed in node:zlib in Node 22.15; older 22.x has no encoder.
  const zstd = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync
  it.runIf(zstd)('001 FR-002: decodes a zstd body', () => {
    const answer = PROVIDER_ANSWERS[0]!
    expect(usageOf({ headers: { ...answer.whole.headers, 'content-encoding': 'zstd' }, body: zstd!(answer.whole.body) })).toEqual(answer.usage)
  })
})

// A provider decides what is in an answer: lines that do not parse must not
// each cost an exception, on the thread that serves every request.
describe('readAnswer: an answer of lines that do not parse', () => {
  const lines = (first: string, line: string) => first + line.repeat(Math.ceil(1024 * 1024 / line.length))
  it.each([
    ['one JSON object, then other lines', lines('{}\n', 'x\n')],
    ['broken objects', lines('{}\n', '{\n')],
    ['empty data lines', lines('', 'data:\n')],
    ['data lines with a broken object', lines('', 'data: {\n')],
  ])('001 SC-005: 1 MB of %s takes less than 50 ms', { timeout: LINEAR_TIME_TIMEOUT }, (_name, text) => {
    const answer = { headers: { 'content-type': 'text/event-stream' }, body: Buffer.from(text) }
    expect(read(answer)).toHaveProperty('unmeasured')
    expect(underMs(50, () => read(answer))).toBeLessThan(50)
  })
})

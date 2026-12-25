// One answer in the documented format of each built-in provider, whole and
// streamed, by the Samples table in
// specs/001-provider-usage-cost/contracts/usage-formats.md (001 SC-001).
import { encodeFrame } from '../../../src/detection/mcp/eventStream.js'
import type { Usage } from '../../../src/modules/usage.js'

export interface AnswerBody {
  headers: Record<string, string>
  body: Buffer
}

export interface ProviderAnswer {
  /** The provider's name in AI_PROVIDERS. */
  provider: string
  host: string
  path: string
  request: Record<string, unknown>
  whole: AnswerBody
  streamed: AnswerBody
  /** What either body reports. */
  usage: Usage
  /** The name the answer's row must show. */
  model: string
}

export const jsonAnswer = (value: unknown): AnswerBody =>
  ({ headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(value)) })

/** Server-sent events; an event name of null sends the data line alone. */
export const sseAnswer = (events: Array<[string | null, unknown]>, done = false): AnswerBody => ({
  headers: { 'content-type': 'text/event-stream' },
  body: Buffer.from(events.map(([event, data]) =>
    (event ? 'event: ' + event + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n').join('') + (done ? 'data: [DONE]\n\n' : '')),
})

/** An AWS event stream, one frame per [event type, payload]. */
export const awsAnswer = (frames: Array<[string, unknown]>): AnswerBody => ({
  headers: { 'content-type': 'application/vnd.amazon.eventstream' },
  body: Buffer.concat(frames.map(([type, payload]) =>
    encodeFrame({ ':event-type': type, ':content-type': 'application/json', ':message-type': 'event' }, Buffer.from(JSON.stringify(payload))))),
})

const messages = [{ role: 'user', content: 'Say hello.' }]

interface ChatSample {
  provider: string
  host: string
  path: string
  model: string
  reported: Record<string, unknown>
  usage: Usage
  /** The fields that carry the usage in the last chunk; default the usage itself. */
  last?: Record<string, unknown>
  /** Perplexity repeats the running total in every chunk. */
  running?: Record<string, unknown>
}

function chat({ provider, host, path, model, reported, usage, last, running }: ChatSample): ProviderAnswer {
  const chunk = (choices: unknown[], extra: Record<string, unknown> = {}): [null, unknown] =>
    [null, { id: 'c1', object: 'chat.completion.chunk', model, choices, ...extra }]
  return {
    provider, host, path, model, usage,
    request: { model, messages },
    whole: jsonAnswer({
      id: 'c1', object: 'chat.completion', model, usage: reported,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello.' }, finish_reason: 'stop' }],
    }),
    streamed: sseAnswer([
      chunk([{ index: 0, delta: { role: 'assistant', content: 'Hel' } }], running ? { usage: running } : { usage: null }),
      chunk([{ index: 0, delta: { content: 'lo.' }, finish_reason: 'stop' }], running ? { usage: running } : {}),
      chunk([], last ?? { usage: reported }),
    ], true),
  }
}

const OPENAI_RESPONSE = {
  id: 'r1', object: 'response', status: 'completed', model: 'gpt-6.2-sol',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello.' }] }],
  usage: {
    input_tokens: 1200,
    input_tokens_details: { cached_tokens: 300, cache_write_tokens: 500, cache_write_tokens_details: { ttl_12h_tokens: 100, ttl_30m_tokens: 400 } },
    output_tokens: 250,
    output_tokens_details: { reasoning_tokens: 180 },
    total_tokens: 1450,
  },
}

const ANTHROPIC_INPUT = {
  input_tokens: 12, cache_read_input_tokens: 4000, cache_creation_input_tokens: 300,
  cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
}

const gemini = (text: string, usageMetadata: Record<string, number>) => ({
  candidates: [{ content: { role: 'model', parts: [{ text }] } }],
  modelVersion: 'gemini-3.8-flash',
  usageMetadata,
})
const GEMINI_USAGE = {
  promptTokenCount: 1000, cachedContentTokenCount: 200, toolUsePromptTokenCount: 50,
  candidatesTokenCount: 100, thoughtsTokenCount: 300, totalTokenCount: 1450,
}

const COHERE_USAGE = {
  billed_units: { input_tokens: 45, output_tokens: 60 },
  tokens: { input_tokens: 540, output_tokens: 62 },
  cached_tokens: 5,
}

const CONVERSE_USAGE = {
  inputTokens: 30, outputTokens: 628, totalTokens: 2458,
  cacheReadInputTokens: 1000, cacheWriteInputTokens: 800,
  cacheDetails: [{ inputTokens: 500, ttl: '5m' }, { inputTokens: 300, ttl: '1h' }],
}

export const PROVIDER_ANSWERS: ProviderAnswer[] = [
  {
    provider: 'OpenAI', host: 'api.openai.com', path: '/v1/responses', model: 'gpt-6.2-sol',
    request: { model: 'gpt-6.2-sol', input: 'Say hello.' },
    whole: jsonAnswer(OPENAI_RESPONSE),
    streamed: sseAnswer([
      ['response.created', { type: 'response.created', response: { ...OPENAI_RESPONSE, status: 'in_progress', output: [], usage: null } }],
      ['response.output_text.delta', { type: 'response.output_text.delta', delta: 'Hello.' }],
      ['response.completed', { type: 'response.completed', response: OPENAI_RESPONSE }],
    ]),
    usage: { inputTokens: 400, cacheReadTokens: 300, cacheWriteTokens: 500, cacheWrite1hTokens: 100, outputTokens: 250 },
  },
  {
    provider: 'Anthropic', host: 'api.anthropic.com', path: '/v1/messages', model: 'claude-opus-5-6',
    request: { model: 'claude-opus-5-6', max_tokens: 100, messages },
    whole: jsonAnswer({
      id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-6',
      content: [{ type: 'text', text: 'Hello.' }], stop_reason: 'end_turn',
      usage: { ...ANTHROPIC_INPUT, output_tokens: 55 },
    }),
    streamed: sseAnswer([
      ['message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], usage: { ...ANTHROPIC_INPUT, output_tokens: 1 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 55 } }],
      ['message_stop', { type: 'message_stop' }],
    ]),
    usage: { inputTokens: 12, cacheReadTokens: 4000, cacheWriteTokens: 300, cacheWrite1hTokens: 100, outputTokens: 55 },
  },
  {
    provider: 'Google', host: 'generativelanguage.googleapis.com', path: '/v1beta/models/gemini-3.8-flash:generateContent', model: 'gemini-3.8-flash',
    request: { contents: [{ role: 'user', parts: [{ text: 'Say hello.' }] }] },
    whole: jsonAnswer(gemini('Hello.', GEMINI_USAGE)),
    streamed: sseAnswer([
      [null, gemini('Hel', { promptTokenCount: 1000, cachedContentTokenCount: 200, candidatesTokenCount: 10, totalTokenCount: 1010 })],
      [null, gemini('lo.', GEMINI_USAGE)],
    ]),
    usage: { inputTokens: 850, cacheReadTokens: 200, cacheWriteTokens: 0, outputTokens: 400 },
  },
  chat({
    provider: 'Mistral', host: 'api.mistral.ai', path: '/v1/chat/completions', model: 'mistral-large-latest',
    reported: { prompt_tokens: 640, completion_tokens: 64, total_tokens: 704, prompt_tokens_details: { cached_tokens: 128 } },
    usage: { inputTokens: 512, cacheReadTokens: 128, cacheWriteTokens: 0, outputTokens: 64 },
  }),
  chat({
    provider: 'Groq', host: 'api.groq.com', path: '/openai/v1/chat/completions', model: 'llama-3.3-70b-versatile',
    reported: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120, total_time: 0.1 },
    last: { x_groq: { id: 'g1', usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120, total_time: 0.1 } } },
    usage: { inputTokens: 90, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 30 },
  }),
  chat({
    provider: 'OpenRouter', host: 'openrouter.ai', path: '/api/v1/chat/completions', model: 'anthropic/claude-sonnet-5.6',
    reported: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cost: 0.00123, prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 150 } },
    usage: { inputTokens: 250, cacheReadTokens: 600, cacheWriteTokens: 150, outputTokens: 100 },
  }),
  chat({
    provider: 'Together', host: 'api.together.xyz', path: '/v1/chat/completions', model: 'meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8',
    reported: { prompt_tokens: 210, completion_tokens: 42, total_tokens: 252 },
    usage: { inputTokens: 210, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 42 },
  }),
  chat({
    provider: 'Fireworks', host: 'api.fireworks.ai', path: '/inference/v1/chat/completions', model: 'accounts/fireworks/models/llama4-scout-instruct-basic',
    reported: { prompt_tokens: 333, completion_tokens: 33, total_tokens: 366 },
    usage: { inputTokens: 333, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 33 },
  }),
  chat({
    provider: 'DeepSeek', host: 'api.deepseek.com', path: '/chat/completions', model: 'deepseek-flash',
    reported: {
      prompt_tokens: 2000, completion_tokens: 77, total_tokens: 2077, prompt_cache_hit_tokens: 1500, prompt_cache_miss_tokens: 500,
      prompt_tokens_details: { cached_tokens: 1500 }, completion_tokens_details: { reasoning_tokens: 40 },
    },
    usage: { inputTokens: 500, cacheReadTokens: 1500, cacheWriteTokens: 0, outputTokens: 77 },
  }),
  // 001 US1-3: 20 visible and 300 reasoning tokens; the reasoning is in the total only.
  chat({
    provider: 'xAI', host: 'api.x.ai', path: '/v1/chat/completions', model: 'grok-4.7',
    reported: {
      prompt_tokens: 500, completion_tokens: 20, total_tokens: 820, cost_in_usd_ticks: 37_756_000,
      prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 300 },
    },
    usage: { inputTokens: 400, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 320 },
  }),
  chat({
    provider: 'Perplexity', host: 'api.perplexity.ai', path: '/chat/completions', model: 'sonar-pro',
    reported: { prompt_tokens: 14, completion_tokens: 120, total_tokens: 134, cost: { input_tokens_cost: 0.000042, output_tokens_cost: 0.0018, request_cost: 0.006, total_cost: 0.007842 } },
    running: { prompt_tokens: 14, completion_tokens: 60, total_tokens: 74, cost: { total_cost: 0.006942 } },
    usage: { inputTokens: 14, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 120 },
  }),
  {
    provider: 'Cohere', host: 'api.cohere.com', path: '/v2/chat', model: 'command-a-03-2025',
    request: { model: 'command-a-03-2025', messages },
    whole: jsonAnswer({ id: 'h1', finish_reason: 'COMPLETE', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] }, usage: COHERE_USAGE }),
    streamed: sseAnswer([
      ['message-start', { id: 'h1', type: 'message-start', delta: { message: { role: 'assistant' } } }],
      ['content-delta', { type: 'content-delta', index: 0, delta: { message: { content: { text: 'Hello.' } } } }],
      ['message-end', { type: 'message-end', delta: { finish_reason: 'COMPLETE', usage: COHERE_USAGE } }],
    ]),
    usage: { inputTokens: 40, cacheReadTokens: 5, cacheWriteTokens: 0, outputTokens: 60 },
  },
  chat({
    provider: 'Anyscale', host: 'api.endpoints.anyscale.com', path: '/v1/chat/completions', model: 'mistralai/Mixtral-8x7B-Instruct-v0.1',
    reported: { prompt_tokens: 25, completion_tokens: 75, total_tokens: 100 },
    usage: { inputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 75 },
  }),
  {
    provider: 'AWS Bedrock', host: 'bedrock-runtime.us-east-1.amazonaws.com', path: '/model/us.amazon.nova-pro-v1%3A0/converse', model: 'us.amazon.nova-pro-v1:0',
    request: { messages: [{ role: 'user', content: [{ text: 'Say hello.' }] }] },
    whole: jsonAnswer({ output: { message: { role: 'assistant', content: [{ text: 'Hello.' }] } }, stopReason: 'end_turn', usage: CONVERSE_USAGE, metrics: { latencyMs: 12 } }),
    streamed: awsAnswer([
      ['messageStart', { role: 'assistant' }],
      ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hello.' } }],
      ['messageStop', { stopReason: 'end_turn' }],
      ['metadata', { usage: CONVERSE_USAGE, metrics: { latencyMs: 12 } }],
    ]),
    usage: { inputTokens: 30, cacheReadTokens: 1000, cacheWriteTokens: 800, cacheWrite1hTokens: 300, outputTokens: 628 },
  },
  chat({
    provider: 'HuggingFace', host: 'router.huggingface.co', path: '/v1/chat/completions', model: 'deepseek-ai/DeepSeek-V4',
    reported: { prompt_tokens: 111, completion_tokens: 22, total_tokens: 133 },
    usage: { inputTokens: 111, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 22 },
  }),
]

/**
 * A price for the Anthropic sample and what the sample costs at it, worked out
 * by hand: the same through the proxy and through the gateway (001 US1-6).
 */
export const PRICED = { price: 'anthropic/claude-opus-5-6 input=2 cacheRead=0.2 cacheWrite=2.5 cacheWriteLong=4 output=10', cost: 0.002274 }

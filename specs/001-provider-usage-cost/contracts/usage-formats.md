# Contract: how each provider reports usage

What `readAnswer` (`src/modules/usage.ts`) must understand, read from each provider's API reference or
official SDK types on 2026-12-25. "Prompt" means every input token, cached or not.

## Shapes

| Shape | Uncached input | Cache read | Cache write | Output |
| --- | --- | --- | --- | --- |
| **chat** (`usage.prompt_tokens`) | `prompt_tokens` less cache read and cache write | `prompt_tokens_details.cached_tokens` | `prompt_tokens_details.cache_write_tokens` | the larger of `completion_tokens` and `total_tokens - prompt_tokens`, since some providers report reasoning only in the total |
| **responses** (`usage.input_tokens_details`) | `input_tokens` less cache read and cache write | `input_tokens_details.cached_tokens` | `input_tokens_details.cache_write_tokens`; the long-lived part is `cache_write_tokens_details.ttl_12h_tokens` | `output_tokens` |
| **messages** (`usage.input_tokens`) | `input_tokens` | `cache_read_input_tokens` | `cache_creation_input_tokens`; the long-lived part is `cache_creation.ephemeral_1h_input_tokens` | `output_tokens` |
| **gemini** (`usageMetadata`) | `promptTokenCount` less cache read, plus `toolUsePromptTokenCount` | `cachedContentTokenCount` | not reported | `candidatesTokenCount` plus `thoughtsTokenCount` |
| **cohere** (`usage` in v2, `meta` in v1) | `billed_units.input_tokens` less cache read | `cached_tokens` | not reported | `billed_units.output_tokens` |
| **converse** (`usage.inputTokens`) | `inputTokens` | `cacheReadInputTokens` | `cacheWriteInputTokens`; the long-lived part is the `cacheDetails[]` entry with `ttl: "1h"` (`inputTokens` of that entry) | `outputTokens` |
| **titan** | `inputTextTokenCount` | not reported | not reported | `results[].tokenCount` added up, or `totalOutputTextTokenCount` in a stream |
| **llama** | `prompt_token_count` | not reported | not reported | `generation_token_count` |

A missing, null, negative or non-finite count is 0, except in a stream, where it leaves the value an
earlier event gave: Anthropic's `message_delta` sends null for counts `message_start` already carried.
A difference never goes below 0.

## Samples (SC-001)

One entry per built-in provider, whole and streamed. "SSE" is `text/event-stream` with `data:` lines.

| Provider | Host and path | Whole | Streamed |
| --- | --- | --- | --- |
| OpenAI | `api.openai.com` `/v1/responses` | responses | SSE, `response.completed` carries `response.usage` |
| Anthropic | `api.anthropic.com` `/v1/messages` | messages | SSE, `message_start` carries `message.usage`, the last `message_delta` carries `usage` |
| Google | `generativelanguage.googleapis.com` `/v1beta/models/<model>:generateContent` | gemini, model in `modelVersion` | SSE; also a JSON array `[{...},{...}]` without `alt=sse`. The last chunk holds the running total |
| Mistral | `api.mistral.ai` `/v1/chat/completions` | chat | SSE, last chunk |
| Groq | `api.groq.com` `/openai/v1/chat/completions` | chat | SSE, last chunk, as `usage` or `x_groq.usage` |
| OpenRouter | `openrouter.ai` `/api/v1/chat/completions` | chat, with `usage.cost` | SSE, last chunk |
| Together | `api.together.xyz` `/v1/chat/completions` | chat | SSE, last chunk |
| Fireworks | `api.fireworks.ai` `/inference/v1/chat/completions` | chat | SSE, last chunk |
| DeepSeek | `api.deepseek.com` `/chat/completions` | chat | SSE, last chunk |
| xAI | `api.x.ai` `/v1/chat/completions` | chat, with `usage.cost_in_usd_ticks` | SSE, last chunk |
| Perplexity | `api.perplexity.ai` `/chat/completions` | chat, with `usage.cost.total_cost` | SSE, running total in each chunk |
| Cohere | `api.cohere.com` `/v2/chat` | cohere v2, no model in the answer | SSE, `message-end` carries `delta.usage` |
| Anyscale | `api.endpoints.anyscale.com` `/v1/chat/completions` | chat | SSE, last chunk |
| AWS Bedrock | `bedrock-runtime.us-east-1.amazonaws.com` `/model/<id>/converse` | converse, no model in the answer | AWS event stream (`application/vnd.amazon.eventstream`), the `metadata` frame carries `usage` |
| HuggingFace | `router.huggingface.co` `/v1/chat/completions` | chat | SSE, last chunk |

Further formats of the same providers, each with a case of its own:

- OpenAI `/v1/chat/completions` (chat).
- Google Cloud Code `/v1internal:generateContent`: the gemini object sits under `response`.
- Cohere v1 `/v1/chat`: `meta` on the whole answer; streamed as one JSON object per line, the
  `stream-end` line carrying `response.meta`.
- Bedrock `/model/<id>/invoke`: messages (Claude), converse (Nova), titan or llama, by the fields present.
  `/invoke-with-response-stream`: event-stream `chunk` frames whose payload `{"bytes": "<base64>"}`
  holds one such JSON object each.

## Which model answered

The first of these that is there:

1. the `<id>` of a Bedrock path, URL-decoded; of an ARN only the part after the last `/`, since an ARN
   holds an AWS account number;
2. `model`, `modelVersion`, `message.model`, `response.model` or `response.modelVersion` in the answer;
3. `model` in the request body.

A leading `models/` is dropped.

## Service tier

A tier other than the standard one is reported in lower case, several joined with `+` in this order:

| Where | Standard | Other |
| --- | --- | --- |
| OpenAI, Groq: `service_tier` on the answer or on `response` | `default`, `auto`, `standard`, `on_demand` | `flex`, `priority`, `scale`, `fast`, `performance` |
| Anthropic: `usage.service_tier` | `standard` | `priority`, `batch` |
| Google: `usageMetadata.trafficType`, `usageMetadata.serviceTier` | `ON_DEMAND`, `STANDARD`, a value ending in `UNSPECIFIED` | `ON_DEMAND_PRIORITY` is `priority`, `ON_DEMAND_FLEX` is `flex`, any other value in lower case |
| Bedrock: `serviceTier.type`, or the `x-amzn-bedrock-service-tier` header of `invoke` | `default` | `priority`, `flex`, `reserved` |
| Anthropic: `usage.speed` | `standard` | `fast` |
| Anthropic: `usage.inference_geo` | every value but `us` | `us` |

A null or missing value is standard. In a stream the last value counts: a request for `auto` is
answered with the tier that served it.

## Cost the provider states

In US dollars: `usage.cost` when it is a number (OpenRouter), `usage.cost.total_cost` (Perplexity),
`usage.cost_in_usd_ticks` divided by 10^10 (xAI). Used for those three providers only: another
endpoint's `cost` field has no unit llm-fw knows.

## When there is no usage

| Reason | When |
| --- | --- |
| `not readable` | the body does not decode, expands past 16 MB, or is neither JSON nor a stream with events |
| `cut off` | a stream with no final usage that carries an `error` event or an event-stream exception, or an Anthropic stream with `message_start` and no usage in a `message_delta` |
| `no usage reported` | any other answer without usage |

## Sources

- OpenAI: https://unpkg.com/openai@latest/resources/completions.d.ts and https://unpkg.com/openai@latest/resources/responses/responses.d.ts
- Anthropic: https://unpkg.com/@anthropic-ai/sdk@latest/resources/messages/messages.d.ts
- Google: https://unpkg.com/@google/genai@latest/dist/genai.d.ts
- Groq: https://unpkg.com/groq-sdk@latest/resources/chat/completions.d.ts
- Cohere: https://docs.cohere.com/openapi/cohere-api.json
- Bedrock: https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_TokenUsage.html, https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStreamMetadataEvent.html and the Titan and Llama parameter pages of the Bedrock user guide
- xAI: https://docs.x.ai/developers/cost-tracking.md and https://docs.x.ai/developers/advanced-api-usage/prompt-caching/usage-and-pricing.md
- OpenRouter: https://openrouter.ai/docs/cookbook/administration/usage-accounting.md
- Perplexity: https://docs.perplexity.ai/docs/getting-started/pricing.md
- Mistral: https://docs.mistral.ai/inference/conversations/advanced/prompt-caching.md
- DeepSeek: https://api-docs.deepseek.com/api/create-chat-completion
- Together, Fireworks, Anyscale, HuggingFace: OpenAI-compatible chat endpoints

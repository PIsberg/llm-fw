# Research: Provider Costs

Usage formats are in contracts/usage-formats.md. This page holds what the plan's decisions do not.

## R1: Where the published prices are

Read on 2026-12-25. Each page answers without a login, so the list can be redone at any release.

| Provider | Page | What the price entry must express |
| --- | --- | --- |
| OpenAI | https://developers.openai.com/api/docs/pricing.md | long-prompt rates above 272,000 tokens; two cache-write lifetimes |
| Anthropic | https://platform.claude.com/docs/en/about-claude/pricing.md | five-minute and one-hour cache writes; Haiku 5.5 has a second rate above 100,000 tokens |
| Google | https://ai.google.dev/gemini-api/docs/pricing.md.txt | two Flash models change price on 2027-01-01 (D4) |
| Mistral | https://docs.mistral.ai/inference/pricing.md | nothing further |
| DeepSeek | https://api-docs.deepseek.com/quick_start/pricing | peak hours at twice the price (D1) |
| xAI | https://docs.x.ai/developers/pricing.md | second rate from 200,000 tokens, so `above=199999` |

## R2: One reader for both modules

`parseUsage` serves the Usage Meter and the response cache. `readAnswer` becomes the reader and `parseUsage`
returns its usage, so FR-006 holds by construction and the Usage Meter gets the corrections too.
`responseEvents` stays as it is: detection learns tool calls from it, and a change there could move a verdict.

## R3: Seeing the answers nobody captured

`tapResponse` gives null for an answer the client left or one over the capture limit, and a failed
forward throws past `observeResponse`. Neither reaches a module today, so FR-004 needs one new hook,
`observeUnread`, called where `observeResponse` is not.

## R4: Limits to document

- Cohere describes `cached_tokens` as prompt tokens that hit the cache and does not say whether
  `billed_units.input_tokens` includes them. They are taken as included, as with every other provider that has the field.
- Google announces a cache-write charge for Gemini 4 models from 2027-01-12. The usage it documents has no
  cache-write count, so that part of the cost cannot be seen.
- An answer that llm-fw's response checks withhold reaches the client as an error, so it adds nothing
  (FR-005), though the provider bills it.
- Bedrock models called through `invoke` with a body other than Claude, Nova, Titan or Llama count as
  "no usage reported".

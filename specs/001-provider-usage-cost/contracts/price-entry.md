# Contract: a price entry

One line of text, in `modules.providerCosts.prices` (config file or dashboard) and in the shipped list:

```text
<provider>/<model> [tier=<name>] [from=<YYYY-MM-DD>] input=<n> [cacheRead=<n>] [cacheWrite=<n>] [cacheWriteLong=<n>] output=<n> [above=<tokens> input=<n> ... output=<n>]
```

```text
custom/llama-4-70b input=0.20 output=0.60
openai/gpt-example input=2.50 cacheRead=0.25 output=15 above=272000 input=5 cacheRead=0.50 output=22.50
anthropic/claude-example tier=fast input=30 output=150
```

- Rates are US dollars per million tokens: digits with an optional decimal part, 0 or more.
- `<provider>` is the provider's name in lower case with `-` for a space (`openai`, `aws-bedrock`), or
  `custom` for an endpoint the user added. It ends at the first `/`.
- `<model>` is 1 to 100 of the characters FR-020 allows, matched exactly, case included.
- An omitted `cacheRead` or `cacheWrite` is the `input` rate; an omitted `cacheWriteLong` is the `cacheWrite` rate.
- `tier` names a non-standard service tier as contracts/usage-formats.md reports it. Without it the
  entry is the standard rate.
- `from` is the first day, in UTC, on which the entry applies.
- `above` starts a second set of rates, for a prompt (uncached input, cache reads and cache writes
  together) of more than that many tokens. It prices the whole answer. It needs its own `input` and
  `output`, and its omitted cache rates follow the rule above within the set.
- Fields are separated by spaces, in the order shown. There is no comma: the dashboard splits a list on commas.
- Of two entries for the same provider, model, tier and `from`, the later one counts.

## Refusal

An invalid entry is refused whole, with its text and what is wrong:

```text
"openai/gpt-example input=-1 output=2": input must be a number of 0 or more
```

The other cases say, in the same place: `must start with <provider>/<model>`, `unknown provider <name>`,
`model must be 1 to 100 of the characters A-Z a-z 0-9 . _ : / @ -`, `unknown field <name>`, `input is missing`,
`output is missing`, `from must be a date like 2027-01-01`, `above must be a whole number above 0`.

| Where it is read | What happens |
| --- | --- |
| at start, from a config file | llm-fw does not start; the message starts `llm-fw: modules.providerCosts.prices holds` |
| a config file changed while it runs | the change is not applied, the message is logged, the prices in use stay |
| `POST /api/modules` | 400 with `{"error": "prices: <message>"}`, the prices in use stay |

## The shipped list

Standard rates, by these pages, all readable without a login:

| Provider | Page | Beyond plain rates |
| --- | --- | --- |
| OpenAI | https://developers.openai.com/api/docs/pricing.md | second rates above 272,000 tokens (`above=272000`); 30-minute cache writes are `cacheWrite`, 12-hour ones `cacheWriteLong` |
| Anthropic | https://platform.claude.com/docs/en/about-claude/pricing.md | five-minute cache writes are `cacheWrite`, one-hour ones `cacheWriteLong`; Claude Haiku 5.5 has second rates above 100,000 tokens (`above=100000`) |
| Google | https://ai.google.dev/gemini-api/docs/pricing.md.txt | `gemini-3.8-flash` and `gemini-3.6-flash` change price on 2027-01-01 (`from=2027-01-01`) |
| Mistral | https://docs.mistral.ai/inference/pricing.md | |
| DeepSeek | https://api-docs.deepseek.com/quick_start/pricing | peak hours at a higher price (`tier=peak`, below) |
| xAI | https://docs.x.ai/developers/pricing.md | second rates from 200,000 tokens (`above=199999`) |

## Which price an answer gets

1. a user entry for the provider, model and tier;
2. the cost the provider stated (contracts/usage-formats.md);
3. a shipped entry for the provider, model and tier;
4. none: "no price".

In 1 and 3 the model's exact name is tried first, then the name without a date at its end
(`-20261225`, `@20261225` or `-2026-12-25`). Of entries that differ only in `from`, the latest one that has
begun counts; an entry without `from` has always begun.

DeepSeek reports no tier but charges by the hour. In step 3 an answer of its that ends Monday to Friday
from 01:00 to 04:00 or from 06:00 to 10:00 UTC (the end hour excluded) takes the shipped entry with
`tier=peak`. A user entry for DeepSeek without a tier covers every hour.

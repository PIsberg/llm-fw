# Contract: Provider Costs module, card and API

## Module

Id `provider-costs`, name `Provider Costs`. Config key `modules.providerCosts`:

| Option | Default | Environment | Live |
| --- | --- | --- | --- |
| `enabled` | `true` | `LLM_FW_PROVIDER_COSTS_ENABLED` | yes |
| `prices` | `[]`, entries by contracts/price-entry.md | none | yes |

The provider's name is that of `src/config/providers.ts: AI_PROVIDERS`, or `Custom` for any other host.

## Card

`GET /api/modules` gives the module's entry three additions:

- `tables`: three objects `{ title, columns, rows, notes }`, all strings, titled `Today`, `Last 7 days` and
  `Last 30 days`; each period includes today.
- `detail`: `An estimate at list price, not an invoice. Flat subscriptions are not billed this way. Shipped prices read <date>.`,
  and, when an answer of the last 30 days had no usage, ` Switch on the Stream Usage Reporter to have streams report usage.`
  `<date>` is the oldest read date in the shipped list.
- `clearPath`: `/api/provider-costs`.

Columns: `Provider`, `Model`, `Answers`, `Input`, `Cache read`, `Cache write`, `Cache write (long)`, `Output`, `Cost`.
`Input` is the uncached part and `Cache write` the short-lived part, so the five token columns add up to
every token. Numbers have `,` between thousands.

| Cost cell | When |
| --- | --- |
| `$0.0105` | priced; two to four decimals |
| `<$0.0001` | priced above 0 and below that |
| `no price` | no answer in the row had a price |
| `$1.23 + 1,000 tokens without a price` | some had |
| any of the priced forms, then ` (your price)` | a user's price was used in the row |

Rows run from the highest cost to the lowest, then those without a price by tokens. The last row is
`Total` with an empty model. Without answers `rows` is empty and `notes` is `["No answers yet"]`.

`notes` otherwise holds, when they apply, `1,000 tokens have no price and are not in the total` and one line
per provider and reason, `OpenAI: 2 answers not measured (no usage reported)` (`1 answer` for one).

The dashboard shows every table without a further click, and a `Clear figures` button that asks for a
second click and then sends `DELETE` to `clearPath`.

## API

Under the dashboard's access rules (token, same origin, JSON content type on `DELETE`).

`GET /api/provider-costs` answers 200:

```json
{
  "note": "An estimate at list price, not an invoice. Flat subscriptions are not billed this way.",
  "pricesRead": "2026-12-25",
  "days": [
    {
      "day": "2026-12-25",
      "rows": [
        {
          "provider": "Anthropic", "model": "claude-example", "answers": 3,
          "input": 1000, "cacheRead": 10000, "cacheWrite": 0, "cacheWriteLong": 0, "output": 500,
          "cost": 0.0135, "unpricedTokens": 0, "userPrice": false
        }
      ],
      "unmeasured": [{ "provider": "OpenAI", "reason": "no usage reported", "answers": 2 }]
    }
  ]
}
```

`days` runs from the oldest to the newest, at most 90 days old, days without answers left out. `cost` is US
dollars, unrounded, and `null` when no answer in the row had a price.

`DELETE /api/provider-costs` deletes every figure, saved ones included, and answers 200 `{"ok": true}`.

Both answer 404 `{"error": "provider costs is not available"}` when the module is not there.

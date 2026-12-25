# Data model: Provider Costs

## Saved figures

`<LLM_FW_DIR>/provider-costs.json`, written by `CostLedger` (`src/modules/costLedger.ts`):

```json
{ "version": 1, "days": [ { "day": "2026-12-25", "rows": [], "unmeasured": [] } ] }
```

`days` holds the same objects as `days` in contracts/provider-costs.md. FR-019 allows no other field.

| Rule | Value | From |
| --- | --- | --- |
| Day | the machine's local date when the answer ended | Edge Cases |
| Row key | provider and model, unique within a day | FR-015 |
| Pairs in a day | 500; a new pair after that is added to the row `other` / `other` | FR-020 |
| Model name outside the allowed characters, empty, or over 100 characters | `other` under its provider | FR-020 |
| Age | kept while the day is at most 90 days before today; checked when a figure is added, read or loaded | FR-018 |
| Write | at most 5 seconds after a change, and on a normal stop; to `.tmp`, then renamed | SC-007 |
| Load | missing file: empty, no warning. Anything that does not match this page: empty, one warning | US4-5 |

## Price

`Price` (`src/modules/prices.ts`) is a parsed entry: `provider`, `model`, `tier` (empty for standard), `from`
(empty for always), `rates`, optional `above` (`tokens`, `rates`). `Rates` holds `input`, `cacheRead`, `cacheWrite`,
`cacheWriteLong` and `output` in US dollars per million tokens. `PriceSource` is one provider's shipped list:
`provider`, `source` (URL), `read` (date), `prices` (entries).

The cost is worked out when the answer is measured and only the amount is saved, so FR-014 needs nothing more.

# Implementation Plan: Provider usage and cost

**Branch**: `001-provider-usage-cost` | **Date**: 2026-12-25 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/001-provider-usage-cost/spec.md`

## Summary

A read-only gateway module, `provider-costs`, on the path the Usage Meter already uses: the proxy and the
gateway hand it a copy of each answer after the client has it. Four new files do the work:

- `src/modules/prices.ts` parses price entries, finds the price of an answer and works out its cost.
- `src/modules/priceList.ts` is the shipped list, as data.
- `src/modules/costLedger.ts` adds up, keeps and saves the daily figures.
- `src/modules/builtin/providerCosts.ts` joins them and gives the card and the report.

The usage reader both modules share (`src/modules/usage.ts`) learns the formats it misreads today. One new
module hook covers the answers no module sees today (research.md R3). The dashboard gets tables on a
module card, one route and one button.

## Technical Context

**Language/Version**: TypeScript, strict, ESM, Node 22+

**Primary Dependencies**: none new. Reused: `src/proxy/contentEncoding.ts: decodeContentEncoding`,
`src/detection/mcp/eventStream.ts: EventStreamDecoder`, `src/config/providers.ts: identifyService`

**Storage**: `<LLM_FW_DIR>/provider-costs.json` (contracts/provider-costs.md, Saved figures)

**Testing**: vitest (unit and e2e configs), Playwright for the card

**Target Platform**: Windows, macOS, Linux; the proxy and the gateway

**Project Type**: single project

**Performance Goals**: SC-005, under 50 ms for a 1 MB answer, after the client has it

**Constraints**: no network (FR-010), no change to traffic (FR-021), at most 500 provider and model pairs a day for 91 days

**Scale/Scope**: 15 providers, about 100 shipped prices, 4 new source files

## Constitution Check

| Rule | Tasks |
| --- | --- |
| I. The gate passes | No task: spec-gatekeeper runs the four gates before the pull request, and CI runs them again |
| II. Test first, observable behaviour; a proxy change adds a `test/proxy/*.e2e.test.ts` case | Every implementation task follows its test tasks; T018 is the proxy case |
| III. No threshold moves; a verdict change cuts `RULESET_VERSION` | T012, T021: no verdict changes (R2), so only `RULESET_DIGEST` is re-pinned, because it covers `src/config/config.ts` |
| IV. Prompt text, tool results and credentials are not logged | T010 (saved file and log), T008 (what is saved) |
| V. Five edits for a config key; `BUILTINS` entry, switch, warm options, fails open, on only if read-only | T011, T012, T016 (fails open), T020, T027 |
| VI. Docs and changelog in the same change; numbers, not adjectives; generated text by its generator | T012 (`npm run config:reference`), T027 |
| Engineering constraints: strict ESM, structure by domain, configuration fails fast | T020, T021 (a bad price stops the start), all file paths |

Not applicable: III's corpus rule (no detection miss is fixed); IV's proxy auth, token comparison and
detection rules (none of that code changes) and its replay rule (the module produces no response); V's
new-dependency rule (none is added).

## Project Structure

```text
specs/001-provider-usage-cost/
  spec.md  plan.md  research.md  data-model.md  tasks.md  checklists/
  contracts/usage-formats.md  contracts/price-entry.md  contracts/provider-costs.md

src/modules/usage.ts                     readAnswer; parseUsage on top of it
src/modules/prices.ts                    new
src/modules/priceList.ts                 new
src/modules/costLedger.ts                new
src/modules/builtin/providerCosts.ts     new
src/modules/types.ts, registry.ts        observeUnread, tables, clearPath, BUILTINS, price check
src/types.ts, src/config/config.ts, src/config/hotReload.ts, src/detection/ruleset.ts
src/proxy/proxy.ts, src/gateway/gateway.ts
src/dashboard/server.ts, src/dashboard/ui.ts
src/cli/start.ts, src/cli/uninstall.ts
```

Tests mirror these paths under `test/`; tasks.md names each file.

## Decisions

### D1: DeepSeek charges double in peak hours but its answers do not say so. Which price applies?

Answer (2026-12-25): A, as recommended

- **A (recommended): the peak price in the published peak hours, the normal price otherwise**
  Peak is Monday to Friday 01:00 to 04:00 and 06:00 to 10:00 UTC. DeepSeek exempts Chinese public holidays;
  llm-fw does not know them, so on those days a cost can be up to twice too high. T004 to T007.
  Spec: under Edge Cases: add "- DeepSeek charges more in its published peak hours: an answer that ends in them is priced at the peak rate. The Chinese public holidays it exempts are treated as ordinary weekdays, so a cost on those days can be too high."
- **B: always the normal price**
  Peak-hour answers show half of what they cost. Removes the peak rule from T004 to T007.
- **C: always the peak price**
  Answers outside peak hours, 133 of 168 hours a week, show twice what they cost.

### D2: Does the shipped list hold fast, flex and priority rates too?

Answer (2026-12-25): A, as recommended

- **A (recommended): no, standard rates only**
  Answers from Claude Code's fast mode, Codex's fast mode, flex or US-only Anthropic processing show their
  tokens with no price until the user adds an entry with `tier=`. The total names those tokens.
  Spec: under Assumptions: add "- The shipped list holds standard rates. Batch, flex, priority, fast and regional rates have no price until the user adds one."
- **B: also Anthropic fast mode and OpenAI fast and flex**
  These answers are priced from the start. Adds the two providers' tier tables to T007, to be re-read at each release.

### D3: Embedding, reranking, image and audio calls never reach the modules. Measure them?

Answer (2026-12-25): A, as recommended

- **A (recommended): no, and say so in the documentation**
  They stay forwarded and uncounted, as with the Usage Meter.
  Spec: under Out of Scope: add "- Embedding, reranking, image and audio calls: they add nothing and are not counted as unmeasured."
- **B: yes**
  Needs a second path past the request parsers in both the proxy and the gateway, prices for those models
  and per-image and per-minute units: about one more round.

### D4: Google has announced new prices from 2027-01-01 for two Flash models. How does the list handle that?

Answer (2026-12-25): A, as recommended

- **A (recommended): an entry can carry a start date, and the list holds both prices**
  gemini-3.8-flash and gemini-3.6-flash double on 2027-01-01 and switch by themselves, without a release. Users can date their
  own entries too. One optional field, `from=`, in T004 to T007.
  Spec: under Edge Cases: add "- A provider has announced a price change for a coming day: the list can hold both prices, and an answer takes the one in force on the day it ends, in UTC."
- **B: today's prices only**
  From 2027-01-01 those two models show half their cost until a release with new prices is installed.

### D5: How does a user write a price?

Answer (2026-12-25): A, as recommended

- **A (recommended): one line of text per price, for example `custom/llama-4-70b input=0.20 output=0.60`**
  The dashboard's list field, the config file and the live reload take it as they are. A missing cache rate
  charges those tokens at the input rate, so a gap overstates a cost instead of hiding it.
  Spec: under Assumptions: add "- A price without a cache rate charges those tokens at its input rate."
- **B: a structured object per price in the config file**
  Easier for other programs to write, but the dashboard needs an editor of its own: about one more slice.

### D6: OpenAI bills cache writes kept 12 hours apart from those kept 30 minutes. Where do they go?

Answer (2026-12-25): A, as recommended

- **A (recommended): 12 hours counts as long-lived, together with Anthropic's one hour**
  Each provider has only one long lifetime, so nothing is mixed within a row. The column is called `Cache write (long)`.
  Spec: FR-003: "- **FR-003**: It MUST count uncached input, cache reads, cache writes (short-lived and one-hour apart)" becomes "- **FR-003**: It MUST count uncached input, cache reads, cache writes (short-lived apart from long-lived, an hour or more)"
- **B: a column of its own**
  A tenth column that only OpenAI fills. Changes T001 to T015.

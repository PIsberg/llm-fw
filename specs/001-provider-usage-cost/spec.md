# Feature Specification: Provider usage and cost

**Feature Branch**: `001-provider-usage-cost`

**Created**: 2026-12-25

**Status**: Draft

**Input**: User description: "implement a new module that can measure token usage and cost from each of the major providers we have support for"

## Clarifications

### Session 2026-12-25

- Q: Where should prices come from? → A: A list shipped with llm-fw that the user can add to or override
- Q: How should this relate to the existing Usage Meter? → A: A new module beside it
- Q: Which providers should have shipped prices? (Tokens are measured for all 15 either way.) → A: OpenAI, Anthropic, Google, Mistral, DeepSeek and xAI
- Q: How long should figures be kept? → A: 90 days, across restarts

## Overview

llm-fw sees every answer its built-in providers send, and each answer says how many tokens it used.
Today only the Usage Meter reads that. It keeps one total for all providers together, names no
model, shows no money, and starts from zero at every restart. It also misreads some providers.
Checked on 2026-12-25 with sample answers: a Cohere chat answer and a Bedrock Converse answer each
count as 0 tokens, and a Gemini answer with 20 visible and 300 thinking tokens counts as 20.

This feature adds a module, **Provider Costs**, that shows what each provider and model used and
what that costs in US dollars, and that says plainly what it could not measure or price.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - See what each provider and model costs (Priority: P1)

A developer whose tools call several providers opens the dashboard and sees, per provider and
model, the tokens used and what they cost, for today, the last 7 days and the last 30 days.

**Why this priority**: This is the request. Everything else supports it.

**Independent Test**: Send one answer of known usage from each built-in provider through llm-fw and
compare the card with the known counts and a cost worked out by hand.

**Acceptance Scenarios**:

1. **Given** the module is on and the price list holds a model at $3 per million input tokens and
   $15 per million output tokens, **When** that model answers with 1,000 uncached input tokens and
   500 output tokens, **Then** its row shows 1,000 input, 500 output and a cost of $0.0105.
2. **Given** a model whose cache reads cost $0.30 per million, **When** an answer reports 10,000
   cache-read tokens, **Then** they are shown as cache reads and add $0.003, not the full input price.
3. **Given** a provider that reports reasoning tokens apart from the visible output, **When** an
   answer has 20 visible and 300 reasoning tokens, **Then** 320 output tokens are counted and priced.
4. **Given** answers from two providers, **When** the user opens the card, **Then** each provider and
   model has its own row, the most expensive first, and the total equals the sum of the rows.
5. **Given** the same answer sent once streamed and once whole, **When** both are measured, **Then**
   both add the same tokens and the same cost.
6. **Given** the same answer passing the proxy and passing the gateway, **When** both are measured,
   **Then** both add the same tokens and the same cost.

---

### User Story 2 - Trust the total (Priority: P1)

The user can tell whether the total is complete. A model without a price, or an answer without
usage, is named rather than counted as free.

**Why this priority**: A total that silently leaves traffic out is worse than none: the user budgets on it.

**Independent Test**: Send one answer from a model with no price and one that reports no usage, and
check that the card names both and that the total does not claim to include them.

**Acceptance Scenarios**:

1. **Given** a model that is not in the price list, **When** it answers with 1,000 tokens, **Then**
   its row shows the tokens and "no price", and the total says that 1,000 tokens are not priced.
2. **Given** a streamed answer that carries no usage, **When** it ends, **Then** the provider's count
   of unmeasured answers goes up by 1 with the reason "no usage reported", and the card names the
   Stream Usage Reporter as the way to get it.
3. **Given** an answer the client abandoned half way, **When** the connection closes, **Then** it
   counts as unmeasured with the reason "cut off".
4. **Given** an answer the provider says it served at a non-standard rate (batch, flex, priority or
   fast), **When** the price list has no rate for it, **Then** its tokens are shown and its cost is
   "no price", never the standard price.
5. **Given** a user on a flat subscription, **When** they read the card, **Then** it says the cost is
   an estimate at list price and not an invoice.

---

### User Story 3 - Correct or add a price (Priority: P2)

The user has a negotiated rate, a self-hosted model, or a model released after the installed version,
and enters its price.

**Why this priority**: Prices change more often than llm-fw is released, so a shipped list alone goes stale.

**Independent Test**: Add a price for an unlisted model while llm-fw runs, send an answer from it and
see its cost.

**Acceptance Scenarios**:

1. **Given** a model shown as "no price", **When** the user adds its price, **Then** the next answer
   from it is priced without a restart.
2. **Given** a model in the shipped list, **When** the user enters another price for it, **Then** the
   user's price is used and the row says so.
3. **Given** a price that is negative or not a number, **When** llm-fw reads it, **Then** it is
   refused with a message that names the entry, and the prices in use stay as they were.
4. **Given** answers already measured, **When** a price changes, **Then** their recorded cost does not.

---

### User Story 4 - Keep the history (Priority: P3)

The user restarts llm-fw or the machine and still sees last week's figures, and can fetch them from a
script.

**Why this priority**: The view is useful within one run; keeping it makes it useful for budgeting.

**Independent Test**: Measure an answer, restart, and compare the figures; fetch them from a script.

**Acceptance Scenarios**:

1. **Given** measured answers, **When** llm-fw stops normally and starts again, **Then** every figure is unchanged.
2. **Given** figures from 91 days ago, **When** a new day is recorded, **Then** they are gone and those
   from 90 days ago remain.
3. **Given** a caller allowed to read the dashboard's data, **When** it asks for the figures, **Then**
   it gets the numbers the card shows, per day, provider and model; any other caller is refused.
4. **Given** recorded figures, **When** the user clears them, **Then** the card is empty and stays so after a restart.
5. **Given** the saved figures are missing or damaged, **When** llm-fw starts, **Then** it starts with
   none, logs one warning if they were damaged, and works.

### Edge Cases

- An answer llm-fw produced itself (a block, or a repeat from its own response cache) adds nothing: the provider did not bill it.
- An answer with an error status, a token-counting call or a model listing adds nothing and is not "unmeasured".
- An answer too large or too damaged to read counts as unmeasured with the reason "not readable".
- An endpoint the user added (a self-hosted model) is listed as a custom provider, with "no price" until the user adds one.
- The name in an answer is a dated version of a listed model: it takes that model's price. A name that is only similar does not.
- A model name with unusual characters or more than 100 characters is shown as "other", so what a client or provider sends cannot distort the page or the saved figures.
- More than 500 provider and model pairs in one day: the rest are added up under "other", so the totals stay right.
- An answer that ends after midnight counts on the day it ended, in the machine's local time.
- The module is switched off and on again: nothing is measured in between and earlier figures stay.
- DeepSeek charges more in its published peak hours: an answer that ends in them is priced at the peak rate. The Chinese public holidays it exempts are treated as ordinary weekdays, so a cost on those days can be too high.
- A provider has announced a price change for a coming day: the list can hold both prices, and an answer takes the one in force on the day it ends, in UTC.

## Requirements *(mandatory)*

### Functional Requirements

**Measuring**

- **FR-001**: llm-fw MUST offer Provider Costs as a module of its own, with its own switch and card,
  beside the Usage Meter. It MUST be on by default, since it only reads, and switch without a restart.
- **FR-002**: The module MUST measure every successful model answer, whole or streamed, that passes the
  proxy or the gateway, from each of the 15 built-in providers: OpenAI (with Azure OpenAI), Anthropic,
  Google (Gemini, Vertex AI and Cloud Code), Mistral, Groq, OpenRouter, Together, Fireworks, DeepSeek,
  xAI, Perplexity, Cohere, Anyscale, AWS Bedrock and HuggingFace; and from endpoints the user added.
- **FR-003**: It MUST count uncached input, cache reads, cache writes (short-lived apart from long-lived, an hour or more)
  and output including reasoning, each equal to what the provider reported, and no token twice.
- **FR-004**: Each successful model answer MUST be counted exactly once, as measured or as unmeasured
  with one reason: "no usage reported", "cut off" or "not readable".
- **FR-005**: Answers made by llm-fw, answers with an error status, token-counting calls and model
  listings MUST add nothing.
- **FR-006**: For the same answer, Provider Costs and the Usage Meter MUST report the same token counts.

**Pricing**

- **FR-007**: The cost of an answer MUST be the sum, over the kinds in FR-003, of tokens times that
  model's price for that kind, in US dollars.
- **FR-008**: When the provider's answer states its own cost in US dollars, that cost MUST be used
  instead, except where the user entered a price for the model.
- **FR-009**: llm-fw MUST ship a price list for the current text models of OpenAI, Anthropic, Google,
  Mistral, DeepSeek and xAI. Each price MUST carry its public source and the date it was read, and the
  card MUST show the list's date.
- **FR-010**: Pricing MUST make no network request.
- **FR-011**: Users MUST be able to add a price, or replace a shipped one, per provider and model,
  effective on the next answer without a restart. An invalid price MUST be refused with a message naming the entry.
- **FR-012**: A price MUST be able to state a second set of rates for prompts above a given size, and
  an answer whose prompt is above that size MUST be priced at it.
- **FR-013**: A model without a price, or an answer at a non-standard rate the list does not hold, MUST
  show its tokens with "no price". It MUST never be shown as $0, nor be priced from a similar name.
- **FR-014**: The cost of an answer MUST be fixed when it is measured; a later price change MUST NOT alter it.

**Showing and keeping**

- **FR-015**: The card MUST show, for today, the last 7 days and the last 30 days, one row per provider
  and model with answers, tokens of each kind and cost, the most expensive first, then the total cost,
  the tokens without a price and the unmeasured answers per provider and reason.
- **FR-016**: The card and the documentation MUST say that the cost is an estimate at list price, not
  an invoice, and that flat subscriptions are not billed this way.
- **FR-017**: The same figures MUST be available to scripts, per day, provider and model, under the
  same access rules as the dashboard's other data.
- **FR-018**: Daily figures MUST be kept across restarts for 90 days and then deleted, and users MUST be able to clear them.
- **FR-019**: Only provider names, model names, days, counts, reasons and amounts MUST be stored or
  logged: no prompt or answer text, credentials, client addresses or session identifiers.
- **FR-020**: Model names MUST be limited to letters, digits and `. _ : / @ -`, at most 100 characters,
  and a day to 500 provider and model pairs; anything beyond MUST be added up under "other".

**Safety**

- **FR-021**: The module MUST NOT change any request or answer, nor delay an answer, and a failure in it
  MUST NOT reach the client.
- **FR-022**: The documentation MUST describe the module, how to add a price, what is stored and where,
  and the limits under Out of Scope.

### Key Entities

- **Usage record**: one day, provider and model; answers, tokens of each kind, cost, tokens without a price.
- **Unmeasured count**: one day, provider and reason; number of answers.
- **Price**: provider and model; a rate per million tokens for each kind, optionally a second set above
  a prompt size; where it came from (shipped, with source and date, or the user).

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: For a sample answer in the documented format of each of the 15 built-in providers, whole
  and streamed, 100% of the token counts equal those in the answer.
- **SC-002**: The cost of each priced sample is within $0.000001 of the cost worked out by hand.
- **SC-003**: Over a mixed run of at least 100 successful answers, measured plus unmeasured equals the number sent.
- **SC-004**: With the module on, the client receives exactly the same bytes as with it off, for every sample in SC-001.
- **SC-005**: Measuring a 1 MB answer takes less than 50 ms, and the client has the whole answer before it starts.
- **SC-006**: From opening the dashboard, a user reaches the cost of their most expensive model over the last 7 days in at most 2 clicks.
- **SC-007**: After a normal stop no figures are lost; after a crash, at most the last 5 seconds' worth.

## Assumptions

- "Major providers we have support for" means the 15 in llm-fw's built-in list.
- Providers report usage in their answers. Where one leaves it out, llm-fw says so and does not estimate.
- All shipped prices are in US dollars, the currency the six providers publish.
- Azure OpenAI is priced as OpenAI, and Gemini on Vertex AI as Gemini, unless the user enters another price.
- One llm-fw installation keeps its own figures; several are not added together.
- The shipped list holds standard rates. Batch, flex, priority, fast and regional rates have no price until the user adds one.
- A price without a cache rate charges those tokens at its input rate.

## Out of Scope

- Budgets, alerts or blocking on cost. The existing token quotas stay as they are.
- Figures per tenant, client, project or API key.
- Charges that are not per token (web search, images, audio minutes, storage), taxes, credits and discounts.
- Results collected from a provider's batch service, and live voice sessions.
- Reading a provider's billing account or invoices.
- Embedding, reranking, image and audio calls: they add nothing and are not counted as unmeasured.

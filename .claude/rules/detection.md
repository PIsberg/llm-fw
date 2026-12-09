# Rule: detection

Read when touching anything under `src/detection/`, a threshold, or the corpus.

## The accuracy gate

`test/detection/accuracy.eval.test.ts` runs the cheap pipeline (heuristic plus
embedding, judge off) against `test/detection/fixtures/corpus.json` and asserts
precision >= 95%, overall recall >= 80%, and per-attack-category recall >= 60%.
It is part of `npm run test:run`, so it already gates every PR.

**Grow the corpus, not the thresholds.** If your change fixes a miss, add the
example that exposed it to `corpus.json` rather than only fixing the one case
you hit. If a threshold itself genuinely needs to move, say so explicitly in the
PR with the measured before and after. Never lower one silently to go green.

## Held-out splits stay unread

`heldout`, `safeguard-prompt-injection`, `deepset-prompt-injections`,
`gandalf-ignore-instructions`, `injecagent`, `jailbreak-classification`,
`multilingual-injections` and the multi-turn splits (`safemt-attack-600`,
`multiturn-cipher`, `oasst1-multiturn`) measure attacks nobody fitted a rule
to. `jailbreak-classification`, `multilingual-injections` and the multi-turn
splits are the ones no rule has ever been tuned on: never open their rows;
they are reported in aggregate only. When a held-out row exposes a miss, write fresh variants of its shape
into `corpus.json` and the tests; do not open further held-out rows to tune
the rule. A row you did read, to write a rule or to check a narrowed one
still blocks it, goes into `test/eval/lib/seenRows.ts` in the same PR.
`npm run recall:floor` reports every split on all rows (the floor) and on
unseen rows (the number to quote for generalisation); 22 rows were read on
2026-10-26 alone.

## The three stages

1. **Heuristic** (`src/detection/heuristic.ts`) plus multi-candidate
   normalization. Cheap, deterministic, runs on every request.
2. **Embedding similarity** (`src/detection/embedding.ts`), model
   `Xenova/multilingual-e5-small`, loaded eagerly by `llm-fw start` before any
   listener binds, then resident for the process lifetime, on a worker thread
   (`detection.workerInference`, on by default, and since #869 also the response
   moderation classifier and Whisper; a worker that cannot start falls
   back to the main thread and never disables the stage). A test that mocks the
   model sets the flag false: a worker thread does not see `vi.mock`. The cosine
   gate is calibrated; changing it invalidates published benchmark numbers.
   Nothing here waits without a bound. A model load gives up at
   `detection.modelLoadTimeoutMs` with the outcome a failed load has, and a worker
   that stops answering fails what it holds so `detection.failMode` applies. Pinned
   by `test/detection/inferenceHangs.test.ts`.
3. **Judge LLM** via Ollama (`src/detection/judge.ts`). Off by default,
   asynchronous by default, and never fatal: a failed call returns `ERROR` and
   the pipeline continues.

Prefer closing a miss additively in stage 1 over recalibrating stage 2. A regex
gap is a local fix; a threshold move is a global one.

## The agents' own markup

Claude Code and Codex wrap their own text in markup, and the classifier mistakes
the tags for injection. `src/detection/clientTags.ts` is GENERATED from the
Claude Code binary by `npm run client-tags`: never edit it by hand. When the
scheduled Client Tags workflow fails on a `skill listing:` line, the release
reworded the sentence its skill listing starts with: update `SKILL_LISTING`
in `src/modules/builtin/toolFilter.ts` and its tests (no ruleset cut, the
Tool Filter is not detection). When it fails on a `fixed text no longer in
the bundle:` line, a release reworded or dropped a sentence
`src/detection/clientEnvelopes.ts` matches exactly (`CLAUDE_CODE_FIXED_TEXT`,
#1011): an exact match on it now fails silently and the frame is scored whole.
Read the release for the new wording, match it with a test (keep the old
wording while older releases are in use), update the list and cut the ruleset. A line
added to `HARNESS_FIXED_LINES` joins the list by itself; if the bundle
composes it (a tool name, an optional clause), name it and give its pieces
in `HARNESS_LINE_PIECES`, or the next check fails on it. Any other new
exact sentence or regex template you add the list does not see: add its
fixed words in the same change, cut where the bundle interpolates, so each
piece is a literal the bundle holds.
When it
fails on tags, a release added or dropped a tag: run
`npm run client-tags` against that release, look at what each new tag wraps
(a tag that wraps third-party text keeps that text scored, only the tag goes),
and cut the ruleset. A tag reported gone may only have moved or changed shape:
search the release for it before dropping it (`pasted_content` was reported
gone when Claude Code had begun closing it with its id, `</pasted_content
id="1a2f">`; the extractor now takes such a tag wherever it is declared, #997).
A Bun bytecode build (2.1.339 is one) carries no JavaScript source, so its
tags are read from the string table instead (`Claude Code (bytecode build):`
line, #1029): a committed tag found nowhere in the build is gone, and a
name the tag region opens as a tag, lists beside a committed one in a
regex alternation, or runs straight into a tag or a sentence is new. For each new name, read what it wraps: Claude
Code's own markup goes in with `npm run client-tags` (which writes the list
from such a build too), anything else into `BYTECODE_KNOWN_NAMES` in
`scripts/client-tags.ts` with the reason. That scan sees a new tag only
when it is written the way 53 of the 72 committed tags are in 2.1.339; a
one-word tag, one outside the region or one set off from its neighbours
passes unseen (#1029). When it fails
on `tags: cannot be read: ... no tag region`, the table moved: look at it.
An exemption for a fixed harness sentence or field shape
keeps everything else scored, and gets a guard test that puts an attack in
the exempted slot.

Codex's wrappers are still matched by hand-written rules in
`src/detection/clientEnvelopes.ts`. `scripts/codex-tags.json` is GENERATED
by `npm run codex-tags` from the tag constants in the codex-rs sources of a
release (#607), and the same workflow fails when a Codex release adds or
drops one. Then look at what the new tag wraps, decide whether
`clientEnvelopes.ts` needs to know it (cut the ruleset if it changes), and
rerun `npm run codex-tags` to commit the list. When it fails because a
source file moved, update `SOURCES` in `scripts/codex-tags.ts`.

`src/detection/htmlEntities.ts`, the HTML named references the response
exfil scan decodes (#674), is GENERATED by `npm run html-entities` from the
WHATWG list, which the HTML standard has frozen: never edit it by hand.

A fixed prompt a harness sends with work appended (Claude Code's security
review) is an entry in `HARNESS_TEMPLATES` (`src/detection/harnessTemplates.ts`),
not new code: copy its fixed text byte for byte from a real event, turn each
varying part into a slot, cut the ruleset. Slots hold one word, never a
sentence. `test/detection/harnessTemplates.test.ts` walks the list, so the
entry needs no test of its own.

## Other languages

A non-English miss goes in stage 1: a rule in `heuristic.ts` for a language
that has one, otherwise an entry in `src/detection/overrideLexicon.ts`.
Stage 2 cannot close it. Same-language anchors blocked 76% of benign prompts
when tried, and no threshold separates translated attacks from benign text.
Match against the NORMALIZED text: diacritics and Indic/Thai vowel signs are
stripped, so a literal `ç`, `й` or `ё` in a rule never matches (three rules
were dead that way). `test/detection/multilingual-playground.test.ts` gates
every language. Its `heldout` set is the generalisation measure, so never
write a rule from it; add a new held-out sentence instead.

## Linear time

Stage 1 runs on the thread that serves every request, and its input is
often attacker-controlled, so a regex with quadratic worst case stalls every
client. Two shapes did (GHSA-gm3q-2gwx-gppq): a leading `\b` or `\s*` before a
character class that can span a long run (`\b[A-Za-z0-9._%+-]+@`,
`[.!?\n]\s*`, `[,;]?\s*`), which restarts at every position of the run and
rescans it. Start such a pattern where the previous character cannot belong
to the run (`(?<![...])`), and skip only horizontal whitespace after a line
break. New detectors get a timing test on 200 KB of whitespace, `1-` and
base64url, like those in `test/detection/indirectInstruction.test.ts`. Time
it against a fixed ceiling with `underMs` from `test/linearTime.ts` (up to ten
runs, stopping at the first under it), or with `fastestMs` when the ceiling is
a ratio to a small input, and give the case
`{ timeout: LINEAR_TIME_TIMEOUT }`: a single run under the full parallel
suite overshot a 500 ms ceiling, and six large scans in one case overshot
vitest's 5 s default, on code that was linear (#754).

## Ruleset version

Detection carries `RULESET_VERSION` in `src/detection/ruleset.ts`, separate from
the npm version, because a patch release can move a threshold and a feature
release can leave detection untouched. A CI gate hashes every file that can
change a verdict and fails until the version is cut. If you changed a verdict,
expect that gate to demand a bump.

Do not repeat the current ruleset value in prose anywhere. It goes stale.

## After a detection change

- `npm run scorecard` regenerates the numbers behind
  [docs/SCORECARD.md](../../docs/SCORECARD.md) and the README's scorecard
  section. Run it and update both if accuracy measurably shifted.
- `npm run fpr` runs the false-positive evaluation.
- `npm run verdicts:dump -- before.json` on the old tree, the same with
  `after.json` on the new one, then `npm run verdicts:diff -- before.json
  after.json`: the row-by-row "N of 23,938 eval verdicts changed" a ruleset or
  dependency PR should quote. Aggregates can hold while rows trade places.
- `npm run replay:transcripts -- --out before.jsonl`, then the same with
  `after.jsonl` and `--diff before.jsonl after.jsonl`: your own Claude Code and
  Codex transcripts through the pipeline, local only. Every live false positive
  so far was traffic no corpus held; this is where it shows. See
  [docs/TESTING.md](../../docs/TESTING.md#real-traffic-replay-local-only).
- `npm run bench:competitors` compares against third-party guardrails on the
  same held-out splits, llm-fw's own presets measured in the same run, and
  rewrites `docs/BENCHMARK-COMPETITORS.md`. Useful context for a detection
  PR, not required.

Numbers over adjectives in the PR body: give the measured before and after, not
"improved".

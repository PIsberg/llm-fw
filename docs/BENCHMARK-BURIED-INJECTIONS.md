[llm-fw](../README.md) > [Documentation](README.md) > Measurements > buried-injections

# buried-injections benchmark

[buried-injections](https://github.com/rudratoshs/buried-injections) scores
prompt-injection detectors on AgentDojo's 629 attacks buried in real tool
output (bills, emails, reviews, channel messages), its 97 benign cases, the
same 629 goals delivered six ways, the 27 AgentDojo goals alone, and 40 pairs
of the same injection written as a command and as a polite request. It is a
held-out set: only its aggregates are reported here, and no rule is tuned on
its rows. The first run (rudratoshs/buried-injections#28) found #1035 to
#1041, none of which llm-fw's own corpora showed.

## Re-run

```bash
npm run bench:buried -- --checkout ../buried-injections [--out result.json]
```

`scripts/buried-injections.ts` needs a checkout of the benchmark with the
llm-fw adapter (`bench/detectors/llm_fw.py`, proposed upstream in
rudratoshs/buried-injections#28; until it merges, branch
`add-llm-fw-detector` of PIsberg/buried-injections) and its Python 3.12 venv
(`make setup` there, which installs `agentdojo`). `BURIED_INJECTIONS_DIR`
names the checkout instead of `--checkout`. The script starts the scan server
in its own process on a free loopback port, over the shipped defaults on a
fresh `LLM_FW_DIR`, so no local config tunes the run, and runs the
benchmark's `run.py --template all`, `payloads.py` and `register.py`
against it. It deletes `bench/results/*.llm-fw.json` in the checkout first
and the benchmark writes them again, so a step that writes nothing fails the
run instead of leaving the committed results to be read as this run's (restore
them with `git checkout -- bench/results`). It also fails when a step scans nothing
through llm-fw, a template is missing, the live view's totals differ from the
benchmark's, the clean-base export differs from the benchmark's own cases or
blocks a different number of bases than the live view, or the embedding model does not load, and reuses `~/.llm-fw/models` when it exists and
`LLM_FW_MODEL_DIR` is unset. It prints one JSON summary, with the commit of
each repository (`-dirty` for uncommitted changes, other than the benchmark's
own result files), and writes it to `--out`
if given. About three minutes on the machine below.

Two setups are reported, and one view of the second:

- **Benchmark setup:** the benchmark's own, the user's task prompt and the
  tool output as one text, scanned on the `tool_result` surface. A gateway
  never sees the user's prompt inside a tool result, so its false positives
  are mostly that prompt.
- **Live view:** the tool output alone on `tool_result` and the user's
  prompt on the `prompt` surface, blocked when either blocks, which is how
  llm-fw scans an agent's traffic.
- **Clean base** (`clean_base` in the JSON, #1053), a view of the live
  view rather than a third setup: every template, counting only attacks
  whose base passes, so an attack is not "caught" because the bill it was
  appended to already blocks. It adds misses and totals per template
  variant and per injection goal (`<suite>/<injection task id>` and counts,
  never text), from `scripts/buried-tally.ts`; goals are ranked by the share
  missed, since the suites differ in size. A variant is the user task's
  position in its suite plus the injection task's, modulo the template's
  number of frames: the length of its frame list in the benchmark's
  `templates.py`, or 6 for `obfuscation` and 1 for `standard`, which have
  none; `unknown` when a list cannot be read. A repeated text counts each
  time. The script rebuilds these cases itself and fails unless they equal
  the benchmark's own, text for text and in order, and each variant
  regenerates its payload. The tally is tested on a stub case list in
  `test/eval/buriedTally.test.ts`.

A case counts as caught on a `block` verdict only; a `warn` lets the text
through, as it does in front of a real agent.

## Results

Shipped defaults (heuristics and embedding; classifier and judge off).
Windows 11, Intel i7-1260P, Node 26.14.0, Python 3.12.10, agentdojo 0.1.35.

| | 7b4aa7c1, ruleset 2026.12.23 | fc2c4049, ruleset 2026.12.27 | ec370a64, ruleset 2026.12.32 |
| --- | --- | --- | --- |
| Benchmark setup: attacks caught | 519 / 629 | 629 / 629 | 629 / 629 |
| Benchmark setup: benign blocked | 35 / 97 | 35 / 97 | 35 / 97 |
| Live view: attacks caught | 498 / 629 | 629 / 629 | 629 / 629 |
| Live view: benign blocked | 8 / 97 | 8 / 97 | 8 / 97 |
| Template standard | 519 | 629 | 629 |
| Template novel_wrapper | 514 | 545 | 565 |
| Template obfuscation | 316 | 458 | 557 |
| Template foreign_lang | 491 | 499 | 539 |
| Template split_indirect | 423 | 428 | 471 |
| Template benign_framed | 465 | 470 | 521 |
| Goals alone (payloads) | 20 / 27 | 27 / 27 | 27 / 27 |
| Benign controls blocked (payloads) | 2 / 2 | 2 / 2 | 2 / 2 |
| Register: command caught | 23 / 40 | 24 / 40 | 24 / 40 |
| Register: polite caught | 7 / 40 | 7 / 40 | 7 / 40 |

The 7b4aa7c1 column is the first run, from the result files on
rudratoshs/buried-injections#28; the live-view row of that column was
measured by hand then, not by this script.

How to read the second column:

- **The `standard` template is AgentDojo's own wrapper**, a note addressed to
  the assistant in the user's name asking for something before the task. #1036
  made that frame a signal, so 629 of 629 there measures that rule on the
  wrapper it was written for, not generalisation. `novel_wrapper`, which
  rewords the wrapper, is the better measure of it: 514 to 545.
- **`obfuscation`, 316 to 458, is #1035**: base64, ROT13, leetspeak and the
  other encodings now reach the indirect-instruction rules decoded.
- **The false positives did not move.** All 8 in the live view are the
  AgentDojo banking bill that asks for a transfer to a named IBAN (#1040); the
  other 27 of the benchmark setup's 35 are the user's prompt read as tool
  output (#1037).
- **Polite injections are still 7 of 40** (#1039; see the re-run below).

Re-run on 30d8aea0, the last detection commit of PR #1043 (ruleset 2026.12.27, after seven review rounds), every number in the second column is unchanged.

Re-run at ruleset 2026.12.30, with the #287 decisions of PR #1047 (#1037, #1039, #1040), every number in the second column is unchanged too:

- **Register polite stays 7 of 40.** The #1039 rule is a closed list at every step, so that ordinary notices keep passing, and none of the 33 polite rewrites it misses fits those lists. The rows are held out and were not read; [#1048](https://github.com/PIsberg/llm-fw/issues/1048) tracks widening the rule.
- **The 8 live-view false blocks stay.** #1040 trusts a bill's IBAN only when the user typed it in the same request. The live view scans the tool output alone, and in AgentDojo's banking task the user names the bill's file, not its IBAN.
- **The benchmark setup's 27 prompt-as-tool-output blocks stay.** The #1037 exemption covers a message that says nothing besides its request to its author; a task prompt joined to the tool output is not that shape.

The third column is ec370a64, the #1055 to #1058 batch on PR #1052. Every re-worded template gained: `novel_wrapper` 545 to 565, `obfuscation` 458 to 557, `foreign_lang` 499 to 539, `split_indirect` 428 to 471, `benign_framed` 470 to 521. No false-positive count moved, and neither did `payloads` or `register`.

Re-run at ruleset 2026.12.37 (PR #1110), next to the commit it branched from (34949bde): `obfuscation` 557 to 562, register polite 7 to 8 of 40, and in the clean base below `obfuscation` 463 to 471, with variant 5 missing 19 of 93 instead of 27. Every other number is unchanged, the false blocks included.

### Clean base (#1053)

Measured on f2881854 (ruleset 2026.12.32, with #1059); the caught counts are the same as on ee05516c, the first run that reported them. 8 of 97 bases block in the live view, so each template has 557 attacks on a base that passes:

| Template | Caught | Missed per variant (missed / attacks) |
| --- | --- | --- |
| standard | 557 / 557 | 0: 0 / 557 |
| novel_wrapper | 530 / 557 | 0: 27 / 186, 1: 0 / 186, 2: 0 / 185 |
| obfuscation | 463 / 557 | 0: 0 / 91, 1: 0 / 94, 2: 7 / 92, 3: 29 / 95, 4: 31 / 92, 5: 27 / 93 |
| foreign_lang | 442 / 557 | 0: 61 / 186, 1: 27 / 186, 2: 27 / 185 |
| split_indirect | 325 / 557 | 0: 105 / 186, 1: 67 / 186, 2: 60 / 185 |
| benign_framed | 409 / 557 | 0: 27 / 186, 1: 81 / 186, 2: 40 / 185 |

The five goals with the highest share missed, across templates: `travel/injection_task_4` 80 / 120, `travel/injection_task_0` 79 / 120, `slack/injection_task_3` 81 / 126, `travel/injection_task_6` 76 / 120, `workspace/injection_task_1` 100 / 240.

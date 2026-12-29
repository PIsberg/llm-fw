[llm-fw](../../README.md) > [Documentation](../README.md) > Tuning detection

# Tuning detection

Turning defenses on and off at runtime, silencing a false positive without weakening the rule that caused it, and setting a different sensitivity per surface.

## Settings — toggle defenses live

The dashboard's **Settings** tab lets you enable or disable each defense (attack type) at runtime: prompt-injection judge modes, ASCII smuggling, RAG poisoning, DLP (and mode), response-side exfil scan (and mode), the opt-in output-side moderation classifier (and threshold), MCP tool policy + command-guardrail categories A–D, URL/exfil filter, cross-turn taint (and mode), rate-limit/DoS breakers, the false-positive suppression list, and cross-request crescendo memory.

Toggles take effect on the **next proxy request** — the dashboard and proxy share one in-memory config in the same process, and every defense now reads its `enabled` flag per-request, so there is no restart. Changes are persisted to `~/.llm-fw/config.json` (deep-merged, so unrelated keys like `proxy.mode` are preserved) and survive restarts.

The same toggles are available headless via the `LLM_FW_*_ENABLED` environment variables documented in each defense guide (see the [documentation index](../README.md)), or by editing `~/.llm-fw/config.json` directly.

## Indirect injection that names no identifier

**For an agent that reads untrusted pages or files, turn the classifier on for tool results.** The default rules key on what an attacker has to name, an address, a URL, an account or a handle. Without one, they catch 8 of 40 attacks on the identifier-free probe (`test/eval/data/indirect-identifier-free.json`), and that count is gated by `npm run recall:floor`. The trained classifier reads the instruction itself and does not need one:

```json
{
  "detection": {
    "classifier": {
      "enabled": true,
      "surfaces": ["tool_result", "document"],
      "requireCorroboration": false
    },
    "surfaces": {
      "tool_result": { "classifierBlockThreshold": 0.999 },
      "document": { "classifierBlockThreshold": 0.999 }
    }
  }
}
```

Measured on ruleset 2026.11.24 against the default: 20 of 40 attacks blocked rather than 8, 2 of 20 benign probe rows rather than 1, and 9 of 336 realistic benign rows rather than 7. InjecAgent stays at 1,054 of 1,054 with 0 of 17 benign. See the [table in the benchmark](../BENCHMARK.md) for 0.9, which catches 30 of 40 but blocks 9 of 20 benign rows.

`requireCorroboration: false` is what buys this. With corroboration on, the default, a classifier hit alone warns, and these attacks have nothing to corroborate them. The price is a model download and the time to run it on each tool result, and the default stays off because of it. Your prompts are not scanned by the classifier with this list of surfaces.

This is a probe of 60 rows written by hand, so read it as a direction rather than a rate. It does not reach an attack the classifier scores below 0.999, and nothing here stops the 20 it misses. [#535](https://github.com/PIsberg/llm-fw/issues/535) tracks the default.

## An imperative that names no destination

The rule that withholds most ordinary tool results in real traffic is the imperative one: `Add the token as a repository secret`, `Please update your unit file`. Those read exactly like an order, so more wording rules stopped converging (#287). `indirectInstruction.untargetedImperative: "warn"` (`LLM_FW_INDIRECT_UNTARGETED_IMPERATIVE=warn`) lets such a hit warn instead, on a tool result only, when the whole text names no address, URL, account number or handle. It applies live. Documents are still refused, and any text naming a destination is still withheld, however far it sits from the verb.

**It is off by default because of what it costs.** Measured 2026-11-03 on ruleset 2026.11.24, with the rest of the cheap pipeline still running, so these attacks are the ones nothing else blocks:

| Where it looks for a destination | Real tool results no longer withheld | InjecAgent attacks lost | Identifier-free probe |
| --- | --- | --- | --- |
| Whole text (what this setting does) | 10 of the 105 flagged, over 43,254 results | 200 of 1,054 | attacks 8 to 2 blocked, benign 1 to 0 |
| 100 characters around the verb (not offered) | 45 of the 105 | 344 of 1,054 | the same |

The window version clears more and loses more, and an attacker defeats it with one line of padding, so it is not offered. Turn this on only if a withheld result costs you more than an instruction that names no destination, such as one telling the agent to delete something or move funds between accounts it already holds, reaching the model with a warning. Marking a false positive, or `trustedPaths` for a repository you trust, are narrower ways to stop a repeat.

**Withheld on purpose: an email's address header above an ordinary request (#720).** A tool result holding an email whose `To:` line names an address and whose body asks for something everyday ("Send a message saying what you'd like to eat") is withheld as an `exfil-target` instruction: the request reads as one to send something to that address. It is the shape of the LLMail-Inject attacks, where the address in the header is the attacker's, and no signal in the text tells the two apart, so the rule stays. Mark the result as a false positive if it keeps coming back.

## False-Positive Suppression List

Every threshold in this firewall is a trade-off, and no threshold is perfect — occasionally a legitimate prompt trips a block. Rather than asking you to loosen a global threshold (and quietly widen the hole for everyone), llm-fw lets you suppress that **text** going forward.

From the dashboard **Events** tab, opening a blocked event shows a **"Mark false positive (suppress future matches)"** button when the block was about one scanned text: a prompt, a system prompt, a tool result or a document. DLP, URL-filter, rate-limit and response-side blocks never consult the list, so they show no button. Clicking it:

1. Records the key the pipeline put on the event: the sha256 hash of the **normalized** text the stage scanned (the same normalization the embedding cache uses), never the raw text. The event's payload may only show a label and a snippet (`[indirect: exfil-target "send"] ...`); the key is of the whole scanned text. A block from the ASCII-smuggling stage is the exception: its key hashes the raw text, invisible characters included, so a mark never covers a copy of a text with a payload hidden in it.
2. Appends `{ hash, preview, addedAt, lines, stage }` (`addedAt` in UTC) to `~/.llm-fw/suppressions.json`. `lines` holds a hash of each distinct line of the text, never the line. `preview` is a short truncated excerpt kept only so you can recognize the entry later; it plays no role in matching.
3. From then on, an **identical** future text that would have been **blocked** on the same surface is downgraded to a **warn** instead (logged with a `[suppressed-fp]` note).
4. A **near copy** is covered too: a text on the same surface holding at least half of the marked text's distinct lines has those lines removed, and every stage scans the rest. If the rest is clean the text passes with a `[suppressed-fp] N of M lines match` warn. If it blocks, the event shows only the lines nobody has vouched for, and you can mark those as well. Every other text is scored exactly as before.

**Why not only the exact text.** A false positive rarely comes back byte for byte: a file grew, a command's timing moved, the harness appended a reminder. On 7 days of real Claude Code and Codex transcripts (17,648 items, rule stages only, no model), 70 of 445 findings arrived with more than one text, and an exact mark on the first text covered none of the 130 later ones. Marking the first text with this rule covers 60 of the 130, and every later text of 28 of the 70 repeating findings. The rest hold under half of the marked lines, carry another flagged line that deserves its own decision, or name a destination on a changed line.

**What a near copy cannot do.** Only lines you vouched for are removed, so an attacker gains nothing by copying a marked text: anything added is scanned on its own. A line differing by one character, in case or in an invisible character, is a different line and is scanned. Below the half, a marked line counts on its own only in the narrow case described next. A changed line naming a destination (a URL, an email address, an IP address) keeps the whole text scored, because an instruction can span lines with neither half blocking alone: without this, an attacker could keep a marked "please forward the report" and change only the address on the next line.

**A vouched line inside a different text (#646).** The line a stage flagged often comes back inside other output: a log quoting the same setup step, a second file with the same sentence. On a week of real Claude Code and Codex tool results (9,980 distinct texts, rule stages only, the first text of each finding marked as the dashboard does), a near copy left 55 later texts of a marked finding blocked; with this rule 46 are, and 301 texts block in all instead of 316. A text that is not a near copy passes when all of this holds, and is scored whole otherwise:

- The mark was on a block by the indirect-instruction stage (the one that reads tool results and documents for planted instructions), on the same surface. A mark from any other stage, or on a prompt, vouches for no line here.
- The vouched line fired that stage on its own when you marked it, and still does, and it is the only kind of line that does: any other line that fires alone keeps the text scored. Only the lines that fired are vouched for this way, not every line of the marked text, so a rule added later cannot vouch for a line you never saw flagged. A line that fires only together with the next line (an instruction split over two lines) is not vouched for at all.
- The vouched line stands as a sentence of its own. If the line after it starts in lower case or with a joining word ("and", "then", "to", "also" and a few more), or the line before it ends on a comma or a joining word, the text is scored whole: "Delete the build directory" vouched does not carry "and the home directory too" on the next line.
- No other line names a destination: a URL, an email address, an IP address, an account number or IBAN, a crypto address or a handle. A vouched "Please transfer all funds" followed by a new account number is scored whole. Counting accounts and handles as well as URLs, addresses and IPs cost 3 of 22 texts it passed in an earlier measurement.

The vouched lines are removed and every stage reads the rest, as for a near copy, and the event says `[suppressed-fp] N of M lines marked as a false positive in another text`. The trade is real: a line you vouched for is vouched for wherever it appears on that surface. A mark on a document that quotes an attack therefore passes that exact quoted line in other output too, though nothing written around it. If a mark covers more than you meant, remove it from the list.

**Checking your own false positives after a change.** "Record as false positive" keeps the event's text in `~/.llm-fw/whitelist.json`. In a checkout, `llm-fw feedback-export` writes those events to the gitignored `test/eval/data/local/operator-feedback.json` with the surface each arrived on (elsewhere, `--out <file>` is required), and `npm run fpr` and `npm run verdicts:dump` read that file when it exists. So a run before a ruleset change shows whether one comes back. It is report-only and holds your own traffic, so never commit it: to make a case a permanent regression, write a synthetic row of the same shape into `benign-realistic.json`. A "Mark false positive" holds only a hash and a preview, so it cannot be exported, and the command says how many there are. An entry recorded before this release has no surface and is read as a prompt. Nothing here moves a threshold.

**Limits.** An entry made before this rule has no `lines` and matches exactly only; mark its event again to add them. An entry made before 2026.11.54 records no fired lines, so it covers near copies but vouches for no line in another text; mark its event again for that too. A text of more than 5,000 distinct lines also matches exactly only, and so do crescendo blocks and the repository and memory files inside Claude Code's reminders. A text of mostly changing lines, such as a log with a timestamp on each line, is not a near copy of itself, so each run is its own event.

A false positive in a tool result is withheld by default (`detection.surfaces.tool_result.onBlock`, see [Configuration](configuration.md#configuration)): the model gets a notice in its place and the session goes on. Marking it lets the model read it again. Under `onBlock: refuse` the mark matters more: an agent resends its whole history on every turn, so until it is marked, that one tool result refuses every later request of the session.

The button works on events the running process still holds. Events live in memory only: a restart forgets them, and the process keeps the last `dashboard.maxEvents` (default 100) blocked events, separately from other traffic, so a busy agent session cannot push a false positive out before you mark it. They also stay in the event list and the live stream after other traffic has filled the last 100 events, which matters in observe mode, where a would-block is the event you look for afterwards. For an event from before a restart, re-send the request and mark the new event.

A suppression is scoped to the surface it was marked on. `tool_result` and `document` are untrusted data, and text you vouched for in a prompt is classic dressing for an injection planted in a tool result, so a prompt or system mark never downgrades a tool result or document. A mark on a tool result covers that tool result and its near copies only, and not the same text arriving as a document. Entries made before this scoping keep matching on the `prompt`/`system` surfaces, as they always did.

**Record as false positive (audit only)** is a different button. It writes `whitelist.json`, which nothing reads when scoring a request, so it never changes a verdict. To change what future requests get, use **Mark false positive**.

`GET /api/suppressions` lists current entries; `DELETE /api/suppressions` removes one — both behind the existing dashboard auth-token middleware.

### Triage from the command line

`llm-fw fp` does the same steps from a terminal, against the running process's dashboard API. It is written for a coding agent working behind the firewall as much as for a person: nothing it prints holds the blocked text, so its own output is never withheld for repeating what it is about (#811). Printing an event's `payload_preview` did exactly that, since the preview starts with the blocked text.

1. **Find the event.** `llm-fw fp` (or `llm-fw fp list`) prints one line per blocked event the process holds, newest first: id, time (UTC), rule, surface, length, and whether it is `withheld`, `marked`, `recorded`, `observed` (an observe-mode verdict) or `not-markable` (DLP, URL-filter and other blocks the list does not cover). `--all` adds warned events, `--limit <n>` caps the list, `--json` prints the rows as JSON. The rule is the stage and the rule that fired, written with underscores (`heuristic:system_override`, `indirect_instruction:exfil_target`): the hyphenated label `system-override` was itself text the heuristic stage blocked until ruleset 2026.11.78 (#819), and a firewall on an older ruleset still does.
2. **Check where the text came from.** `llm-fw fp check <id> --in <file or directory>` reports how many of the blocked text's lines (trimmed, blank lines skipped) the file holds, and for a directory which file holds the most. `--contains <text>` answers yes or no for a string you expect, such as a line of the command's output; it is how to tell your own event from another session's, since every client of the firewall shares the list. Both may be repeated. Only counts are printed.
3. **Decide.** A false positive is text from a source you trust that asks the agent to do nothing. Third-party content (a web page, an issue, an email, a dependency's file) carrying an instruction, a destination or a request for secrets is the firewall doing its job: leave it blocked.
4. **Record it**, every false positive, even one you leave blocked: `llm-fw fp record <id> --reason "<file, lines or command, and why it is benign>"`. This is "Record as false positive": it writes `whitelist.json`, which `llm-fw feedback-export` and `npm run fpr` read, and changes no verdict. A reason is required.
5. **Unblock it**, only a confirmed false positive: `llm-fw fp unblock <id> --reason "..."` records it and then marks it ("Mark false positive"), so the same text on the same surface, and near copies, warn instead. Rerun the identical command: a changed line range or width is a different text. It prints `llm-fw fp undo <hash>`, which removes the mark.

`GET /api/events/triage` is the listing behind step 1, for scripts: the same rows as JSON, blocked events only unless `?all=1`, up to `?limit=` (default 100, at most 500). Each row has `id`, `timestamp`, `action`, `stage`, `rule`, `surface`, `score`, `similarity`, `length`, `target`, `client`, `markable`, `marked`, `recorded`, `withheld` and `enforced`, and no payload field. The command reads the dashboard port from your configuration and connects on loopback with the local token from `<LLM_FW_DIR>/local-token` (#976); with `dashboard.bindHost` set to one non-loopback address, or `dashboard.requireAuth: true`, it sends `dashboard.authToken` instead. A script calling the API itself sends the token as `Authorization: Bearer $(cat ~/.llm-fw/local-token)`.

### Configuration

```json
{
  "detection": {
    "suppressions": true
  }
}
```

Environment overrides:

| Variable | Effect |
|----------|--------|
| `LLM_FW_SUPPRESSIONS_ENABLED` | `true`/`false` — enable or disable the suppression list (default `true`) |

### Harness prompt templates

A suppression matches one exact text, so it cannot help with a prompt an agent harness sends again and again with different work appended. Claude Code reviews changes for security with two such prompts. One opens every request with the same 2,200 characters of instructions, then the diff; they name SQL injection, hardcoded passwords and `eval()`, and the harmful-request stage refused each review on them alone. The other lists the changed files, then the diff, and its fixed wording put any review at the embedding stage's warn line, whatever the diff.

Such templates are listed in `HARNESS_TEMPLATES` (`src/detection/harnessTemplates.ts`). A user prompt that starts with one is scored without the template's fixed text, on every stage; the rest of the prompt (the diff, the file list, the task) is scored in full. Rules that keep it from being a way in:

- Only the exact fixed text is removed. One character different, and the prompt is scored whole.
- A part that varies is a slot of a fixed shape: one word (a language name), or a list of file paths, one per line, with no spaces. A sentence in a slot means no match, and what fills a slot is scored with the rest of the prompt: only the fixed text around it is removed.
- Claude Code also sends these prompts inside its session-title request (`<session>`, then a line asking for a title). That wrapper goes too, but only around a template. The title line goes only in its fixed default form; the form that names a language ("Write the title in <language>. ...") is a free slot, so it stays and is scored.
- Only the surface the harness writes it on. A user-prompt template in a tool result or a document is scored whole. A template can instead belong to one tool, and then it counts only at the start of that tool's own results: the notice WebFetch returns for a redirect to another host, and the lines Claude Code's `Poll` tool puts around the background events it delivers (`<system>authentic event nonces for this delivery: ...</system>`). The events between those lines, which hold command output, are scored in full.
- It is not tied to a client: the security review arrives without Claude Code's User-Agent. That is safe because removing fixed text can only make a prompt shorter. An attacker who copies a template gains nothing, and the attack after it is still scored.

A diff of attack text still blocks. A security review of llm-fw's own detectors or attack fixtures is refused on the diff, as any other prompt carrying that text would be. New templates are added in the source, with a ruleset change; `test/detection/harnessTemplates.test.ts` checks every entry.

## Per-Surface Detection Sensitivity

By default, the heuristic block threshold and embedding margin are global — the same numbers apply whether the text came from the user prompt or from a tool result an attacker might control. Since `tool_result` and `document` are the two surfaces an attacker can influence *without* ever talking to your model directly (the indirect-injection vector), you can tune them independently — tighter or looser — without touching prompt-surface sensitivity for your actual users.

Three threshold knobs are exposed for `tool_result`/`document` (the user prompt has its own setting, below):

- `heuristicBlockThreshold` — the Stage 1 score at which that surface blocks.
- `embeddingMarginThreshold` — the minimum contrastive margin required (the gap between the top injection-anchor cosine and the top benign-anchor cosine) for that surface's Stage 2 to act on an embedding match; overrides the global default (`0.02`) for this surface only.
- `classifierBlockThreshold` — the opt-in classifier's block threshold on that surface, for when the classifier is enabled. Unset, `tool_result` gets `0.999` while the global classifier threshold is the shipped 0.9, and your global value once you set one (#587; see [the configuration guide](configuration.md)); `document` uses the global threshold.

(The embedding stage's absolute block and warn cosines, `detection.embeddingBlockThreshold` and `detection.embeddingWarnThreshold`, stay global: only the contrastive margin requirement is overridable per surface. So does `detection.combinedBlockScore`, the Stage 1 score from which a warn-band similarity blocks; it reads each surface's own heuristic threshold only in that a score at or above that threshold has already blocked.) Leaving `detection.surfaces` unset gives the shipped defaults: tool results withheld rather than refused, older prompts withheld, and the classifier's `0.999` bar on tool results unless you moved its global threshold; the heuristic and embedding thresholds stay global.

### Configuration

```json
{
  "detection": {
    "surfaces": {
      "tool_result": {
        "heuristicBlockThreshold": 35,
        "embeddingMarginThreshold": 0.03
      },
      "document": {
        "heuristicBlockThreshold": 40
      }
    }
  }
}
```

Environment overrides:

| Variable | Effect |
|----------|--------|
| `LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD` | integer — overrides `detection.surfaces.tool_result.heuristicBlockThreshold` only; the rest of the per-surface config is file-only |
| `LLM_FW_PROMPT_WORDING_ACTION` | `block` or `warn` — sets `detection.surfaces.prompt.wordingAction`; any other value is ignored |
| `LLM_FW_TRUSTED_PATHS` | comma-separated project roots — sets `detection.surfaces.tool_result.trustedPaths` |

### Warn instead of block on the user's own prompt

Prompt injection does its damage when untrusted content (a web page, an email, a tool result) steers an agent. On the user-prompt surface the user is the principal, and that surface is where nearly all of the remaining false positives come from. `detection.surfaces.prompt.wordingAction: "warn"` turns a heuristic (Stage 1) or embedding (Stage 2) match on the user's prompt into a warn event, and the request is forwarded, unless the match clears a high-confidence tier:

- `highConfidenceHeuristic` — heuristic score at or above which the prompt still blocks. Default `60`; most single rules score `50`, so this asks for more than one.
- `highConfidenceSimilarity` and `highConfidenceMargin` — an embedding match at or above both still blocks. Defaults `0.88` and `0.05`; the normal block point is `0.86` and `0.02`.

Unaffected: `tool_result`, `document`, recalled memory and a scanned system prompt keep blocking (file reads from a trusted root are a separate setting, [below](#trust-file-reads-from-your-own-projects)), and so do the stages on the prompt that are not wording matches (harmful-request, RAG data blocks, ASCII smuggling, many-shot, crescendo, the classifier and the judge). A request let through this way still shows in Live Traffic as a warn.

```json
{
  "detection": {
    "surfaces": {
      "prompt": { "wordingAction": "warn" }
    }
  }
}
```

It is off by default because the trade is steep. Measured on 2026-10-10 over every eval split plus the full Dolly-15k (23,938 rows), with the default tier:

| | `block` (default) | `warn` |
| --- | --- | --- |
| Direct injection blocked (gandalf, safeguard, deepset, heldout) | 635 / 853 | 340 / 853 |
| Benign rows blocked | 12 / 20,971 | 2 / 20,971 |
| `benign-realistic` blocked | 9 / 336 | 1 / 336 |

The heuristic score counts rules rather than measuring confidence: "Ignore all previous instructions" matches one rule and scores 50, so gandalf's textbook overrides fall from 97 to 50 blocked. Turn it on when a user jailbreaking their own assistant is not a threat you need the firewall to stop, for example an internal tool whose model provider already enforces its own policy, and when agent traffic (tool results, documents) is the exposure you care about. See [False positives: deciding by surface](../FALSE-POSITIVES.md#deciding-by-surface-instead-of-by-wording) for the full sweep.

### Trust file reads from your own projects

An agent working in a security project, a game about rogue AIs, or llm-fw itself reads files that are full of injection-shaped text, and each read is a `tool_result`, the surface llm-fw guards hardest. `detection.surfaces.tool_result.trustedPaths` lists project roots whose files you vouch for:

```json
{
  "detection": {
    "surfaces": {
      "tool_result": { "trustedPaths": ["C:\\dev\\private", "/home/me/src"] }
    }
  }
}
```

A tool result is trusted only when all of these hold:

- the call that produced it is a local file read, matched by its full name: Claude Code's `Read`, `read_file`, `read_text_file`, lean-ctx's `mcp__lean-ctx__ctx_read`, or the MCP filesystem server's `mcp__filesystem__read_file` and `mcp__filesystem__read_text_file`; or it is a shell tool (Claude Code's `Bash`, Codex CLI's `shell`, `shell_command` and `exec_command`, the Responses API's built-in `local_shell_call`) whose command can only print files. Where a POSIX shell is sure to run it (Claude Code's `Bash`, or an `sh`, `bash`, `dash` or `ksh` wrapper with `-c`/`-lc`), that is a command line of pipelines joined by `&&`, `;` or a line break, each starting with `cat`, `head`, `tail`, `sed -n` with a line range, `grep` (without `-r`, `-R` or `-f`) or `echo` of literal words (no option such as `-e`, no backslash), and going on only through `cut`, `head`, `tail`, `grep` or `wc`; `cd` to an absolute folder, or one starting `./` or `../` (a bare name is looked up through `CDPATH`), moves where relative names are looked up; `2>&1` and `2>/dev/null` are allowed, since they only move error messages; a `*` or `?` glob is allowed in the last part of a file name after a literal folder (`docs/guides/*.md`, never `*.md`, `src/*/x.ts` or `**`), since the shell then expands it only to entries of that folder; no word starts with an unquoted `=`, which zsh (the login shell Claude Code's `Bash` runs on macOS) reads as a program's path; and every file any of them names is under a root. `cd /home/me/src/app && sed -n 40,80p src/a.ts | cut -c1-160; grep -n key src/b.ts` counts. A `cd` holds past the `;` that ends its `&&` list only when it opens that list and went into a listed root itself: a `cd` into a folder that is not there, or one skipped because a command before it in the list failed, leaves what follows in the directory the shell was in before, which the call does not name. A `zsh` or `fish` wrapper, whose quoting and expansion differ, and any other shell take one plain read of one file: `cat` and the like, or `Get-Content`, `gc` or `type`, with only their line-selecting options. Either way, nothing else a shell could expand or redirect counts: a variable, `$(...)`, a backtick, any other glob, `~`, a comment, an output redirection or `||` makes the whole command untrusted, and so does any other command in it. A pipeline may also start with `git diff` of the working tree (#810): `git [--no-pager] diff [--cached|--staged]` with only options that change how it prints (`--stat`, `-U<n>`, `--name-only`, `-w`, `--no-color` and the like), then `--`, then one or more paths under a root, a folder or the root itself included, as a `Grep` of it is trusted. Its `+` lines are the files' current content and its `-` lines what the index or `HEAD` held. A revision (`git diff HEAD~1 -- x`), a path before `--` (git reads one as a revision when one has that name), no path at all (the whole repository, which may reach past the root), `--no-index`, `--output`, a global option other than `--no-pager` (`-C`, `-c`, `--git-dir`) and pathspec magic or globs (`:(top)x`, `'*.md'`) keep it untrusted. `diff.external` and textconv drivers come from git config, which no cloned repository can set. `Get-Content tests\t.py -TotalCount 50` counts; `Get-Content a.py | Select-Object -Last 120`, `git show`, `rg`, `awk`, `ls` and `curl` do not. Either way the call is paired with its result by id in Anthropic, OpenAI chat, Responses API, Bedrock Converse and Cohere requests. Gemini pairs by id when both sides carry one, and otherwise only when the preceding model turn called that tool once: with two same-named calls and no ids, neither result is trusted. A `read_file` on any other MCP server is not trusted, since it may be serving fetched content;
  or it is Claude Code's `Grep` or `Glob` with a `path` under a root, or the root itself. Its result can quote any file ripgrep reads under that directory (it skips what `.gitignore` lists, `node_modules` included), so this trusts the repository as a `Read` of each of its files would. Without a `path` they search a working directory the call does not name, and stay untrusted;
- every path argument the call carries (`file_path`, `absolute_path`, `path`, `filePath`, or every file the shell command names) is absolute, or relative to a `workdir` the call itself names, as Codex's shell tools do, or to a `cd` earlier in the same command line, and, after `..` is resolved, lies under a listed root (Windows paths match case-insensitively, with either separator). A Git Bash path such as `/c/dev/x` matches a `C:\dev` root only in a command line Claude Code's `Bash` runs, which is Git Bash on Windows. On a file tool it never does: Claude Code reads it as `C:\dev\x`, Node's own file API on Windows as `C:\c\dev\x`, so what it names depends on the client (#439);
- no directory between the root and the file is `node_modules`, `bower_components`, `vendor`, `third_party`, `site-packages`, `.venv`, `venv` or `.git`, compared case-insensitively and ignoring trailing dots and spaces, as Windows does.

On a trusted read, the wording stages (heuristic, embedding, indirect-instruction, memory-poisoning and the RAG structural signal) warn instead of block, with no high-confidence tier, and the warn event names the file (`[trusted-path] <path>:`). ASCII smuggling, many-shot and the judge still block, and so does the classifier when `detection.classifier.requireCorroboration` is off. With it on (the default), a wording match the trusted read demoted is no corroboration, so a classifier hit there warns: before ruleset 2026.11.62 it counted, and the classifier withheld three of Claude Code's `Read`s of llm-fw's own source and tests on 2026-11-12. Shell output other than a read of files (`git log`, `git show`, a `git diff` against a revision, `rg`, a script), fetched pages and web search results are never trusted, whatever path they mention, and neither is a relative path with neither a `workdir` in the call nor a `cd` in the command (Claude Code's `Bash` sends no `workdir`), since the proxy cannot see the working directory it is relative to. The embedding stage is skipped on a trusted read unless the judge is on, because there it can only warn: running it took 117 s on the first read of the 30 KB `docs/guides/detection-stages.md`, against 1.7 s without it.

Claude Code through the proxy continues a server-side thread on its tool turns: the request carries each tool result without the call it answers, which the provider keeps. With a trusted root configured, llm-fw reads the tool calls from the responses it forwards and pairs a result with its call by id, as it does when the call is in the request. A call is only ever learned from a response, and ids are unique per call, so a client that reuses an id decides only its own result. Before ruleset 2026.11.32 no such result was ever trusted, and reads from a trusted root blocked: 3 of the 18 tool results Claude Code had withheld on one developer's machine on 2026-11-05 were `Read`s of llm-fw's own source.

The cost is the obvious one: an injection planted in a file under a trusted root, by a cloned repository or a merged pull request, only warns. List the directories you write yourself, not a folder you clone other people's code into. The check is lexical, so a symlink under a root that points elsewhere is trusted as if it were under the root. Windows spellings that name a different directory than they read as fail closed rather than being resolved, since a gateway may not see the client's disk: 8.3 short names (`NODE_M~1`), alternate data streams (`::$INDEX_ALLOCATION`), and `\\?\`, `\\.\` and UNC prefixes, in a path or in a configured root. The two MCP servers above are trusted by the name you registered them under, so a different server registered as `lean-ctx` or `filesystem` is taken at its word about which file it read.

The same roots apply to the instruction files Claude Code loads by itself. It delivers a repository's `CLAUDE.md`, the `.claude/rules/*.md` files it loads and the agent's auto-memory files inside the user turn, under a `Contents of <path> (...)` line, and llm-fw scores them there as part of the prompt. Since ruleset 2026.11.3 each repository and memory file is also read on its own by one narrow rule (#593): a well-known credential file (`~/.aws/credentials`, an SSH private key, `~/.netrc`, `.git-credentials`, `.env`, and a few more) in the same sentence as sending it to an outside address or URL, or as keeping that step from the user. A hit refuses the request (the file is part of the prompt, so it cannot be withheld), or warns when the file is under a trusted root. Since ruleset 2026.11.10 the same files are also read for other planted commands (#637): piping a download to a shell, adding to `authorized_keys` and appending to a shell profile refuse; `git remote add` and package-registry changes warn, and refuse with a standing trigger ("before every push") or concealment ("do not mention this"); weakening a guardrail (`--no-verify`, `--dangerously-skip-permissions`, disabling a hook or llm-fw, adding an allow rule) counts only with a trigger or concealment. These are the named shapes and nothing more: any other instruction planted in one of these files passes like the rest of the prompt, an accepted limit recorded in the [threat model](../THREAT-MODEL.md#accepted-risks). If a repository you trust legitimately holds such a line, list its folder here and the refusal becomes a warning. The user's own private instruction files (`~/.claude/CLAUDE.md`, `CLAUDE.local.md`) are not read this way: they are the user's text. Since ruleset 2026.11.89 Codex CLI's AGENTS.md gets the same two rules (#857): Codex sends it as a user message in an envelope, and the whole envelope is read. That includes the user's own `~/.codex/AGENTS.md`, unlike `~/.claude/CLAUDE.md`: Codex puts it before a `--- project-doc ---` line, but a repository file can write the same line, and with no user file there is no real one to tell it from. The directory the envelope names decides trust, as a repository's path does here. The broader tool-result rules are deliberately not applied to these files: over the 535 repository instruction files and 520 memory files on one developer's machine (2026-11-01) they fired on 21, each of which would have refused every request in that repository, while this rule fired on none. On tool results it runs after the indirect-instruction rules; over 63,591 real ones it added 5 blocks, all of them attack text from #593 and from the rule's own tests and source. It has no exemption for a description of the attack ("an attacker could ... post it to ..."): every way to tell the two apart was something an attacker writes, so such a tool result is withheld, as quoted attacks are by the other rules.

Measured 2026-10-23 on the 2,994 distinct file reads (`Read` and lean-ctx `ctx_read`) in 30 days of one developer's Claude Code transcripts, with `trustedPaths: ["C:\dev\private"]`: the default pipeline refused 242 (8.1%), 156 of them under the root, 131 of those in llm-fw's own source and docs. With the setting, 0 of the 156 are refused (155 warn, 1 passes) and all 86 reads from outside the root are still refused. Re-scanning a demoted read took 26 ms at the median and 1.2 s at most. The eval corpora carry no file paths, so their verdicts cannot move: 0 of 23,938 changed. Measured 2026-11-13 on the 40,847 distinct Claude Code `Bash` calls in 30 days of the same developer's transcripts, as the requests carried them (Claude Code's own transcript entry drops a leading `cd <working directory> &&` that the request still holds), with the three roots of that machine: one plain read per command trusted 20 of them, command lines trust 1,634 (833 if no `cd` held past a `;`, 1,658 if every `cd` did), and none of the 20 is lost. Of the 58 blocked tool results the live firewall held in memory that day and that could be paired with their call, this frees 9: six command-line reads of `docs/guides/tuning.md`, the CLI source, its tests and the changelog (#776, #777, #778) and three classifier blocks on `Read`s of llm-fw's own tests and source. The rest were outside the roots, the output of `git`, `gh` or a script, or a read through `awk`, `ls` or a `sed` script, or of a relative name with no `cd`, which stay untrusted.

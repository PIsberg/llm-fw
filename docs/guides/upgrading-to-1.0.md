[llm-fw](../../README.md) > [Documentation](../README.md) > Upgrading from 0.8 to 1.0

# Upgrading from 0.8 to 1.0

Everything between 0.8.0 (2026-10-23) and 1.0 that can stop a working setup,
or make the firewall refuse or withhold traffic it used to pass, in one place.
Each release's own notes are in [CHANGELOG.md](../../CHANGELOG.md) and
[CHANGELOG-ARCHIVE.md](../CHANGELOG-ARCHIVE.md); from 1.0 on, what semver
covers is in [STABILITY.md](../STABILITY.md).

Upgrading from a 0.9.x release, read the sections for the releases after
yours: each item names the release that brought it.

## Act before you upgrade

These stop a command, a script or a config that worked on 0.8.

- **Config is no longer read from the working directory** (0.9.1,
  GHSA-4578-7p8f-hc8r). A `.llm-fw.json`, `.llm-fwrc*`, `llm-fw.config.js`
  or a `"llm-fw"` key in `package.json` in the directory llm-fw starts in is
  ignored, with a warning naming it. Move the settings to
  `~/.llm-fw/config.json`, or name the file with `LLM_FW_CONFIG=<path>`.
  JavaScript and YAML config files are not supported.
- **A misspelt or unknown flag stops the command** (0.9.2). `llm-fw start
  --obeserve` used to start in enforce mode; it now exits 1 and suggests
  `--observe`. A script that passed a flag a subcommand never read fails
  where it used to run.
- **The scan-latency metric is `llmfw_scan_duration_seconds`** (0.9.1), in
  seconds, with buckets from 0.005 to 2.5. Rename it in dashboards and alerts,
  and divide their thresholds by 1000.
- **Audit records and webhook batches carry `"schema": 1`** (0.9.1), and the
  webhook no longer sends prompt text unless `audit.includePayloads` is on.
- **A caller on this machine needs the local token for the dashboard API**
  (0.9.9, #976). `curl http://127.0.0.1:7731/api/...` and any script or agent
  that drives the dashboard gets 401 until it sends
  `-H "Authorization: Bearer $(cat ~/.llm-fw/local-token)"`. The token changes
  on every `llm-fw start`, so read the file on each call. A gateway client on
  this machine with custody keys sends it as `X-Llm-Fw-Key`.
  `dashboard.requireAuth: false` restores anonymous access.
- **A `targets` or `extraTargets` entry that is not a plain host name stops
  the config from loading** (0.9.9, #979). An entry with a port
  (`host:8000`) or a wildcard never matched a connection; remove it.
- **The gateway applies the request-rate limit, token budget and loop
  detector, per tenant or client address** (0.9.9, #912). More than 60 model
  calls a minute from one address, or the same body four times in 10 s, gets a
  429. Raise `dos.maxRequestsPerMinute` or set `dos.enabled: false`.

## Defaults that moved

Each can be put back with the setting named.

| Since | Default now | Effect | Old behaviour |
| --- | --- | --- | --- |
| 0.9.2 | `detection.surfaces.tool_result.onBlock: withhold` | A blocked tool result is replaced with a fixed notice and the rest of the request goes on, instead of refusing the request | `refuse` (`LLM_FW_TOOL_RESULT_ON_BLOCK`) |
| 0.9.2 | `detection.surfaces.prompt.olderTurns: withhold` | A blocked user message that is not the newest is withheld; the newest still refuses | `refuse` |
| 0.9.4 | `proxy.inspectChatgptBackend: true` | Codex CLI signed in with ChatGPT is inspected, so it can be refused like any other client | `false` restores the tunnel |
| 0.9.4 | `updateCheck: true` | `llm-fw start` asks the npm registry once for a newer version; it never delays startup and sends nothing about you | `false` or `LLM_FW_UPDATE_CHECK=false` |
| 0.9.4 | `detection.classifier.requireCorroboration: true` | With the opt-in classifier on, a classifier hit alone warns, and a tool result needs 0.999 to block | `false` |
| 0.9.5 | `detection.workerInference: true` | The model runs on a worker thread: about 30 MB more at startup, 60 to 75 MB under load | `LLM_FW_WORKER_INFERENCE=false` |
| 0.9.5 | `detection.embedding.spinWait: false` | Far less CPU (191% of one core against 1,181% at one client), one client served more slowly (32.1 against 51.5 req/s) | `true`, needs a restart |
| 0.9.7 | `detection.combinedBlockScore: 30` | Two weak signals on the same text block together | `0` |
| 0.9.9 | New CAs last two years | An existing ten-year CA is kept; `llm-fw doctor` warns about it and `llm-fw setup --renew-ca` replaces it | keep the old CA |

## More traffic is inspected, and some of it can now be refused

- **Antigravity, Gemini CLI and Gemini Code Assist** are inspected from 0.9.5.
  Their hosts are new default targets; an install that overrides `targets`
  wholesale does not pick them up (use `extraTargets`).
- **Instruction files can refuse a request** (0.9.5). A CLAUDE.md, rules or
  memory file holding one of the named planted-instruction shapes refuses
  every request that carries it, until the line is removed or the file is
  under `trustedPaths`, which warns instead.
- **A request body that is not exactly readable JSON is refused** instead of
  forwarded unscanned (0.9.1), and a compressed body is decoded before the
  scan and refused when it cannot be.
- **The gateway runs the response-side gates** on JSON and SSE answers, and
  reads Bedrock event streams and Cohere v1 streams (0.9.9).
- **More planted instructions in tool results and documents are blocked**
  (0.9.10): instructions hidden by encoding, payments redirected to a named
  account, a conversation or sensitive data sent to an outside address, and
  text that gives the agent a new role or claims to come from its user.
- **More of an Anthropic request is scanned** (0.9.11): system entries among the
  messages, message batches, and a document's title and context.
- **A request body nested more than 512 levels deep is refused** (0.9.11).
- **False-positive marks for ASCII smuggling** made before 0.9.5 no longer
  apply; mark the block again.

## Detection

Verdicts are governed by the ruleset version, not by semver
([STABILITY.md](../STABILITY.md)): every release can block text an earlier
one passed, and the reverse. Each release's notes give the row-by-row count
(`npm run verdicts:diff`) and the held-out recall it measured.

To see what a new release would do to your own traffic before it enforces:

1. Start it in observe mode (`llm-fw start --observe`) and work as usual.
2. Read the events it would have blocked on the dashboard.
3. Triage a false positive with `llm-fw fp` (`fp check <id>`, `fp record
   <id>`, `fp unblock <id>`), or mark it on the dashboard.
4. Switch back to enforce.

## After upgrading

`llm-fw doctor` diagnoses the interception setup (the CA and its trust, the
proxy environment variables, the sinkhole) and prints fixes. Run it once
after the upgrade, and `llm-fw setup --renew-ca` if it reports a
ten-year CA you want replaced.

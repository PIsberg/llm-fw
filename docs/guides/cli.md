[llm-fw](../../README.md) > [Documentation](../README.md) > CLI reference

# CLI reference

Every command and flag, the built-in diagnostics, and the dashboard.

## CLI reference

| Command | Description |
|---------|-------------|
| `llm-fw setup` | Generate CA cert (an existing valid one is kept), install to trust store, download model, set `HTTPS_PROXY` + `NODE_EXTRA_CA_CERTS` (user env / shell profile), auto-configure the proxy in detected VS Code / Antigravity IDE settings, and enable the sinkhole when run with admin/root (covers both proxy and Node.js/native tools) |
| `llm-fw setup --proxy-only` | Skip the sinkhole; configure proxy mode only (no admin needed) |
| `llm-fw setup --renew-ca` | Replace the CA even while it is valid, trust the new one and remove the old one from the OS trust store; the old certificate is kept as `ca.crt.replaced-<timestamp>`, its key is deleted. A CA lasts two years; one made before #980 lasts ten, and `doctor` names it. Without the flag, setup replaces a CA only when it is missing, unreadable, mismatched, on another CRL address, expired, or within 30 days of expiring |
| `llm-fw setup-judge` | Install Ollama model and enable Stage 3 judge |
| `llm-fw start` | Start proxy and dashboard. One instance runs at a time: a second `start` replaces the running one (including one `install-service` launched) and prints the PID it replaced. When another program holds the proxy or dashboard port, `start` exits 1 and names its PID rather than stopping it; only a port that answers as llm-fw is taken over |
| `llm-fw stop` | Ask the running process to shut down gracefully (restores the hosts file and removes the port redirect if sinkhole mode, closes the proxy, gateway, dashboard and modules, flushes the audit log; a step that has not finished after 10 s is named and the process exits anyway), on Windows too; signals it after 5 s if it does not answer |
| `llm-fw status` | Show running state, enforcement (`observe` means nothing is blocked), proxy, sinkhole, gateway and dashboard URLs, as the running process recorded them in `<LLM_FW_DIR>/llm-fw.state.json` |
| `llm-fw doctor` | Diagnose the interception setup and print a fix for anything that's off (`--json` for machine-readable output) |
| `llm-fw install-service` | Register llm-fw to auto-start at login (Task Scheduler / launchd / systemd --user), for your user only and without admin rights |
| `llm-fw uninstall-service` | Reverse `install-service` |
| `llm-fw fp` | Triage false positives on the running firewall without printing the blocked text: `list` the blocked events by id and rule, `check <id> --in <path> --contains <text>` to compare one with its likely source (counts only), `record <id> --reason` to keep it in `whitelist.json`, `unblock <id> --reason` to record and mark it, `undo <hash>` to remove a mark. See [Triage from the command line](tuning.md#triage-from-the-command-line) |
| `llm-fw uninstall` | Reverse `setup`: trust store (on Windows the machine and the user Root store), hosts file, port redirect, env vars, IDE settings and the CA, and the auto-start entry `install-service` registered. Keeps your settings, false-positive lists, audit log and licence; `--purge` deletes all but the licence, `--keep-model` keeps the model cache. See [Uninstall](client-setup.md#uninstall) |
| `llm-fw license` | Print the licence terms and this machine's licence state. `--activate <key>` / `--deactivate` store or remove a key bought at deversity.se/llmfw, `--activate-file <path>` / `--deactivate-file` an offline licence file, `--status` prints the state only, and `--verify` checks the key with Keygen, the only licensing call that uses the network. See [LICENSING.md](../LICENSING.md) |
| `llm-fw --version` | Print the installed version (`-v` and `version` work too) |

A subcommand refuses an option it does not know, and names the nearest one it does:
`llm-fw start --obeserve` exits 1 with `did you mean --observe?` rather than starting in enforce
mode. `--help` or `-h` after any subcommand prints the usage text without running it.

## Diagnostics (`llm-fw doctor`)

If traffic isn't being intercepted, run `llm-fw doctor` to check the whole setup at a glance. Each check is ticked (`✓`), flagged as a warning (`⚠`), or failed (`✗`) with the exact command to fix it printed underneath. It is mode-aware — `HTTPS_PROXY` is required in proxy mode but optional under the sinkhole — and exits non-zero if any check fails (handy for CI/scripts; add `--json` for machine-readable output).

What it verifies:

- **Node.js runtime** — the Node running llm-fw has the December 2026 Node.js security fixes (22.24.0, 24.24.0 or 26.15.1 and newer). llm-fw parses every request body and TLS-verifies every provider response on Node's own code, so Node 26.15.0 and older 26.x are exposed to CVE-2026-143945 (critical, memory corruption in `JSON.parse`) from any client; `start` prints the same warning. An end-of-life line (23, 25) gets no fix at all.
- **Process & listeners** — `llm-fw` running, proxy + dashboard ports accepting connections, and (in sinkhole mode) the sinkhole TLS server on its HTTPS port.
- **CA** — `~/.llm-fw/ca.crt` exists and that same certificate, matched by fingerprint, is in the OS trust store (on Windows the machine's or your user's Root store). A store that holds only an older llm-fw CA is a warning, not a tick: tools that read the OS store, such as Antigravity's `agy`, fail TLS against it with "certificate signed by unknown authority". The fix lines include `certutil -user -addstore`, which needs no admin. `llm-fw start` runs the same comparison and prints the same fix when it fails, except in standalone server mode and on Linux with no installed copy of the CA.
- **Environment** — `HTTPS_PROXY` points at the proxy and `NODE_EXTRA_CA_CERTS` points at the llm-fw CA (required by Node.js clients like Claude Code and the SDKs). `setup` sets both persistently, but `doctor` inspects the **current shell**. When they are persisted but missing from this shell (it was opened before setup), it warns "set for new terminals, but not in this one" instead of failing: open a new terminal, or run the per-session command it prints.
- **Sinkhole plumbing** — provider hosts are redirected to `127.0.0.1` in the hosts file and the OS-level `:443` redirect is in place (Windows `netsh portproxy`, macOS `pf` in the anchor `com.apple/llm-fw`, Linux `iptables`).
- **Windows only** — the **IP Helper service (`iphlpsvc`)** is running, which `netsh portproxy` depends on; if stopped, doctor prints `sc config iphlpsvc start= auto` / `net start iphlpsvc`.

```text
$ llm-fw doctor
  ✓ llm-fw process running (PID 9076)
  ✓ CA trusted in OS trust store
  ✓ HTTPS_PROXY = http://127.0.0.1:8080
  ✗ IP Helper service (iphlpsvc) not running — portproxy cannot forward :443
      ↳ sc config iphlpsvc start= auto
      ↳ net start iphlpsvc   # or: Start-Service iphlpsvc
```

## Dashboard

Open [http://localhost:7731](http://localhost:7731) while the proxy is running.

The page follows the OS light or dark scheme. The sun/moon button in the header
overrides it, and the choice is stored in the browser (localStorage), not in
`config.json`. The header also carries the mode chips (`--observe`, sinkhole,
gateway) and a live indicator for the event stream. The page loads nothing from a
third party: fonts are system stacks and every style and script is inline, and the
page is served with a `Content-Security-Policy` that says so to the browser (nothing
external may load, only same-origin requests, no framing by another site), so the
dashboard cannot be embedded in an `<iframe>` on another page.

- **`llm-fw feedback-export [--out <file>]`** writes events recorded as false positives to a local eval file for `npm run fpr`; see [Tuning](tuning.md#false-positive-suppression-list).
- **Events tab** — live feed of every blocked or warned request: timestamp, detection stage, risk score, cosine similarity, target API, payload preview. A filter box finds an event by id, endpoint, target or payload, and `/#event=<id>` (the link a blocked client is given) opens one directly. Expand any event to see its id, the full payload, **Record as false positive (audit only)** (audit trail, persisted to `~/.llm-fw/whitelist.json`; it does not unblock anything), and, on blocks about one scanned text (a prompt, system prompt, tool result or document), **Mark false positive (suppress future matches)**, which actually changes future behavior (see [False-Positive Suppression List](tuning.md#false-positive-suppression-list)). Its **Report** menu, like the one in the header, opens a GitHub issue or an email for a bug or problem or a wrong verdict, pre-filled with the llm-fw version, ruleset, mode and the event.
- **Live Traffic tab** — throughput, service utilization and recent connections. Each connection is labelled **Inspected** (a target host: TLS-intercepted and scanned) or **Not inspected** (any other host: an end-to-end tunnel whose contents llm-fw never sees), with a count of each.
- **MCP Traffic tab** — MCP and tool-use requests that passed every check (the tools each request exposed to the model). They used to share the Events feed, where they arrived on every agent request and buried the findings; the tab label counts them. A summary table at the top has one row per tool with its calls, its results and when it was last seen (the tool lists a request exposes and anything without a tool name have rows of their own; a result that a thread continuation sends without its call is named from the call in the response before it); click a tool to show only its traffic, and click it again to show everything.
- **Prompts tab** — the prompts users typed, newest first, with a search box and filters for target, model, client and time range (see the [Prompt monitor](token-savings.md#prompt-monitor)). Off until you switch it on there or on its Modules card; switching it off forgets them.
- **Modules tab** — one card per gateway module (see [Token savings](token-savings.md)) with its on/off toggle, tokens saved, original tokens, savings ratio and requests examined (the Usage Meter shows the provider-reported input, cache reads and writes and output instead, [Provider Costs](token-savings.md#provider-costs) tokens and cost per provider and model, and the Prompt Monitor how many prompts it holds), above a live table of the requests it rewrote: target, path, tokens before and after, and the saving. Under `--observe` a row says **would save**: the request went upstream unmodified.
- **Playground tab** — test any detector (prompt injection, ASCII smuggling, RAG poisoning, DLP, MCP tools, URL/exfil, DoS) from one place, with one-click examples of what gets caught, and no real API client needed. Text categories include a **Translate** control to re-express the input in any Google-Translate-supported language and re-run the pipeline.
- **Settings tab** — every defense is toggleable live, with an inline explanation of what it does and what each mode means, grouped by category (Prompt Injection incl. many-shot/crescendo, Data & Context incl. planted instructions in tool results and memory poisoning, each with a block or audit mode, Non-text, MCP, Network, DoS). An **Advanced — Tuning** group exposes the numeric knobs (heuristic/embedding thresholds, DoS rate/token limits) and the judge model as validated number/text inputs. All changes apply on the next proxy request and persist to `~/.llm-fw/config.json` — no restart.

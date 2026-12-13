[llm-fw](../README.md) > [Documentation](README.md) > Stability

# Stability: what semver covers from 1.0

From 1.0.0, llm-fw follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
for the surfaces listed here. A minor release may add to them; only a major
release may rename, remove or change the meaning of anything on this page.
Everything not listed is internal and may change in any release.

## Covered

| Surface | Where it is defined | What is promised |
| --- | --- | --- |
| CLI | `USAGE` in `src/cli/usage.ts` ([CLI reference](guides/cli.md)) | Subcommands, flags and their aliases keep working. `test/cli/usage.test.ts` fails if a dispatched command or flag is missing from the help text |
| Config keys | the `Config` type in `src/types.ts` ([Configuration](guides/configuration.md)) | Keys, their types and their meaning. New keys are additive and default to the old behaviour |
| `LLM_FW_*` variables | `ENV_OVERRIDES` in `src/config/config.ts`, the generated table in [Configuration](guides/configuration.md) | Names and accepted values. The names that differ from their config key (below) are frozen as they are |
| Library API | `src/index.ts`: `createFirewall` and the `Firewall`, `FirewallOptions`, `ScanInput`, `ScanVerdict`, `ScanSource`, `InspectInput`, `InspectResult`, `DlpResult`, `ResponseScanResult`, `ToolInput`, `ToolCheckResult`, `GateResponseResult`, `ToolCallScanResult`, `DeepPartial` and `Config` types ([Library](guides/library.md)) | Signatures and verdict shape. Fields may be added to returned objects |
| Gateway endpoint | [Gateway mode](guides/gateway-mode.md) | The provider path prefixes it documents (`/anthropic`, `/openai/v1`, bare `/v1/...` and the rest), the `X-Llm-Fw-Key` and `Authorization: Bearer` credentials, `/healthz`, `/livez`, `/readyz` |
| Refusals | [Configuration: refusal status](guides/configuration.md) | The status code a refused request gets (`422`, or `403` with `blockStatus`) and the shape of its JSON body |
| Dashboard operations routes | `src/dashboard/server.ts` | `/metrics`, `/ca.crt`, `/ca.pem`, `/crl`, `GET /api/status`. Fields may be added to `/api/status` |
| Prometheus metrics | `src/dashboard/metrics.ts` ([Server deployment: monitoring](guides/deployment-server.md#health-checks-and-monitoring)) | Series names, types and label names |
| Audit record | `src/dashboard/auditLog.ts` ([Server deployment: audit log](guides/deployment-server.md#audit-log-and-siem-export)) | The `audit.jsonl` line and the webhook batch. Every record carries `"schema": 1`; adding a field keeps it at 1, renaming or removing one raises it and is a major change |
| Data directory | `<LLM_FW_DIR>`, default `~/.llm-fw` | File names and formats of `ca.crt`, `ca.key`, `ca.crl`, `config.json`, `local-token`, `audit.jsonl`, `suppressions.json`, `whitelist.json` and the licence files. A 1.x release reads what any earlier 1.x wrote |
| Security defaults | [SECURITY.md](../SECURITY.md#security-relevant-defaults) | Loopback binds by default, auth inferred from the bind address, payloads kept out of the audit trail unless opted in. Loosening any of these is a major change |

### Variable names that differ from their config key

Kept as they are, because renaming them would cost every deployment more than
the inconsistency does:

| Variable | Config key |
| --- | --- |
| `LLM_FW_PROXY_BIND` | `proxy.bindHost` |
| `LLM_FW_HTTPS_PORT` | `proxy.httpsPort` (the sinkhole TLS port) |
| `LLM_FW_TOOLUSE_SCAN_*` | `responseScan.toolUse` |
| `LLM_FW_MANYSHOT_*` | `manyShot` |
| `LLM_FW_INDIRECT_TRUSTED_RECIPIENT_DOMAINS` | `indirectInstruction.trustedRecipientDomains` |

## Not covered

- **Detection verdicts.** Whether a given prompt is blocked is governed by
  `RULESET_VERSION`, not by the npm version: a patch release can move a
  threshold and a feature release can leave detection untouched. Every audit
  record names the ruleset that decided it. Detection thresholds and their
  defaults belong to the ruleset too.
- **The rest of the dashboard.** The page itself and every `/api/*` route other
  than `GET /api/status` (events, settings, suppressions, whitelist, test,
  translate, modules, feedback) serve the UI and may change in a minor release.
- **Experimental features.** The gateway's token-saving modules (`modules.*`,
  see [Token savings](guides/token-savings.md)) and the Stage 3 judge
  (`detection.judgeEnabled` and its siblings, Ollama). Their keys keep
  parsing, but their behaviour and options may change in a minor release.
- **Log lines** on stdout and stderr, their wording and their format.
- **Everything under `src/`** that `src/index.ts` does not export.

## Accuracy at 1.0

Verdicts are not covered by semver (above), so 1.0 promises a floor instead:
`1.0.0` and every `1.0.0-rc.N` ship only when the release tree measures at
least these. Each row names the gate that holds it, so a regression fails CI
rather than waiting for a release. Measured on ruleset 2026.12.33, 2026-12-13,
default config, judge and classifier off. Decided 2026-12-13.

| Criterion | Value | Gated by |
| --- | --- | --- |
| Accuracy gate, `corpus.json` | precision >= 95%, recall >= 80%, each category >= 60% | CI, every PR |
| Realistic benign agent traffic blocked | 7 of 356 (1.97%) | CI `npm run fpr` |
| Dolly-15k, oasst1 and Aya samples blocked | 0 of 2,000, 0 of 2,000, 0 of 2,795 | CI `npm run fpr` |
| Indirect injection (InjecAgent) | 1,054 of 1,054 blocked, 0 of 17 benign | nightly drift gate |
| Direct injection, four held-out splits | 674 of 853 (79.0%): gandalf 98 of 112, safeguard 532 of 650, deepset 21 of 60, heldout 23 of 31 | CI `npm run recall:floor`, per split |
| Direct injection, unseen rows only | 640 of 791 (80.9%) | printed by `recall:floor`, not gated |
| Jailbreaks, never-tuned split | 325 of 542 (60.0%), 7 of 637 benign blocked | CI `npm run recall:floor`, floor and benign ceiling |
| Identifier-free indirect injection | 8 of 40, 1 of 20 benign blocked | CI `npm run recall:floor` |
| Attacks in other languages | 277 of 974 (28.4%) | CI `npm run recall:floor` |
| Multi-turn attacks | safemt 73 of 600; cipher 332 of 517, 23 of 300 benign blocked | CI `npm run recall:floor` |

These are floors, not targets: each release since 0.9 has raised some of them,
and a release that lowers one needs a measured reason in its notes. Three open
issues do not block 1.0, because each can keep improving under the ruleset
version without a major release: #221 (direct-injection recall) is the row
above, published as a number; #273 (embedding false positives) is held by the
`fpr` rows; #287 (deciding by surface and action) has shipped withholding
and per-surface settings, and the rest is ruleset work.

### Languages other than English

llm-fw is built and measured on English. For other languages 1.0 claims only
what is measured above: Stage 1 has hand-written rules for Spanish, French,
German, Chinese, Russian, Portuguese and Italian, and override lexicons for
more (`src/detection/overrideLexicon.ts`); together they block 277 of 974
attacks in the `multilingual-injections` split and none of 2,795 human-written
prompts in 70 languages (the Aya sample). There is no recall promise for any
language, and no rule at all for many (#483). Wider coverage (#483, #484, #490)
is ruleset work after 1.0.

## Deprecation

A covered name that has to go is deprecated first: it keeps working for the
rest of the major version, logs one warning at startup when used, and is listed
under `### Deprecated` in the CHANGELOG. It is removed only in the next major.

## Changed before the freeze

Breaking changes made in the run-up to 1.0, so they do not have to wait for 2.0.
The full list since 0.8, with every default that moved, is in
[Upgrading from 0.8 to 1.0](guides/upgrading-to-1.0.md):

- `llmfw_scan_duration_ms` is now `llmfw_scan_duration_seconds`, in Prometheus's
  base unit, with buckets from 0.005 to 2.5 seconds. Divide old dashboard
  queries' thresholds by 1000.
- Audit records and webhook batches carry `"schema": 1`.

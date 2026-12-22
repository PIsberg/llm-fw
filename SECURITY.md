# Security policy

llm-fw is a local prompt-injection firewall. It terminates TLS for the traffic it
inspects, holds a locally generated CA, and serves an operator dashboard on
loopback. A defect in any of those is a defect in a security boundary, so
reports are welcome.

## Supported versions

Fixes land on `main` and ship in the next release. From 1.0.0, the latest
`1.x` minor is supported, and a security fix ships as a patch on it. Until
1.0.0 is published, the latest `0.9.x` release and the newest `1.0.0-rc.N`
are supported; there are no backports to earlier `0.x` lines.

| Version | Supported |
| ------- | --------- |
| 0.9.x   | yes       |
| 1.0.0-rc.N | the newest rc, until 1.0.0 |
| 1.x     | from 1.0.0 |
| < 0.9   | no        |

## Reporting a vulnerability

Report privately through GitHub, at
<https://github.com/PIsberg/llm-fw/security/advisories/new>. That opens a draft
advisory visible only to the maintainers.

Do not open a public issue for a vulnerability. Public issues are the right
place for everything else, including hardening ideas that do not describe a
working attack.

Useful in a report:

- the version (`npm ls -g llm-fw`) and the operating system,
- the configuration involved, with any keys redacted,
- what an attacker gains, and what access they need to start,
- a reproduction: a request, a config, or a short script.

## What to expect

- Acknowledgement within 5 working days.
- An assessment, with a severity and a rough fix timeline, within 10 working
  days.
- A fix released as a patch version, and a published GitHub advisory once the
  fix is available. Reporters are credited unless they ask not to be.

This is a small project maintained by one person; those are targets, not a
contractual SLA.

## Security review

No external penetration test has been done, and none is planned for 1.0
(decided 2026-12-13). What has been done instead: a written threat model
([docs/THREAT-MODEL.md](docs/THREAT-MODEL.md)) whose every mitigation names the
code that enforces it; 14 published advisories (5 high, 9 medium); the 8 issues
filed from an internal audit on 2026-11-29, all closed; CodeQL, Semgrep, njsscan, Snyk and Socket in CI; and, before
1.0.0, an attack on a server install from a second host
([docs/plans/PLAN-1.0.md](docs/plans/PLAN-1.0.md), Phase 3). The decision is
revisited if an operator needs an external report.

## Scope

In scope:

- bypassing the detection pipeline so a payload the firewall claims to block
  reaches the upstream model,
- leaking inspected traffic, prompts, API keys, or the generated CA private key,
- anything reachable from the network on the proxy or dashboard listener,
- privilege escalation through the CLI, the installed service, or the licence
  check.

Out of scope:

- missing detections on novel injection phrasings. Detection is heuristic and
  probabilistic; a payload that scores below the threshold is a tuning issue, so
  open a normal issue with the payload.
- attacks that need an attacker who already has local code execution as the user
  running llm-fw,
- advisories against dependencies with no reachable path from llm-fw's code,
- reports produced only by a scanner, without a demonstrated impact.

## Dependency advisories with no patch

None in the direct dependency tree. Certificate and CRL generation now run on
`node:crypto` directly (#254), removing the last direct dependency that carried
an unpatched advisory ( pinned by `test/proxy/forge-advisory.test.ts`). See
`NOTICE.md` for transitive advisories in `@huggingface/transformers`'s image
subtree (`sharp`), which llm-fw never imports or executes.

### CI tooling: the Semgrep lock

`.github/semgrep/requirements.txt` pins the Python environment the Semgrep CI
job installs. It is not part of the npm package or the container image. The
advisories below sit in it because Semgrep itself pins the vulnerable versions, so
neither can move until a Semgrep release relaxes its pins (#995):

| Package | Advisory | Why it is accepted |
| --- | --- | --- |
| `mcp` 1.29.0 | GHSA-qx49-fqc8-xw99 (OAuth client can send credentials to a server-chosen host), GHSA-84m7-p3x7-pcfv | Semgrep pins `mcp==1.29.0`. CI runs `semgrep scan` only and never starts Semgrep's MCP server or acts as an MCP client (#433) |
| `wcmatch` 8.5.2 | GHSA-53pm-wgxf-c6qf (slow multi-star patterns) | Semgrep pins `wcmatch~=8.3`. The job matches this repository's own file names only |

The weekly `semgrep-lock-freshness.yml` regenerates the lock when Semgrep
releases, proves it installs, pushes it to `chore/semgrep-lock-refresh` and
opens or updates an issue with a link that opens the pull request. The
repository keeps "Allow GitHub Actions to create and approve pull requests"
off, so no workflow token can approve a pull request (#432).

### npm dependencies

Every package in `package-lock.json` has to be named in
`.github/npm-allowlist.json`, or `Build & Test` and the release build stop before
they install anything. No dependency install script runs in CI or in the image
build, and registry signatures are verified before a publish. The job that can
publish to npm installs no dependency, and its outbound calls are limited to a
list of hosts (#1070).
[docs/DEPENDENCIES.md](docs/DEPENDENCIES.md#what-stops-a-bad-package) lists each
gate and what it does not cover.

### CI tooling: the Actions lockfile

Every workflow pins its actions to a commit SHA, and
`.github/workflows/actions.lock` records each commit together with the owner
and repository ids it belongs to. A SHA alone does not say where the code
comes from: GitHub resolved a pinned commit through the action's whole fork
network, so a commit pushed to a fork ran under the original action's name,
allowlists and required SHA pinning notwithstanding. With the lockfile the
runner refuses a commit that is not in the recorded repository's history.

After adding or bumping an action, run `gh actions-lock` (the
`github/gh-actions-lock` extension) and commit the updated lockfile.
`test/ci/actionsLock.test.ts` fails a pull request whose workflows use an
action the lockfile does not list. The lockfile does not make a compromised
upstream release safe, and it does not cover the actions inside an external
reusable workflow.

## Security-relevant defaults

Worth knowing before reporting, and worth checking in your own deployment:

- The proxy (`127.0.0.1:8080`) and the dashboard (`127.0.0.1:7731`) bind to
  loopback by default. `start --standalone`, or setting `bindHost`, exposes
  plaintext of everything being inspected to the network.
- The CA private key lives under the llm-fw data directory (`~/.llm-fw` unless
  `LLM_FW_DIR` says otherwise). Anything that can read it can impersonate every
  host the proxy intercepts.
- A loopback caller whose `Host` header names loopback bypasses the dashboard's
  token auth. Mutating endpoints are additionally protected by a same-origin
  check, so any local process is inside that boundary, but a web page that
  rebinds its own domain to `127.0.0.1` is not: its `Host` names its domain, and
  such requests must present the token. The token gate applies to non-loopback
  callers.

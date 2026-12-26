[llm-fw](../../README.md) > [Documentation](../README.md) > Server deployment

# Running llm-fw on a server

How to run one firewall for many clients: which mode to pick, how to start it
under systemd, Docker or Kubernetes, what to pin before anyone connects, and
what to check when it misbehaves.

The companion guide is [Client setup](client-setup.md), which covers the other
end of the connection.

## Table of contents

- [Pick a mode first](#pick-a-mode-first)
- [Host requirements](#host-requirements)
- [Install](#install)
- [Pin your tokens before you bind](#pin-your-tokens-before-you-bind)
- [Standalone forward-proxy server](#standalone-forward-proxy-server)
- [Gateway server](#gateway-server)
- [Run it under systemd](#run-it-under-systemd)
- [Docker](#docker)
- [Kubernetes](#kubernetes)
- [Ports and firewall rules](#ports-and-firewall-rules)
- [Authentication reference](#authentication-reference)
- [Persistence and backup](#persistence-and-backup)
- [Audit log and SIEM export](#audit-log-and-siem-export)
- [Health checks and monitoring](#health-checks-and-monitoring)
- [The judge (Ollama), optional](#the-judge-ollama-optional)
- [Upgrades](#upgrades)
- [Hardening checklist](#hardening-checklist)
- [Limitations to know before you commit](#limitations-to-know-before-you-commit)
- [Troubleshooting](#troubleshooting)

---

## Pick a mode first

Everything downstream depends on this choice.

| | Forward proxy (`--standalone`) | Gateway (`--gateway`) |
| --- | --- | --- |
| What the client changes | `HTTPS_PROXY` plus a trusted CA | its SDK `base_url` |
| CA distribution | required on every client | none |
| Works in CI, containers, serverless | no | yes |
| Provider API keys held server-side | no | yes |
| Request-side detection | yes | yes |
| Response-side detection (exfiltration, MCP tool-call gate, harmful compliance, tool-use args) | yes | yes (#875, #973); a compressed stream passes unread on both |
| System-prompt canary (`responseScan.canary`, opt-in) | yes | yes (#552) |
| Covers non-LLM traffic (URL filter, host taint) | yes | no |
| Per-tenant tokens and quotas | no | yes |

The gateway reads answers with the proxy's own gates (#875, #973): JSON, SSE,
Bedrock's `converse-stream` and `invoke-with-response-stream`, Cohere v1
streams and untyped answers. Neither surface reads a compressed stream; the
gateway asks providers for uncompressed answers, so it only meets one from a
provider that compresses regardless.

Both listeners can run in the same process. `llm-fw start --standalone --gateway`
is a valid and common combination: proxy-capable clients get full coverage,
everything else uses `base_url`.

---

## Host requirements

- **Node.js 22 or newer.** Enforced by `engines` in `package.json`. Run a release
  with the December 2026 Node.js security fixes (22.24.0, 24.24.0 or 26.15.1 and
  newer): llm-fw parses every request body on Node's own `JSON.parse`, which in Node
  26.15.0 and older 26.x corrupts memory on a malformed document (CVE-2026-143945,
  critical; 22 and 24 are not affected). `llm-fw start`
  warns and `llm-fw doctor` reports it. The container image pins a patched Node by
  digest, so it is only the npm install where the runtime is yours.
- **Memory.** The Helm chart requests 1Gi and limits 2Gi, which is a sound
  starting point. `llm-fw start` loads the always-on embedding model **eagerly,
  before any listener binds**, and then keeps it resident, so the process takes
  several seconds to become reachable on a cold start.
- **Disk.** A few hundred MB for the model cache, plus whatever you allow the
  audit log to grow to (64 MiB per generation, one generation kept, by default).
- **CPU.** Detection is CPU-bound. Scanning is the work; forwarding is not.
- **No root needed** for proxy or gateway mode. Root or Administrator is only
  needed for the sinkhole and for installing the CA into a machine trust store,
  and the sinkhole is disabled in standalone mode anyway.

---

## Install

```bash
npm install -g llm-fw
llm-fw setup --proxy-only
```

`setup` generates the CA at `~/.llm-fw/ca.crt` and `~/.llm-fw/ca.key`, locks the
directory down to the running user (`chmod 0700`, or the `icacls` equivalent on
Windows), and writes `~/.llm-fw/config.json`. Running `setup` again keeps that
CA, so it never untrusts your clients, unless the key is missing or does not
match, the CA has expired, or its CRL URL no longer matches the dashboard
address (see the note under [Ports and firewall rules](#ports-and-firewall-rules)).

Use `--proxy-only` on a server. Plain `llm-fw setup` also tries to install the
sinkhole, which rewrites the hosts file and adds an OS-level `443` redirect. On
a shared server that is both useless (it only ever affects traffic originating
on the server itself) and disruptive.

Gateway-only deployments do not need the CA at all, but `setup` is still the
cheapest way to get a config file in place.

---

## Pin your tokens before you bind

This is the step that most often gets skipped and always hurts later.

Every listener infers its authentication requirement from its bind address
(`resolveAuthPolicy` in `src/auth.ts`): bound to loopback, no shared token is required;
bound anywhere else, a token becomes mandatory. A caller on the server itself
still presents the per-user local token to the dashboard, and to a gateway that
holds provider keys (#976): see below. If you have not configured one,
llm-fw generates a 48-character token **per process** and prints it at startup.

That generated token changes on every restart. Every client breaks on every
restart, every deploy, every crash-loop. Pin all three:

```bash
export LLM_FW_PROXY_TOKEN=$(openssl rand -hex 24)
export LLM_FW_GATEWAY_TOKEN=$(openssl rand -hex 24)
export LLM_FW_DASHBOARD_TOKEN=$(openssl rand -hex 24)
```

Use three different values. They protect different things: the proxy token
authorises traffic relay, the gateway token authorises API calls (and may be
standing in front of your provider billing), and the dashboard token grants read
access to captured prompt payloads plus write access to the defense toggles.

> **Boolean environment variables are strictly the string `true`.** Config
> parsing tests `v === 'true'`, so `LLM_FW_JUDGE_ENABLED=1` and
> `LLM_FW_JUDGE_ENABLED=yes` both evaluate to **false**. An empty string is
> ignored entirely rather than treated as false.

---

## Standalone forward-proxy server

```bash
llm-fw setup --proxy-only
LLM_FW_PROXY_TOKEN=... LLM_FW_DASHBOARD_TOKEN=... llm-fw start --standalone
```

`--standalone` (alias `--stand-alone`) does three things: forces
`proxy.mode` to `proxy`, binds the proxy and dashboard to `0.0.0.0`, and disables
the sinkhole. An explicit `LLM_FW_PROXY_BIND` or `LLM_FW_DASHBOARD_BIND` wins
over the wildcard, which is how you expose the proxy while keeping the dashboard
on loopback:

```bash
LLM_FW_DASHBOARD_BIND=127.0.0.1 llm-fw start --standalone
```

On start it prints the client setup commands with the server's LAN IP and the
proxy credential already inlined. Use what it prints.

**Serve the dashboard over HTTPS** when it is reachable from the network
(#977). Over plain HTTP its token and every captured payload cross the network
in cleartext, and `start` warns when the dashboard is bound off loopback
without TLS:

```bash
LLM_FW_DASHBOARD_TLS_CERT=/etc/llm-fw/dash.crt LLM_FW_DASHBOARD_TLS_KEY=/etc/llm-fw/dash.key \
  llm-fw start --standalone
```

(`dashboard.tls: { certFile, keyFile }` in a config file, as `gateway.tls`
for the gateway; read at start, so a change needs a restart.) The same port
then speaks HTTPS and still answers plain HTTP for `/ca.crt`, `/ca.pem` and
`/crl`. A client fetches the CA before it can trust anything, and the CRL URL
is baked into the CA and every leaf as `http://`: Windows Schannel rejects a
leaf whose CRL it cannot fetch. So the client setup step `curl -o llm-fw-ca.crt
http://<ip>:7731/ca.crt?download` is unchanged. A plain-HTTP request for
anything else from off this machine gets `403` before its token is read. A
caller on the server itself may still use plain HTTP, since loopback crosses
no network. Not covered: a reverse proxy that terminates TLS in front of the
dashboard already does this job, and the Docker and Helm paths keep the
dashboard on loopback.

### What clients need

The credential is not optional. An unauthenticated `CONNECT` is rejected with
`407 Proxy Authentication Required` before anything else happens, including
before the bypass tunnel and regardless of `LLM_FW_BYPASS`. The client-side form
carries the token in the proxy URL:

```bash
export HTTPS_PROXY=http://llm-fw:TOKEN@192.168.1.50:8080
```

Clients also need the CA. It is served unauthenticated on the dashboard port,
precisely so a client can bootstrap trust before it has a token:

```bash
curl -o llm-fw-ca.crt http://192.168.1.50:7731/ca.crt?download
```

Full per-OS and per-runtime instructions are in
[Client setup](client-setup.md#install-the-ca).

### Bind and token defaults

| Setting | Default | Under `--standalone` | Override |
| --- | --- | --- | --- |
| Proxy bind | `127.0.0.1` | `0.0.0.0` | `LLM_FW_PROXY_BIND` |
| Proxy token | not required | required, generated if unset | `LLM_FW_PROXY_TOKEN` |
| Dashboard bind | `127.0.0.1` | `0.0.0.0` | `LLM_FW_DASHBOARD_BIND` |
| Dashboard token | not required | required, generated if unset | `LLM_FW_DASHBOARD_TOKEN` |
| Gateway bind | `127.0.0.1` | `0.0.0.0` only if the gateway is enabled | `LLM_FW_GATEWAY_BIND` |
| Gateway token | not required | required, generated if unset | `LLM_FW_GATEWAY_TOKEN` |

Setting `proxy.requireAuth: false` (or `LLM_FW_PROXY_REQUIRE_AUTH=false`)
disables the check even on a wildcard bind. That is the one configuration that
produces an open relay reachable by any host that can route to the port. It
warns loudly at startup and nothing stops you. Do not do it.

### What actually gets intercepted

The proxy does not decrypt everything it carries. A host is intercepted only if
it matches `targets` (the built-in AI-provider host list) or
`proxy.interceptDomains` (by default `openai.azure.com`, `aiplatform.googleapis.com`,
`*-aiplatform.googleapis.com` for regional Vertex AI and `bedrock-runtime.*.amazonaws.com`
for every Bedrock region). An entry matches the host and its subdomains; one with a `*`
matches exactly one label in its place. Everything else is tunneled through without
inspection.

Two knobs control this fleet-wide, and both are worth knowing before you point a
hundred machines at the box:

- `LLM_FW_EXTRA_TARGETS` — comma-separated, **appends** to the provider list.
  Every entry must be a host name (letters, digits, `-` and `.`; no port,
  no wildcard), or `start` refuses the configuration and names the key (#979):
  in sinkhole mode each target becomes a line of the machine-wide hosts file.
- `LLM_FW_INTERCEPT_DOMAINS` — comma-separated, **replaces** the suffix list.
  Its entries may also hold `*` within a label, as the built-in
  `bedrock-runtime.*.amazonaws.com` does.

Overriding `targets` in a config file replaces the entire built-in registry
rather than adding to it. Use `extraTargets` instead.

Tunneled traffic is uninspected but not ungated: a CONNECT can still be refused
by the host taint check or the URL filter before the tunnel opens. See
[Limitations](#limitations-to-know-before-you-commit).

---

## Gateway server

```bash
LLM_FW_GATEWAY_TOKEN=... LLM_FW_GATEWAY_BIND=0.0.0.0 llm-fw start --gateway
```

**`--gateway` on its own binds to `127.0.0.1` and no remote client can reach
it.** Either add `--standalone` or set `LLM_FW_GATEWAY_BIND=0.0.0.0`. The Docker
image and the Helm chart both set that variable, which is why they work out of
the box.

The gateway listens on **8081** and serves **plain HTTP** by default. Clients
using `https://` need TLS terminated somewhere: an ingress or load balancer in
front (the usual arrangement), or served directly with
`LLM_FW_GATEWAY_TLS_CERT` and `LLM_FW_GATEWAY_TLS_KEY` pointing at PEM files.

Provider key custody is the gateway's main operational advantage. Set
`LLM_FW_GATEWAY_KEY_<SLUG>` and the gateway strips whatever credential the
client sent, along with every other credential header, and substitutes yours:

```bash
export LLM_FW_GATEWAY_KEY_ANTHROPIC=sk-ant-...
export LLM_FW_GATEWAY_KEY_OPENAI=sk-...
```

The slug is the environment-variable suffix, lowercased. Custody is opt-in per
provider: with no key configured for a slug, the client's own credential passes
through untouched.

Routing, tenants, quotas and the full provider list are in
[Gateway mode](gateway-mode.md).

---

## Run it under systemd

`llm-fw install-service` exists, but it registers the invocation as a bare
`node <script> start` with **no flags**, and it ignores any arguments you pass
it. It is built for a single-user desktop. On a server, write the unit yourself
so that mode and tokens are explicit.

`/etc/systemd/system/llm-fw.service`:

```ini
[Unit]
Description=llm-fw prompt injection firewall
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=llmfw
Group=llmfw
Environment=LLM_FW_DIR=/var/lib/llm-fw
EnvironmentFile=/etc/llm-fw/llm-fw.env
ExecStart=/usr/bin/llm-fw start --standalone --gateway
Restart=on-failure
RestartSec=5

NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/llm-fw
CapabilityBoundingSet=
AmbientCapabilities=

[Install]
WantedBy=multi-user.target
```

`/etc/llm-fw/llm-fw.env`, mode `0600`, owned by root:

```
LLM_FW_PROXY_TOKEN=...
LLM_FW_GATEWAY_TOKEN=...
LLM_FW_DASHBOARD_TOKEN=...
LLM_FW_DASHBOARD_BIND=127.0.0.1
LLM_FW_GATEWAY_BIND=0.0.0.0
LLM_FW_GATEWAY_KEY_ANTHROPIC=sk-ant-...
LLM_FW_AUDIT_ENABLED=true
```

Then:

```bash
sudo useradd --system --home /var/lib/llm-fw --shell /usr/sbin/nologin llmfw
sudo install -d -o llmfw -g llmfw -m 0700 /var/lib/llm-fw
sudo -u llmfw LLM_FW_DIR=/var/lib/llm-fw llm-fw setup --proxy-only
sudo systemctl daemon-reload
sudo systemctl enable --now llm-fw
```

Run `setup` as the service user with the same `LLM_FW_DIR`. The CA private key
is written into a directory locked to whoever runs it, and a CA the service
account cannot read is the most common first-boot failure.

`LLM_FW_DIR` is resolved when the certificate module is first imported, so it
has to be present in the process environment. Setting it later, from a config
file, has no effect on where the CA is looked for.

---

## Docker

The image bakes the embedding model in at build time, so the first request after
a rollout is not a 30 MB download and the container works on an air-gapped
network.

Every release from the next one on also publishes the image to
`ghcr.io/pisberg/llm-fw:<version>` (and `:latest`) for `linux/amd64` and
`linux/arm64`, with a provenance attestation and an SBOM in the registry
(`.github/workflows/image.yml`); `docker compose` builds it locally instead.

The image already sets `LLM_FW_GATEWAY_ENABLED=true` and binds all three
listeners to `0.0.0.0`, which means all three demand a token. It exposes `8081`,
`8080` and `7731`, runs as the unprivileged `node` user, and its `CMD` is
`start --gateway`.

```bash
docker compose up -d
```

Put the secrets in a `.env` file next to `docker-compose.yml` first:

```
LLM_FW_GATEWAY_TOKEN=<long random string clients present>
LLM_FW_DASHBOARD_TOKEN=<a different one>
LLM_FW_PROXY_TOKEN=<a third one>
LLM_FW_GATEWAY_KEY_ANTHROPIC=sk-ant-...
LLM_FW_GATEWAY_KEY_OPENAI=sk-...
```

The compose file publishes the gateway and proxy on all interfaces but binds the
dashboard to `127.0.0.1:7731` on the host, so reaching it means an SSH tunnel
rather than an open port. Keep it that way.

**Mount `/data`.** That is `LLM_FW_DIR` in the image, and it holds the CA key,
the suppression list, the licence and the audit log. The compose file uses a
named volume `llm-fw-data` for exactly this. Do **not** mount over `/models`,
which is the baked-in read-only model cache.

The image ships a `HEALTHCHECK` that polls `/readyz` on the gateway port (`docker/healthcheck.mjs`). With `LLM_FW_GATEWAY_TLS_CERT` and `LLM_FW_GATEWAY_TLS_KEY` set it speaks HTTPS and trusts exactly that certificate file; before #870 it spoke plain HTTP whatever the gateway served, so a TLS gateway never reported healthy. The image also sets `LLM_FW_AUDIT_ENABLED=true`.

**lean-ctx, opt-in at build time.** The
[lean-ctx shell output compressor](token-savings.md#lean-ctx-shell-output-compressor)
runs a lean-ctx the operator installed, and the image has none by default:
its release archive is about 28 MB, for a module that removed 0.64% of
tool-result tokens where it was measured. To bake it in, build with the
version and the SHA-256 of its archive, taken from that release's
`SHA256SUMS`:

```bash
docker build \
  --build-arg LEAN_CTX_VERSION=3.11.0 \
  --build-arg LEAN_CTX_SHA256=32004ef3e8bea38e8f9b6effcb34ace3243c35a520d39cfc7ebbfce322790c0d \
  -t llm-fw .
```

The build refuses a download whose hash disagrees, and both arguments are
required together. The binary lands on `PATH` (`/usr/local/bin/lean-ctx`),
where the module looks by default, together with Debian's CA bundle in
`/etc/ssl/certs/`, which lean-ctx needs to start and the slim base image
does not carry; `LLM_FW_LEAN_CTX_ENABLED=true` is then all the container
needs. The archive follows the image's architecture (`TARGETARCH`:
`x86_64-unknown-linux-gnu` on amd64, `aarch64-unknown-linux-gnu` on arm64),
and `LEAN_CTX_SHA256` must be that archive's hash; set `LEAN_CTX_TARGET` to
pick another archive explicitly. The Docker Image workflow builds the
image both ways and checks that the module starts lean-ctx inside the
container and that the default image carries none.

---

## Kubernetes

A chart lives at `deploy/helm/llm-fw`.

```bash
helm install llm-fw deploy/helm/llm-fw --set secrets.gatewayToken=TOKEN --set secrets.dashboardToken=OTHER --set secrets.providerKeys.anthropic=sk-ant-...
```

What the chart does for you: `startupProbe` and `readinessProbe` on `/readyz` so
a pod still loading its model is never sent traffic, `livenessProbe` on
`/healthz`, a PVC mounted at `/data` for the CA key, suppression list and audit
log, `runAsNonRoot` with all capabilities dropped, and a `checksum/secret` pod
annotation so rotating a token rolls the pods.

Four things to set deliberately:

1. **`secrets.gatewayToken`.** Without one, every pod generates its own at
   startup and every rollout invalidates your clients' token.
2. **`image.tag`.** `Chart.yaml`'s `appVersion` tracks the released package, so
   a default install pulls the matching image from `ghcr.io/pisberg/llm-fw`
   (`image.repository`, published since 0.9.4). Pin it anyway if you want a
   rollout to be reproducible rather than following the chart.
3. **Keep `gateway.enabled: true`** unless you are replacing the probes.
   `/healthz`, `/livez` and `/readyz` exist **only** on the gateway listener.
   Turn the gateway off and the kubelet has nothing to probe, and will
   crash-loop the pod.
4. **`replicaCount`.** Quotas, cross-request crescendo memory and per-tenant
   limits are per-process and in-memory. Three replicas with a 60/min tenant
   quota admit up to 180/min. The chart defaults to 1 for this reason, and to
   the `Recreate` strategy when persistence is on, because the claim is RWO.
   More than one replica needs `persistence.enabled: false`: the chart refuses
   to render otherwise (#870), since the pods would share one RWO volume and
   its pid file, audit log and tool usage; ship audit events with
   `audit.webhookUrl` instead.
5. **Gateway TLS.** Set `gateway.tls.secretName` to a `kubernetes.io/tls`
   Secret to serve the gateway over HTTPS; it is mounted at `/tls` and the
   probes switch to HTTPS. `proxy.port` and `dashboard.port` now reach the
   process too (`LLM_FW_PROXY_PORT`, `LLM_FW_DASHBOARD_PORT`), not only the
   Service, and so do `proxy.enabled` and `dashboard.enabled`: a listener
   switched off is not bound at all (`LLM_FW_PROXY_ENABLED`,
   `LLM_FW_DASHBOARD_ENABLED`, config keys `proxy.enabled` and
   `dashboard.enabled`, both on by default outside the chart).

The dashboard is deliberately **not** exposed through the ingress. It renders
captured request payloads. Reach it with `kubectl port-forward`.

---

## Ports and firewall rules

| Port | Listener | Default bind | Config key | Env override |
| --- | --- | --- | --- | --- |
| 8080 | Forward proxy (CONNECT) | `127.0.0.1` | `proxy.port` | `LLM_FW_PROXY_PORT` |
| 8081 | Gateway | `127.0.0.1` | `gateway.port` | `LLM_FW_GATEWAY_PORT` |
| 7731 | Dashboard, HTTP API, `/metrics`, `/ca.crt`, `/crl` | `127.0.0.1` | `dashboard.port` | `LLM_FW_DASHBOARD_PORT` |
| 8443 | Sinkhole TLS (loopback only, never remote) | `127.0.0.1` | `proxy.httpsPort` | `LLM_FW_HTTPS_PORT` |

There is no command-line flag for any port. Ports are config-file or environment
only, and they are **cold** settings: hot reload detects a change and logs
"restart required" without applying it.

A minimal ruleset for a proxy server:

```bash
# proxy, reachable from the client subnet only
sudo ufw allow from 192.168.1.0/24 to any port 8080 proto tcp
# dashboard stays off the network; reach it over SSH
ssh -L 7731:127.0.0.1:7731 user@server
```

> **Changing `LLM_FW_DASHBOARD_PORT` after `setup`?** The CRL distribution point
> embedded in every certificate follows the configured dashboard address, so new
> certificates are correct as soon as you restart. The **CA** carries the URL it
> was generated with, though, so a CA minted under the old port keeps pointing
> there. Set the port before running `setup`, or re-run `setup`, which replaces the
> CA for exactly this reason, and re-trust it on every client. Windows clients in particular depend on that URL resolving.

**Outbound DNS.** The forward proxy looks up an intercepted host on public
resolvers first, `proxy.dnsServers` (1.1.1.1 and 8.8.8.8 by default), because in
sinkhole mode the hosts file points every provider host at 127.0.0.1. Then it
asks for an AAAA record (an IPv6-only host), then the system resolver, for a name
only a private zone knows or a network that blocks outbound UDP 53; a loopback
answer from the system resolver is refused, since it would reach the proxy
itself. An IP literal is used as it is. Every address of a host is kept, and one
that refuses or times out the connection is skipped by the next request (#866).

---

## Authentication reference

| Surface | Env var | Header the client sends | Rejection |
| --- | --- | --- | --- |
| Forward proxy | `LLM_FW_PROXY_TOKEN` | `Proxy-Authorization: Basic` or `Bearer`, usually via `http://llm-fw:TOKEN@host:8080` | `407` |
| Gateway | `LLM_FW_GATEWAY_TOKEN` | `X-Llm-Fw-Key`, or `Authorization: Bearer` | `401` |
| Dashboard and HTTP API | `LLM_FW_DASHBOARD_TOKEN` | `Authorization: Bearer` or Basic (token as password), or `?token=` | `401` |

Shared behaviour worth knowing:

- Tokens are compared by hashing both sides and using a constant-time compare,
  so a wrong length does not leak through timing.
- **Loopback callers present the local token instead of the dashboard token**
  when their `Host` header names loopback (`localhost`, `*.localhost`,
  `127.0.0.0/8`, `[::1]`). `llm-fw start` writes it to
  `<LLM_FW_DIR>/local-token`, readable by the account llm-fw runs as only (#976).
  Before, any process on the server, under any account, read every captured
  payload and could toggle defenses. Under key custody the gateway asks a
  loopback caller for the same token. A process running as the llm-fw account
  itself reads the file and is still trusted, unless `dashboard.requireAuth: true` (`LLM_FW_DASHBOARD_REQUIRE_AUTH=true`, #870) asks every caller, one on this machine too, for the token: set it when a sidecar or a local reverse proxy forwards with `Host: localhost`. `false` admits every caller and is logged as a warning. A loopback
  request with any other `Host` must present the token, which shuts out web pages
  that rebind their domain to `127.0.0.1` and means a reverse proxy on the same
  host must forward the token (set `LLM_FW_DASHBOARD_TOKEN`). The gateway applies
  the same rule to its own loopback trust.
- `/ca.crt`, `/ca.pem` and `/crl` are always unauthenticated. A client cannot
  present a token before it trusts the CA.
- `/healthz`, `/livez` and `/readyz` answer before authentication, because a
  kubelet cannot present a token.
- Every dashboard `POST` and `DELETE` additionally requires
  `Content-Type: application/json` and a same-origin `Origin` or `Referer`,
  the playground's `/api/test` and `/api/translate` included (#862: they
  ran scans and reached Google Translate for any page the operator visited).
  A body is read up to 1 MiB (16 MiB for `/api/test`, which carries image
  uploads) and answered 413 past it. Each event stream takes 64 subscribers,
  answering 503 past that, and lets go of one more than 1 MiB behind.

---

## Persistence and backup

Everything lives under `LLM_FW_DIR` (`~/.llm-fw` by default, `/data` in the
image).

| File | Back it up? | Why |
| --- | --- | --- |
| `ca.key`, `ca.crt`, `ca.crl` | **Yes** | Losing the key means a new CA and re-trusting every client |
| `suppressions.json` | **Yes** | The list that downgrades known false positives; rebuilt only by hand |
| `whitelist.json` | Yes | Operator audit trail of marked false positives |
| `config.json` | Yes | Written by `setup`, `setup-judge`, and dashboard settings changes |
| `license.key`, `license-offline.lfw` | Yes | Your licence |
| `audit.jsonl`, `audit.jsonl.1` | Ship it, do not back it up | Rotating log; send it to a SIEM |
| `tool-usage.json` | Optional | Which offered tools clients called (Tool Usage module); rebuilds itself from traffic |
| `usage-clients.json` | Optional | How each client's conversations used the prompt cache (Usage Meter module); rebuilds itself from traffic |
| `provider-costs.json` | Optional | Tokens and cost per day, provider and model for 90 days (Provider Costs module); nothing brings lost figures back |
| `llm-fw.pid` | No | Recreated at start |
| `llm-fw.state.json` | No | Recreated at start |
| `models/` | No | Re-downloadable cache |

`ca.key` is the sensitive one. Anyone holding it can mint a certificate that
every client in your fleet trusts. Treat it exactly as you would any private CA
key, because that is what it is.

The CA is valid for two years, and has no name constraints, so a leaked key signs
for any hostname until then (#980). `llm-fw doctor` warns 30 days before it
expires, and `llm-fw start` prints the same warning. Re-running `llm-fw setup`
in that window replaces it and trusts the new one on this machine; copy the new
`ca.crt` to every client that trusts it another way. A CA made before #980 is
valid for ten years: `doctor` names it, and `llm-fw setup --renew-ca` replaces
it, deletes the old key and removes the old CA from this machine's trust store
(remove it from every other client by hand).

---

## Audit log and SIEM export

Off by default. Without it, events live only in an in-memory ring of 100 and are
lost on restart, which answers no retention question.

```bash
LLM_FW_AUDIT_ENABLED=true llm-fw start --standalone
```

Writes newline-delimited JSON to `<LLM_FW_DIR>/audit.jsonl`. Point Vector, Fluent
Bit or any log shipper at it. It rotates at 64 MiB and keeps one previous
generation, so plan for roughly 128 MiB.

Every record carries the **ruleset version** that produced the verdict, so an
audit read months later does not depend on knowing which build was deployed.
Detection carries an identifier separate from the npm version, because a patch
release can move a threshold and a feature release can leave detection untouched.
A CI gate hashes every file that can change a verdict and fails until the version
is cut, so the identifier cannot drift from the rules it names.

Every record also carries `"schema": 1`, the version of the record shape. A new
field leaves it at 1; renaming or removing a field raises it, so a parser can
branch on it. The shape is covered by semver from 1.0 (see
[Stability](../STABILITY.md)).

Prompt text is **not** written unless you ask for it. Payloads carry customer
data and secrets, so `LLM_FW_AUDIT_PAYLOADS=true` is a deliberate opt-in, and
turning it on changes what your retention policy has to cover.

`LLM_FW_AUDIT_WEBHOOK=<url>` additionally POSTs batches to a collector, each a
JSON object `{ "schema": 1, "ruleset": "...", "events": [...] }`. The file
stays the durable record, and the shipper drops rather than backlogs when the
collector is down. One batch is in flight at a time, so batches arrive in order.
A collector that needs a token (Splunk HEC, Datadog, Elastic) gets it from
`audit.webhookHeaders` (`{"Authorization": "Splunk <token>"}`) or
`LLM_FW_AUDIT_WEBHOOK_HEADER="Authorization: Splunk <token>"`, one header (#865).
`LLM_FW_AUDIT_FILE` relocates the file. The audit file and `whitelist.json` are
created readable by their owner only (0600 on POSIX): both can hold prompt text.

**Exporting a time range.** The dashboard's Events tab has an Export control,
and the same download is an API call behind the dashboard's auth:

```bash
curl -o events.csv -H "Authorization: Bearer $(cat ~/.llm-fw/local-token)" \
  'http://127.0.0.1:7731/api/events/export?since=2026-10-31&until=2026-11-01T12:00:00Z&kind=mcp,classifier&format=csv'
```

`since` and `until` are ISO 8601 dates or times, inclusive; `kind` is a comma
separated list of event kinds (`prompt`, `mcp`, `classifier`, `dlp`, `taint`
and the rest of the Events tab's kinds); `format` is `jsonl` (the default) or
`csv`. The events come from the audit log when it is on, its rotated
generation included, and otherwise from the in-memory ring of the last 100;
the `X-Llm-Fw-Export-Source` header says which, `X-Llm-Fw-Export-Count` how
many. From the audit log the file is read a line at a time and each row
written as it is read (#862), so the count arrives as an HTTP trailer after
the rows instead of a header; from memory it stays a header. Payloads follow the source: the audit log has them only with
`LLM_FW_AUDIT_PAYLOADS=true`. A CSV cell that a spreadsheet would run as a
formula (a leading `=`, `+`, `-` or `@`) is prefixed with a quote, since event
text can come from an attacker.

---

## Health checks and monitoring

**Health endpoints exist only on the gateway listener.**

| Route | Port | Meaning |
| --- | --- | --- |
| `GET /healthz` | 8081 | Process is up |
| `GET /livez` | 8081 | Process is up |
| `GET /readyz` | 8081 | `200` once the embedding model has loaded, `503` if it has not |

There is no health endpoint on the dashboard and none on the forward proxy. If
you run `--standalone` without `--gateway`, your options are a TCP connect to
8080 or `GET /metrics` on 7731.

`/metrics` on the dashboard port serves Prometheus text exposition behind the
same auth gate as every other dashboard route. Counters:
`llmfw_requests_total{surface}`, `llmfw_blocks_total{stage}`,
`llmfw_would_block_total{stage}`, `llmfw_warns_total{stage}`,
`llmfw_events_total{kind}`. `llmfw_blocks_total` counts requests that were
refused. Block verdicts recorded under observe mode, globally or for one
tenant, go to `llmfw_would_block_total` instead, because those requests were
forwarded; it counts distinct would-be blocks, not the requests that carried
them. `llmfw_warns_total` counts warn events, and a warning history item that
an agent resends on every request raises one, not one per request. A histogram
`llmfw_scan_duration_seconds` (buckets 0.005 to 2.5 s) tracks pipeline scan latency.
Gauges `llmfw_model_loaded{model="embedding"|"classifier"}` report whether each
model has finished initialising. The audit sinks report `llmfw_audit_write_failures_total`
(writes that failed, and events dropped during a rotation), `llmfw_audit_webhook_dropped_total`
(records dropped from a full webhook queue) and `llmfw_audit_webhook_failures_total`
(batches that did not deliver); all three are 0 without an audit sink (#865). On by default; disable with
`dashboard.metrics: false` or `LLM_FW_METRICS_ENABLED=false`.

Five alerts worth having: `llmfw_model_loaded` stuck at 0, a `llmfw_blocks_total`
rate that jumps after a deploy (usually a new false positive, not an attack),
`llmfw_scan_duration_seconds` p99 climbing, `llmfw_audit_write_failures_total`
rising (the audit trail has gaps), and the process restarting, which
regenerates any unpinned token.

---

## The judge (Ollama), optional

Stage 3 is off by default and never fatal: a failed call returns an `ERROR`
verdict and the pipeline continues on stages 1 and 2.

```bash
LLM_FW_JUDGE_ENABLED=true LLM_FW_OLLAMA_URL=http://ollama:11434 llm-fw start --standalone
```

Default model is `qwen2.5:3b`, overridable with `LLM_FW_JUDGE_MODEL`. Default
Ollama URL is `http://localhost:11434`.

`llm-fw setup-judge` is **interactive** and unusable in a container or a unit
file: it prompts for a model choice and shells out to `ollama pull`. On a server,
pull the model yourself and set the environment variables.

`LLM_FW_JUDGE_BLOCK=true` makes the judge synchronous and blocking. It is
asynchronous by default, which means it observes and records rather than
refusing. Turning it on adds the judge's latency to every request that reaches
stage 3.

---

## Upgrades

1. Read the [CHANGELOG](../../CHANGELOG.md) for the versions you are crossing.
2. Snapshot `LLM_FW_DIR`, or at minimum `ca.key` and `suppressions.json`.
3. Upgrade: `npm install -g llm-fw@<version>`, or pull the new image tag.
4. Restart. Ports, bind hosts, `proxy.mode`, `bypass` and `targets` are cold
   settings; a running process will not pick them up.
5. Check `/readyz` (gateway) or `/metrics` (dashboard) before returning traffic.
6. Confirm `llmfw_model_loaded{model="embedding"}` is 1. A firewall that cannot
   load its embedding model is running on stage 1 alone.

Do not delete `LLM_FW_DIR` as part of an upgrade. A new CA invalidates every
client's trust store in one step.

---

## Hardening checklist

- [ ] All three tokens pinned in the environment, not generated per process.
- [ ] Three different token values.
- [ ] Dashboard bound to `127.0.0.1`, reached over SSH or `port-forward`.
- [ ] `proxy.requireAuth` left alone (never `false` on a non-loopback bind).
- [ ] Proxy port reachable only from the client subnet.
- [ ] `LLM_FW_DIR` mode `0700`, owned by the service user.
- [ ] `ca.key` in your backup set and in your key-rotation plan.
- [ ] Service runs as a dedicated non-root user.
- [ ] `LLM_FW_AUDIT_PAYLOADS` left off unless retention policy covers prompts.
- [ ] `LLM_FW_BYPASS` not set.
- [ ] Provider keys supplied as `LLM_FW_GATEWAY_KEY_*`, so clients never hold them.
- [ ] Clients told which hosts to exclude (see the `NO_PROXY` note below).

---

## Limitations to know before you commit

These are properties of the current implementation, verified in the source. They
are the things that surprise operators after the fact.

**Plain HTTP through the proxy is not supported.** The proxy answers `CONNECT`
only, which is all an LLM provider needs. A client that sets `HTTP_PROXY` and
fetches an `http://` URL gets an immediate `501` naming `HTTPS_PROXY` as the fix.
Set `HTTPS_PROXY` only. Earlier versions accepted such a request and never
answered it, which looked like a network fault rather than a misconfiguration.

**`NO_PROXY` is enforced by the client, never by the firewall.** Nothing in
llm-fw reads it, and nothing can: the variable tells the client's own HTTP stack
which hosts to skip. `llm-fw setup` now writes a default
(`localhost,127.0.0.1,::1`) alongside `HTTPS_PROXY` so loopback is excluded from
the start, but **your internal hosts are not in that list**. Without them, a
client sends all of its HTTPS traffic across the network to your server.
Non-provider hosts are tunneled without decryption, but they still transit the
box and still pass the URL filter, which blocks on high-entropy hostname labels
and on generated-looking (DGA) registrable domains, and can therefore refuse some
legitimate hashed CDN hosts; `proxy.urlFilter.allowlistDomains` exempts them. Give clients an
exclusion list, and prefer scoping the proxy variable to the shells that need it
over exporting it globally.

**Sinkhole mode is loopback-only by construction** and is disabled under
`--standalone`. It cannot serve remote clients. That matters because the sinkhole
is the documented answer for Node.js tools using `fetch`/`undici`, which ignore
proxy variables. Those tools have no remote answer in proxy mode; route them
through the gateway instead.

**The CRL distribution point follows the dashboard's configured address**, and a
wildcard bind resolves to this host's LAN address rather than `0.0.0.0`. A CA
generated before you moved the dashboard still carries the old URL; see the note
under [Ports and firewall rules](#ports-and-firewall-rules).

**A remote client cannot tunnel back into this host.** A `CONNECT` from a client
that is not on loopback to a loopback, unspecified or link-local address
(`127.0.0.0/8`, `::1`, `0.0.0.0/8`, `::`, `169.254.0.0/16`, which holds the AWS,
GCP and Azure metadata endpoint, `fe80::/10`, and AWS's `fd00:ec2::254`) is
refused with `403`, checked on the address the name resolves to. An IPv6
address is compared as a number, so every spelling of one counts
(`0:0:0:0:0:0:0:1`, `::ffff:7f00:1`), and so does an IPv4 address carried in
an IPv4-mapped, IPv4-compatible or NAT64 (`64:ff9b::/96`) IPv6 address. Metadata
services elsewhere, such as Alibaba Cloud's `100.100.100.200`, are not covered;
firewall them at the host if the proxy runs there. Private ranges stay reachable, because clients send all their HTTPS
traffic through the proxy. A remote client that reaches the proxy through a TLS
terminator on the same host arrives from loopback and is not restricted, so
terminate on a different host or not at all.

**Quotas and stateful detection are per-process.** DoS quotas, per-tenant quotas
and cross-request crescendo tracking are in-memory. They do not aggregate across
replicas.

**Nothing gates the firewall on a licence.** No mode, including a shared
commercial server, is stopped or degraded by licence state. The obligation is
contractual, not technical: running llm-fw inside a for-profit organisation,
including as a shared standalone server, needs a commercial licence. See
[LICENSING](../LICENSING.md) and the [licence terms](../../README.md#license).

---

## Troubleshooting

**Clients get `407 Proxy Authentication Required`.** The proxy is bound off-host
and wants a token. Either the client is not sending one, or the server generated
a fresh one at its last restart. Pin `LLM_FW_PROXY_TOKEN` and put the credential
in the client's proxy URL: `http://llm-fw:TOKEN@host:8080`.

**Clients get TLS errors against provider hosts.** The CA is not trusted by that
client's runtime. Node needs `NODE_EXTRA_CA_CERTS`, Python httpx needs
`SSL_CERT_FILE`, Python requests needs `REQUESTS_CA_BUNDLE`, and the OS store is
separate from all of them. See [Client setup](client-setup.md#install-the-ca).

**A remote client cannot reach the gateway at all.** `--gateway` alone binds
loopback. Add `--standalone` or set `LLM_FW_GATEWAY_BIND=0.0.0.0`.

**Clients get a TLS error against the gateway itself.** The gateway serves plain
HTTP unless `LLM_FW_GATEWAY_TLS_CERT` and `LLM_FW_GATEWAY_TLS_KEY` are set.
Either terminate TLS in front of it or point the client at `http://`.

**The gateway returns 404.** It never guesses an upstream. The path did not match
a provider slug, a provider-specific shape, or a bare `/v1/...` route to the
default provider. See [Gateway mode](gateway-mode.md).

**Requests are not being scanned, and nothing is blocked.** Check that the host
is in `targets` or `interceptDomains`; anything else is tunneled uninspected.
Check that `LLM_FW_BYPASS` is not set. Check that enforcement is not `observe`.

**A config change did nothing.** Ports, bind hosts, `proxy.mode`, `bypass`,
`targets` and `interceptDomains` are cold. Restart. Detection toggles and
thresholds hot-reload from `<LLM_FW_DIR>/config.json`, and from the file
`LLM_FW_CONFIG` names, so a mounted ConfigMap reloads too (#864). Every changed
key that does not apply live (`enforcement`, `audit.*`, `gateway.*`, tokens,
`detection.workerInference` and the rest) is logged as "restart required", where
a key in neither list used to be dropped without a word. A reload applies only
the keys whose loaded value changed since the previous load, so editing a key
that an `LLM_FW_*` variable also sets does nothing until the variable is
unset: the variable wins on every load. While observing, a mode edited on
disk is relaxed to audit again; `--observe` never enforces.

**A boolean environment variable did not take effect.** It must be exactly
`true`. `1` and `yes` both mean false.

**A probe against `/readyz` fails during startup.** The gateway binds only
after the embedding model has loaded, so a probe fired during that window
usually sees a refused connection rather than a 503. Either way the instance is
not ready. On first run outside the Docker image the model is still
downloading; check that `LLM_FW_MODEL_DIR` is writable by the service user.
This is what the chart's `startupProbe` window exists to cover.

**The service starts but cannot read its CA.** `setup` was run as a different
user, or with a different `LLM_FW_DIR`. The directory is mode `0700`. Re-run
`setup --proxy-only` as the service user with the same `LLM_FW_DIR`.

---

Next: [Client setup](client-setup.md) ·
[Gateway mode](gateway-mode.md) ·
[Configuration reference](configuration.md)

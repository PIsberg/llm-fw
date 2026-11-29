[llm-fw](../../README.md) > [Documentation](../README.md) > Gateway mode — point base_url at the firewall (no CA install)

# Gateway mode — point base_url at the firewall (no CA install)

The [standalone server](deployment-server.md#standalone-forward-proxy-server) is a **forward proxy**: it inspects traffic by intercepting TLS to the provider, so every client machine has to trust the llm-fw CA and set `HTTPS_PROXY`. That is fine on a dev box you control and a hard sell everywhere else — managed laptops, CI containers, serverless runtimes.

Gateway mode inverts it. The firewall **is** the endpoint: clients set their SDK's `base_url` and speak ordinary HTTPS to a certificate you already own. No CA to distribute, nothing to configure per machine.

```bash
llm-fw start --gateway
```

Clients then point at it:

```bash
export ANTHROPIC_BASE_URL=https://fw.example.com/anthropic
export OPENAI_BASE_URL=https://fw.example.com/openai/v1
```

Two path shapes are accepted:

| Request path | Routed to |
|---|---|
| `/anthropic/v1/messages`, `/groq/v1/chat/completions`, … | that provider, prefix stripped |
| `/v1/messages`, `/v1/complete`, `/api/oauth/…`, `/api/claude_cli…` | Anthropic (its own API shape & CLI endpoints) |
| `/v1beta/models/...:generateContent` | Gemini |
| `/ws/google.ai.generativelanguage.…BidiGenerateContent` (WebSocket) | Gemini Live |
| `/v1/chat/completions` and other bare `/v1/…` | `gateway.defaultProvider` (default `openai`) |

Anything else is a 404 — the gateway never guesses an upstream.

**Client authentication.** Clients present a token as `X-Llm-Fw-Key` (or `Authorization: Bearer`). It is required automatically as soon as the listener is bound off-host; set `LLM_FW_GATEWAY_TOKEN` to pin it, or read the generated one from the startup log. A bearer that matches the gateway token (or a tenant token) is the gateway's own credential and is never forwarded upstream. Any other bearer is the caller's own provider key, as OpenAI-style APIs and Claude Code's OAuth login send it, and on a route without key custody it reaches the provider unchanged.

**Key custody.** Set `LLM_FW_GATEWAY_KEY_<SLUG>` and the gateway holds the provider credential: it replaces whatever the client sent, strips every other credential header, and strips credential *query parameters* (`key`, `api-key`, `api_key`, `access_token`) as well, so callers never hold the provider key and cannot route around your attribution. The query parameters matter because Google documents its credential as `?key=` and Azure OpenAI accepts `?api-key=`; on a route where you hold no key they are forwarded untouched, because there the client's own credential is what should reach the provider.

```bash
export LLM_FW_GATEWAY_KEY_ANTHROPIC=sk-ant-...
export LLM_FW_GATEWAY_KEY_OPENAI=sk-...
```

**TLS.** Run behind a load balancer or ingress that terminates TLS (the common case), or serve it directly with `LLM_FW_GATEWAY_TLS_CERT` / `LLM_FW_GATEWAY_TLS_KEY`.

**Tenants.** One shared token says a caller is authorised and nothing else. Give each team its own:

```json
{
  "gateway": {
    "tenants": {
      "platform":  { "token": "...", "quotaPerMinute": 600 },
      "research":  { "token": "...", "providers": ["anthropic"] },
      "new-team":  { "token": "...", "enforcement": "observe" }
    }
  }
}
```

That buys three things a single token cannot. Every event carries the tenant, so "why did our agent break?" has an answer. Each team gets a per-minute quota, so one runaway loop cannot spend everyone's budget — the refusal is a 429 with `Retry-After`, and it never reaches the provider. And `enforcement: "observe"` puts one team in observation while the rest stay enforced, which is how you onboard a team without either exposing them to day-one false positives or turning the firewall down for everybody.

A tenant's requests share one session, keyed on the tenant rather than the client address (#860): behind an ingress every tenant arrives from the same address, and crescendo tracking, probe escalation and module session state used to run together across tenants. A request without a tenant token is still keyed on its address. A tenant token authenticates on its own; the deployment-wide token keeps working alongside them, so adding tenants never locks out the credential already in use. Quotas are per gateway process: with several replicas each enforces its own share, which the Helm chart's `replicaCount` comment spells out.

**Private endpoints.** A self-hosted vLLM or Ollama is a config entry, including a non-standard port and plain HTTP for in-cluster traffic:

```json
{
  "gateway": {
    "providers": {
      "internal": { "host": "vllm.svc.cluster.local", "port": 8000, "protocol": "http", "auth": "bearer" }
    }
  }
}
```

The `Host` header sent upstream carries the port whenever it is not the scheme default (`vllm.svc.cluster.local:8000` above), so an ingress or vhost in front of the endpoint routes on the value it expects.

**WebSockets.** The OpenAI Realtime API (`/v1/realtime`, or `/openai/v1/realtime`) and Gemini Live (`BidiGenerateContent`) are relayed with every client message inspected, by the same relay the forward proxy uses (see "Realtime API and Gemini Live" in the [configuration guide](configuration.md)). The handshake goes through the same gates as a request: the gateway token, routing, the tenant's provider allowlist, and the tenant quota, charged once per session. Key custody covers it too: the operator key replaces the caller's in the headers and the query, and a browser client's `openai-insecure-api-key.<key>` subprotocol entry is dropped. Under a tenant's `enforcement: "observe"` a session is never refused. Any other WebSocket path answers 501, except the Responses API (`/v1/responses`), which answers 426 so Codex CLI falls back to HTTP at once. Browser WebSocket APIs cannot set headers, so a browser cannot present `X-Llm-Fw-Key`; run browser clients against a loopback gateway that holds no provider key, which needs no token, or through a backend. A gateway that holds one asks a caller on this machine for the local token too (#976, see [Authentication](client-setup.md#authentication)).

**Health endpoints.** `/healthz` and `/livez` answer immediately; `/readyz` returns 503 until the embedding model is loaded, so a rollout never routes traffic to an instance that cannot scan yet. All three answer before authentication, because a kubelet cannot present a token.

**What differs from the proxy.** The gateway runs the full **request-side** pipeline (DLP + every injection stage), the MCP request checks (a blocked tool definition is refused with the block status before the provider sees it, and returned tool results are recorded) and the URL-path exfil check, both since #866; an observing tenant has them recorded, not refused. It runs the proxy's request-rate limit, token budget and loop detector too, one set per tenant when a tenant authenticated and per client address otherwise (#912), so one tenant's traffic never spends another's budget and two clients sending the same prompt are not one looping agent; see [Cost Control](cost-control.md#on-the-gateway). A tenant's own `quotaPerMinute` is checked first. Taint tracking stays proxy-only: the gateway only sends to the providers it is configured with. The response-side gates run here too (#875), the proxy's own code: on a JSON answer (buffered, so `responseScan.mode: block` strips an exfil link or withholds an answer whose tool call carries a secret) and on an uncompressed SSE stream (the MCP gate drops a blocklisted tool call as it arrives; block mode cuts the stream before the event that completes an exfil URL; the other scans report when it ends). With any of them on, the gateway asks the provider for an uncompressed answer and decodes one that is compressed anyway. A response cache hit goes through the same gates. Since #973 Bedrock event streams (whole frames, ended with an exception frame when cut; the system-prompt canary is watched there too), Cohere v1 line streams (MCP gate) and answers with no content type (read as SSE or JSON by their first bytes, as the proxy does) go through the same gates; only a compressed stream passes unread, as on the proxy. An observing tenant's answers are reported, never changed. With `responseScan.classifier` on and both listeners in one process, the gateway uses the proxy's classifier, so the model is loaded once.

| | Forward proxy | Gateway |
|---|---|---|
| Client setup | CA install + `HTTPS_PROXY` | `base_url` only |
| Works in CI / serverless | No | Yes |
| Provider key custody | No | Yes |
| Request-side detection | Yes | Yes |
| Realtime and Gemini Live WebSockets | Yes | Yes |
| Response-side detection | Yes | Not yet |
| Covers non-LLM traffic (URL filter, taint) | Yes | No |

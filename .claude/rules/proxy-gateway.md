# Rule: proxy, gateway and auth

Read when touching `src/proxy/`, `src/gateway/`, `src/auth.ts`, or anything
that binds a port.

## The surfaces

| Surface | Default port | Default bind | Started by |
| --- | --- | --- | --- |
| Forward proxy (CONNECT only) | 8080 | `127.0.0.1` | always, on `llm-fw start` |
| Dashboard, HTTP API, `/metrics`, `/ca.crt`, `/crl` | 7731 | `127.0.0.1` | always |
| Gateway | 8081 | `127.0.0.1` | `--gateway` or `LLM_FW_GATEWAY_ENABLED` |
| Sinkhole TLS | 8443 | `127.0.0.1`, hardwired | `proxy.mode === 'sinkhole'`, or a hosts-file marker on the default `LLM_FW_DIR` only (`src/cli/sinkholeOwner.ts`, #617) |

`src/cli/start.ts` wires all of them. Flags are applied gateway, then observe,
then standalone.

## Auth is inferred from the bind address

`resolveAuthPolicy` in `src/auth.ts`: bound to loopback, no shared token required;
bound anywhere else, a token is required and generated if not configured. An
explicit `requireAuth: false` disables it even on a wildcard bind, which is the
one way to produce an open relay.

Loopback trust is not anonymous on the dashboard, nor on a gateway that holds
a provider key (#976): the caller presents the per-user local token
(`src/localToken.ts`, `<LLM_FW_DIR>/local-token`, `AuthPolicy.localToken`; a new one on
every start, #984, so a token collected while llm-fw was down is worthless),
since loopback carries no user identity and every account on the machine was
the operator. `start` passes it to both. A caller that passes none gets a
random one, so forgetting it locks loopback out rather than opening it; never
make the absent token mean "trust loopback". The forward proxy keeps
token-free loopback. The page trades the token for a session (`POST /api/session`,
never minted from another session) and keeps only that in `sessionStorage`,
sent as a header (`?token=` on the event streams). Never put either in a
cookie: cookies ignore ports, so it would reach every listener on the host,
another account's included (the first cut of #976 did). Never keep the token
itself in page script: it also opens a custody gateway. Pinned by `test/dashboard/local-token.test.ts` and
`test/gateway/gateway-local-token.e2e.test.ts`; a dashboard test that is
about something else sends `LOCAL_AUTH` from `test/dashboard/localAuth.ts`.

Rules that must not regress:

- The proxy's auth check runs **first** in `handleConnect`, before the bypass
  tunnel and regardless of `LLM_FW_BYPASS`. Pinned by
  `test/proxy/proxy-auth.e2e.test.ts`.
- A client that is not on loopback cannot tunnel to this host's loopback,
  unspecified or link-local addresses (`src/proxy/tunnelGuard.ts`), checked on
  the resolved address. The tunnel arrives from 127.0.0.1, so without it a
  proxy token was a dashboard token, a loopback gateway's provider keys and the
  cloud metadata endpoint. Pinned by `test/proxy/proxy-tunnel-guard.e2e.test.ts`.
- Token comparison hashes both sides and uses a constant-time compare. Do not
  replace it with `===`.
- `/ca.crt`, `/ca.pem` and `/crl` stay unauthenticated. A client cannot present
  a token before it trusts the CA.
- `/healthz`, `/livez` and `/readyz` answer before auth. A kubelet cannot
  present a token.
- The dashboard page (`GET /`) carries `Content-Security-Policy: default-src
  'none'` with scripts allowed by a per-response nonce only (#978: no
  `'unsafe-inline'` in `script-src`, no inline `on*=` handler; a control names
  an allowlisted action in `data-act`) and inline styles, `connect-src 'self'` and
  `frame-ancestors 'none'`. A new asset or fetch target on the page has to fit
  that policy, not loosen it: pinned by
  `test/dashboard/dashboard.integration.test.ts` and `test/dashboard/csp.spec.ts`.
- Every dashboard request whose method is not `GET`, `HEAD` or `OPTIONS`
  passes the JSON content-type plus same-origin check (`checkSameOrigin` in
  `src/dashboard/http.ts`) once, before any route runs (#876), so a new
  route cannot ship without it (`/api/test` and `/api/translate` once did),
  and reads its body through `readBody` with a limit. Pinned for every route
  and an unclaimed path by `test/dashboard/dashboard.integration.test.ts`. `EventBus` fan-out never throws into `emit`: the metric and the
  audit sinks are written whatever a subscriber does (#862).
- A refusal written before the request body has finished uploading (413, the
  early 429s, the URL-path refusal) drains the
  rest with `drainRefusedUpload` in `src/proxy/proxy.ts`. Never
  `innerReq.destroy()` there: it resets a client that is still writing, so it
  never reads the refusal, and Claude Code retried a blocked request 11 times
  over 200 seconds as a network error. Pinned by
  `test/proxy/proxy-early-block.e2e.test.ts` and
  `test/proxy/proxy-body-limit.e2e.test.ts`.
- A compressed LLM request body (`Content-Encoding` gzip, br, deflate, zstd)
  is decoded before DLP, modules and detection, and forwarded decoded without
  the header (`src/proxy/contentEncoding.ts`, proxy and gateway). An encoding
  that cannot be decoded, or a chain of more than `MAX_ENCODINGS` (3), answers
  415, a corrupt one 400, one that expands past `maxBodyBytes` 413, and past
  `MAX_DECODED_BYTES` (128 MiB) when `maxBodyBytes` is 0 (`decodeCap`, #861:
  decoding is synchronous, and bodyCap's ~4 GiB let one small bomb take the
  process down). Responses go through the same decoder. Never forward a body
  nothing could read. Pinned by
  `test/proxy/proxy-request-encoding.e2e.test.ts` and
  `test/gateway/gateway-request-encoding.e2e.test.ts`.
- A request that fails after its response started closes the client's connection
  (`endFailedResponse` in `src/proxy/proxy.ts`; the gateway does the same). An upstream
  connection that ends before its framing does is a failure, never an ordinary end:
  passing it on makes a truncated reply look complete. A client that goes away closes
  the upstream, because the provider bills for what it goes on generating. Pinned by
  `test/proxy/proxy-upstream-stall.e2e.test.ts` and
  `test/gateway/gateway-upstream-timeout.e2e.test.ts`.
- With `proxy.upstreamKeepAlive` on (#670, off by default), an upstream
  connection goes back to the pool only when its response was read to the end
  of its framing with not one byte after it (the Content-Length, or
  `ChunkedDecoder.complete` with `excess` 0), over HTTP/1.1, without
  `Connection: close`. Never pool on a guess: a stray byte would open the next
  request's response. A kept connection that fails before any byte of its
  answer is sent once more on a new one and never shown to the client. Pinned
  by `test/proxy/proxy-upstream-keepalive.e2e.test.ts` and
  `test/proxy/upstreamPool.test.ts`. With the switch off a response still
  ends at the end of its framing, and the connection is closed (#920): a
  provider that kept it open held the client to the timeout. Pinned by
  `test/proxy/proxy-framing-920.e2e.test.ts`.
- The gateway does not read that switch. Its `http`/`https.request` goes
  through Node's global agent, which keeps connections alive by default
  (Node 19+, 5 s idle), so it reuses them already. A request on a kept
  connection that fails before any byte of the answer is sent once more with
  `agent: false`; never resend after the answer started, after a
  timeout or the client's close (the `socket hang up` that `destroy()`
  raises), or on a new connection. Pinned by `test/gateway/gateway-upstream-keepalive.e2e.test.ts` (#842).
- A client that goes silent before its request is in is closed after
  `proxy.upstreamTimeoutMs` (`closeSilentClients`): the inner server only receives
  handed-over connections, so its own header and request timeouts never start. A
  client waiting for its answer stays open. Same test file.
- A client that stops reading its answer is not a silent provider (#1087,
  `src/proxy/clientStall.ts`, both surfaces): the provider's idle timer stops
  while its connection is paused for the client (`idleOnlyWhileRead`; the
  proxy's `feedLines`), and a client that takes nothing for
  `CLIENT_STALL_FACTOR` (5) times `proxy.upstreamTimeoutMs`, up to twice that, while
  bytes wait for it is closed (`limitClientStall`). Pinned by
  `test/gateway/gateway-client-stall-1087.e2e.test.ts` and
  `test/proxy/proxy-upstream-stall.e2e.test.ts`.
- Detection runs once, on the complete buffered body. Do not bring back a
  per-chunk "partial" scan: it cannot tell a user prompt from the system
  prompt or a tool result, so it refused requests the full scan passes
  (suppressed prompts, attacks quoted in the trusted system prompt), logged one
  observe-mode event per chunk, and rescanning the growing body cost ~2.5 s of
  CPU on a 107 KB request. Pinned by `test/proxy/proxy-early-block.e2e.test.ts`.

- A blocked tool result is withheld, not refused, under
  `detection.surfaces.tool_result.onBlock: 'withhold'` (the default):
  `Pipeline.inspect` replaces its text with a notice and both the proxy and
  the gateway forward the rewritten body. The notice must stay byte-identical
  across requests (no event id, no timestamp): the agent resends the original
  every turn, and a changing notice breaks the provider's prompt cache from
  that point on. When the text cannot be found in the body, refuse; never
  forward a body that still holds it. Pinned by
  `test/detection/pipeline-withhold.test.ts`, Case 4a2 in
  `test/proxy/proxy.e2e.test.ts`, `test/proxy/proxy-realtime.e2e.test.ts` and
  `test/gateway/gateway-realtime.e2e.test.ts` (Realtime `function_call_output`
  and Gemini Live `toolResponse` withhold the same way, #475).
- So is a blocked user message that is not the newest, under
  `detection.surfaces.prompt.olderTurns: 'withhold'` (the default, #476); the
  newest message still refuses. Withholding must never change the newest
  message: if it would, refuse. Pinned by the same unit file and Case 4a3.
- Modules run before detection, so a module's reference to a tool result
  (the deduplicator's pointer) can name one detection then withholds. After a
  withhold, both surfaces call `ModuleManager.restoreWithheld` and scan the
  body again when it returns one (#708). Pinned by Case 12c in
  `test/proxy/proxy.e2e.test.ts` and `test/gateway/gateway-modules.e2e.test.ts`.

- The hosts-file sinkhole marker is machine-wide. An instance with its own
  `LLM_FW_DIR` (a dev run, a test server, a scratch Playwright run) owns the
  sinkhole only when its own config says `proxy.mode: 'sinkhole'`; the marker
  alone counts only on the default data dir. Without that, a second
  instance bound for 8443 and, on a graceful exit, restored the hosts file and
  deleted the 443 portproxy rule the installed instance depends on (#617).
  Pinned by `test/cli/sinkholeOwner.test.ts`.

## Asymmetries to preserve, or fix deliberately

These are real and load-bearing. If you change one, it is a behaviour change
that needs a changelog entry, not a cleanup.

- **The MCP request checks are shared.** `checkMcpRequest`
  (`src/detection/mcp/requestCheck.ts`) decides tool definitions and tool
  results for both the proxy and the gateway (#866); change it there, not in
  either surface. The gateway also runs the URL-path exfil check, and the
  request-rate quota, token budget and loop detector keyed per tenant, else
  per client address (`SessionCostGates`, #912), never process-wide: one
  tenant's traffic must not spend another's budget. Taint stays proxy-only,
  since the gateway only sends to configured providers. Pinned by
  `test/gateway/gateway-dos-912.e2e.test.ts`.

- **The response-side gates are shared** (`ResponseGuard`,
  `src/proxy/responseGuard.ts`, #875): the MCP gate on a response, the exfil
  scan, the tool-call argument scan and the harm scan, for both surfaces;
  change them there. The gateway runs them on a JSON answer (buffered, so
  block mode rewrites or withholds it) and an uncompressed SSE stream (MCP gate
  live, held and cut at an exfil URL in block mode, audited at its end) via
  `src/gateway/responseScan.ts` (its `data` and `end` handlers go through
  `contained`, and the gateway's `deliver` catches the rest: an error thrown there would end
  the process), asking for `accept-encoding: identity`
  whenever a gate is on. Bedrock event streams, Cohere v1 line streams and
  untyped answers are read too (#973): Bedrock frames by `EventStreamForward`
  (`src/proxy/eventStreamForward.ts`), the proxy's own, which also watches the
  canary there, since `guardCanary` reads SSE and JSON only. So is the results
  file of an Anthropic message batch (#1081), picked by its path: `BatchResultsGuard`
  (`src/proxy/batchResults.ts`) runs each line through `ResponseGuard.inspectJson`
  and acts on that line only, never on the file. Only a compressed
  stream passes unread, on both surfaces. Pinned by
  `test/gateway/gateway-response-scan-875.e2e.test.ts` and
  `test/gateway/gateway-response-streams-973.e2e.test.ts`.
  The canary (`responseScan.canary`, #552) is `guardCanary`
  (`src/proxy/canary.ts`) on the gateway: it cuts a stream or withholds a JSON
  body that repeats it. Pinned by `test/gateway/gateway-canary.e2e.test.ts`. A response the module
  pipeline answers from its cache must still pass the proxy's response-side
  gates: route it through `replayStoredResponse`, never write it straight to
  the client. Pinned by Cases 9 and 10 in `test/proxy/proxy.e2e.test.ts`.
- **Health endpoints exist only on the gateway.** Nothing answers on the proxy
  or the dashboard.
- **Both surfaces tell the pipeline which client sent the request**
  (`SandboxDetector` on the User-Agent, passed as `sandboxClient`). Every
  Claude Code and Codex unwrap keys on it; the gateway once passed none, and
  Claude Code's own reminders were scored as typed text there. Pinned by
  `test/gateway/gateway-client-detection.e2e.test.ts`.
- **The dashboard exempts loopback only when `Host` names loopback**
  (`isLoopbackHostHeader` in `src/auth.ts`); since #870 it resolves
  `dashboard.requireAuth` through `resolveAuthPolicy` like the proxy and the
  gateway, so `true` removes the loopback exemption. The
  gateway's loopback trust follows the same rule. Without it, any web page
  that rebinds its domain to 127.0.0.1 drove both. Pinned by
  `test/dashboard/host-rebinding.test.ts` and
  `test/gateway/gateway-host-rebinding.e2e.test.ts`.
- **The proxy forwards CONNECT only.** Its `request` handler exists solely to
  answer `501` with an explanation, so a client that set `HTTP_PROXY` fails fast
  instead of hanging. Do not grow it into a plain-HTTP forward path without
  deciding what that means for the URL filter and for open-relay exposure.
  Pinned by `test/proxy/proxy-plain-http.e2e.test.ts`.
- **WebSockets: only the OpenAI Realtime API and Gemini Live are relayed.**
  An upgrade to `/v1/realtime` or Gemini's `BidiGenerateContent`, on an
  inspected host or through the gateway, is relayed with its client messages
  scanned (`relayRealtimeSession` in `src/proxy/realtimeRelay.ts`, shared by
  `handleUpgrade` in the proxy and the gateway; per-protocol plans in
  `src/proxy/websocket.ts`). Any other WebSocket path answers 501 rather than
  being tunnelled unscanned, except the Responses API (`/v1/responses`,
  chatgpt.com's `/backend-api/codex/responses`), which answers 426 so Codex
  CLI switches to HTTP, where it is inspected, at once instead of retrying
  five times (`wsRefusal`, #566). Pinned by the realtime e2e tests. `Sec-WebSocket-Extensions` is stripped so frames
  stay readable. The gateway's upgrade path runs the same auth, tenant,
  custody, cost (#912) and URL-path exfil gates as a request; the URL check
  is pinned by `test/gateway/gateway-dos-912.e2e.test.ts`. Pinned by `test/proxy/proxy-realtime.e2e.test.ts`,
  `test/proxy/proxy-gemini-live.e2e.test.ts` and
  `test/gateway/gateway-realtime.e2e.test.ts`.
- **`NO_PROXY` is a client-side variable.** Nothing in llm-fw reads it and
  nothing should: it instructs the caller's HTTP stack. The only lever here is
  the default `setup` persists (`DEFAULT_NO_PROXY` in `src/cli/setup.ts`).
- **The CRL distribution point follows `dashboard.bindHost`/`port`** via
  `crlUrlFor` in `src/proxy/certs.ts`. Keep it reachable by the *client*: a
  wildcard bind resolves to the LAN address, never `0.0.0.0`, and never assume
  loopback. Pinned by `test/proxy/certs-crl.test.ts`.
- **Quotas and crescendo state are per-process**, so they do not aggregate
  across replicas.

## Certificates

`src/proxy/certs.ts` owns the CA at `<LLM_FW_DIR>/ca.crt` and `ca.key`, with the
directory locked to the running user. Losing `ca.key` means every client must
re-trust a new CA. Leaf certs share one pre-generated key pair on purpose, to
keep RSA generation off the event loop.

/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-misused-promises, @typescript-eslint/no-unnecessary-type-assertion */
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { Config, PipelineResult, type PayloadParser } from '../types.js'
import { CertFactory, crlUrlFor } from './certs.js'
import { UpstreamResolver } from './upstream.js'
import { Pipeline } from '../detection/pipeline.js'
import { SuppressionStore } from '../detection/suppressions.js'
import { EventBus } from '../dashboard/eventBus.js'
import { UrlClassifier, canonicalHost } from '../detection/urlHeuristic.js'
import { parseResponseHead } from './responseHead.js'
import { DlpScanner } from '../detection/dlp/scanner.js'
import { locateDlpFindings, locationSummary } from './dlpLocation.js'
import { QuotaManager } from '../detection/dos/quota.js'
import { LoopDetector } from '../detection/dos/loopDetector.js'
import { getParser, CohereParser } from '../detection/parsers.js'
import { canonicalPath } from '../detection/canonicalPath.js'
import { TaintTracker, maskToken } from '../detection/taint.js'
import { McpScanner } from '../detection/mcp/scanner.js'
import { inspectJsonResponse, rewriteBlockedJsonResponse, createSseGate, SseGate, type ToolDecision } from '../detection/mcp/responseGate.js'
import { createEventStreamGate, type BinaryGate } from '../detection/mcp/eventStreamGate.js'
import { ChunkedDecoder } from './dechunk.js'
import { SandboxDetector } from '../detection/sandbox.js'
import { StringDecoder } from 'node:string_decoder'
import { identifyService, matchesDomain, AI_PROVIDER_INTERCEPT_DOMAINS } from '../config/providers.js'
import { scanResponseExfil, neutralizeExfil, scanJsonTextFields, neutralizeJsonExfil, RENDERED_KEYS, type ExfilFinding } from '../detection/responseExfil.js'
import { detectHarmfulCompliance } from '../detection/responseHarm.js'
import { OutputModerationClassifier } from '../detection/outputClassifier.js'
import { extractToolCallsFromJson, extractToolCallsFromSse, scanToolCallsForExfil, scanToolCallsForMemoryPoisoning, serializeToolArgs, type ScannedToolCall } from '../detection/toolUseScan.js'
import { MetricsRegistry } from '../dashboard/metrics.js'
import { resolveAuthPolicy, authorizeClient, presentedProxyToken, isLoopbackAddr, type AuthPolicy } from '../auth.js'
import { isPrivilegedTunnelAddress, privilegedAddressGuard, TunnelRefused } from './tunnelGuard.js'
import { ModuleManager } from '../modules/registry.js'
import { tapResponse, writeCapturedResponse, type CapturedResponse } from '../modules/responseTap.js'
import { stripUsageChunk } from '../modules/sseUsageStrip.js'
import type { GatewayModuleContext } from '../modules/types.js'
import { explainBlock } from '../detection/explain.js'
import { realtimeProtocolFor, wsRefusal } from './websocket.js'
import { relayRealtimeSession, WS_SKIPPED_HEADERS } from './realtimeRelay.js'
import type { Duplex } from 'node:stream'
import { decodeContentEncoding, UnsupportedEncoding } from './contentEncoding.js'
import { isTokenCountRequest } from './tokenCount.js'
import { bodyCap, decodeCap } from './bodyCap.js'
import { canaryToken, injectCanary, CanaryWatch, CANARY_CUT, sseStreamText, sseEventText } from './canary.js'
import { TlsSessionCache } from './tlsSessions.js'
import { UpstreamPool } from './upstreamPool.js'
import { ExfilStreamHold } from './streamExfil.js'
import { EventStreamReader, eventStreamException, eventStreamKind } from './eventStreamText.js'
import { streamErrorEvent } from './streamError.js'
import { getLlmFwDir } from '../config/paths.js'
import { createLogger, urlForLog, withRequestId, parseTraceparent } from '../logger.js'
import { randomUUID } from 'node:crypto'
import { checkMcpRequest } from '../detection/mcp/requestCheck.js'
import { sniName } from './sni.js';

const log = createLogger('proxy');

/**
 * Raised when the upstream socket goes idle for longer than `upstreamTimeoutMs`.
 * Carries enough context (host, port, how long we waited, and whether we had
 * already started receiving the response) to make the console line actionable
 * instead of an anonymous "upstream timeout".
 */
// `expect` too: the proxy sends the whole body at once, so a 100-continue
// handshake with the provider only adds an interim response to read (#855).
/** Methods whose request has no body unless it says so. */
const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE'])
/** How long a direct tunnel stays open after its client half-closes. */
const TUNNEL_HALF_CLOSE_GRACE_MS = 1000

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'content-length', 'accept-encoding', 'expect'])

/**
 * The request failed. Answer while a status can still be sent; after that only
 * closing the connection tells the client. Returning without it left a client
 * reading a stream waiting for an end that never came (#531, proxy half).
 */
function endFailedResponse(res: http.ServerResponse): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(502, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: 'proxy error' }))
}

/**
 * A client that goes silent before its request is in has nothing waiting on it,
 * but holds its socket and whatever body arrived. The server's own header and
 * request timeouts never run here: they start on 'listening', and this server only
 * ever receives connections handed to it. A client waiting for its answer is
 * silent too, and that wait is the upstream timer's to bound, so it stays open.
 */
function closeSilentClients(server: http.Server, idleMs: number): void {
  if (idleMs <= 0) return
  let active: { req: http.IncomingMessage; res: http.ServerResponse } | null = null
  server.on('request', (req, res) => { active = { req, res } })
  server.setTimeout(idleMs, socket => {
    const waitingForAnswer = active !== null && active.req.complete && !active.res.writableEnded
    if (!waitingForAnswer) socket.destroy()
  })
}

/**
 * The upstream's connection ended before its response did: no response at all,
 * fewer bytes than its Content-Length, or chunked framing with no last chunk.
 * Passing that on as an ordinary end would make a truncated reply look complete.
 */
class UpstreamClosedError extends Error {
  constructor(hostname: string, port: number, detail: string) {
    super(`upstream ${hostname}:${port} closed the connection ${detail}`)
    this.name = 'UpstreamClosedError'
  }
}

/**
 * A kept upstream connection failed before any byte of its answer arrived: the
 * provider closed it while it sat idle (#670). forwardRequest sends the
 * request once more on a new connection; it is never shown to a client.
 */
class StaleUpstreamError extends Error {
  constructor(hostname: string, port: number) {
    super(`kept upstream connection to ${hostname}:${port} closed before answering`)
    this.name = 'StaleUpstreamError'
  }
}

class UpstreamTimeoutError extends Error {
  constructor(
    public readonly host: string,
    public readonly port: number,
    public readonly waitedMs: number,
    public readonly timeoutMs: number,
    public readonly phase: 'awaiting response headers' | 'mid-response stall',
  ) {
    super(`upstream timeout after ${waitedMs}ms (${phase}) — ${host}:${port}, limit ${timeoutMs}ms`)
    this.name = 'UpstreamTimeoutError'
  }
}

/**
 * Parse a CONNECT request target (`host:port`) into hostname and port.
 * Handles the case where no port is supplied (e.g. `CONNECT api.anthropic.com`),
 * which previously truncated the final character of the hostname.
 */
export function parseConnectTarget(url: string): { hostname: string; port: number } {
  // An IPv6 literal comes in brackets ([::1]:443), and the brackets are not
  // part of the address: left on, the tunnel guard and the intercept match
  // compared a name no address has (#849).
  const bracketed = /^\[([^\]]*)\](?::(\d*))?$/.exec(url)
  if (bracketed) return { hostname: canonicalHost(bracketed[1] ?? ''), port: Number.parseInt(bracketed[2] ?? '', 10) || 443 }
  const colonIdx = url.lastIndexOf(':')
  // No colon, or a lone trailing colon → treat the whole string as the hostname.
  if (colonIdx === -1) return { hostname: canonicalHost(url), port: 443 }
  // Canonical: every decision after this (intercept, URL filter, taint, the
  // tunnel guard) compares lowercase names without the root dot (#848).
  const hostname = canonicalHost(url.slice(0, colonIdx))
  const port = parseInt(url.slice(colonIdx + 1), 10) || 443
  return { hostname, port }
}

/** Strip the IPv4-mapped IPv6 prefix so the dashboard shows a clean address. */
export function normalizeIp(addr: string | undefined): string {
  return (addr ?? '').replace(/^::ffff:/, '') || 'unknown'
}

/** Max bytes of request body retained on a traffic metric for the detail view. */
const TRAFFIC_BODY_CAP = 16 * 1024

/**
 * Headers whose VALUE may carry a credential. We keep the header NAME (so the
 * detail view shows that auth was present) but replace the value with a marker —
 * the raw secret must never reach the dashboard or the event ring buffer.
 */
const SENSITIVE_HEADERS = new Set(['authorization', 'x-api-key', 'api-key', 'cookie', 'set-cookie', 'proxy-authorization', 'x-goog-api-key'])

/**
 * Cheap check that a request body is a structured JSON object — used to flag
 * "LLM-looking POST to an intercepted host that no parser recognized" without
 * warning on every binary upload or form post. Bounds the parse to keep a huge
 * body from blocking the event loop.
 */
function looksLikeJsonBody(body: string): boolean {
  const t = body.trimStart()
  if (!t.startsWith('{')) return false
  try {
    const parsed: unknown = JSON.parse(body)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}

/**
 * Known non-LLM JSON endpoints on intercepted hosts: telemetry, analytics, and
 * event-logging batches that ride the same hosts as the model APIs but carry no
 * prompt. They are JSON POSTs, so they would otherwise trip the Stage 0.9
 * "unrecognized LLM endpoint" warn as pure noise. Matched on the path suffix
 * (query string stripped) so we don't surface them as missing parsers.
 */
const NON_LLM_JSON_PATH_SUFFIXES = [
  '/api/event_logging/v2/batch',
  '/api/event_logging',
  // Google's Cloud Code API (#594): account, quota, model-list, experiment and
  // settings methods Antigravity and Gemini CLI call beside generateContent.
  // Any other `/v1internal:` method stays warned until it has a parser.
  '/v1internal:loadCodeAssist',
  '/v1internal:onboardUser',
  '/v1internal:fetchAvailableModels',
  '/v1internal:retrieveUserQuota',
  '/v1internal:retrieveUserQuotaSummary',
  '/v1internal:listExperiments',
  '/v1internal:recordCodeAssistMetrics',
  '/v1internal:getCodeAssistGlobalUserSetting',
  '/v1internal:setCodeAssistGlobalUserSetting',
]

/**
 * Same idea for endpoints whose last segment varies per client. Claude Code
 * POSTs GrowthBook attributes to `/api/eval/<client key>` at every start,
 * calls OAuth / CLI management endpoints on the provider's API host, and its
 * Artifact tool speaks MCP JSON-RPC to `/api/artifacts/mcp`. What that returns
 * reaches the model as a tool_result in the next scanned `/v1/messages` call.
 */
const NON_LLM_JSON_PATH_PREFIXES = [
  // Codex CLI's telemetry on chatgpt.com, under the inspected Codex prefix
  // (#459: a warning per turn in the live run). No model text goes there.
  '/backend-api/codex/analytics-events/',
  '/api/eval/',
  '/api/artifacts/',
  '/api/oauth/',
  '/api/claude_cli',
  '/v1/oauth/',
  '/oauth/',
  '/oauth2/',
]

// Codex CLI signed in with ChatGPT sends its turns to chatgpt.com, not to
// api.openai.com. Interception is per host, so `proxy.inspectChatgptBackend`
// intercepts the whole of chatgpt.com, the ChatGPT web app included; only the
// Codex paths below are inspected and every other request is passed through.
const CHATGPT_HOST = 'chatgpt.com'
const CODEX_BACKEND_PREFIX = '/backend-api/codex/'

function isCodexBackendPath(path: string): boolean {
  // Canonical: chatgpt.com may serve /backend-api//codex/responses as the
  // Codex path, and a variant that missed this check went through unscanned.
  return (canonicalPath(path) + '/').startsWith(CODEX_BACKEND_PREFIX)
}

/** Whether CONNECTs to `hostname` are TLS-intercepted rather than tunnelled. */
export function isInterceptedHost(name: string, config: Config): boolean {
  const hostname = canonicalHost(name)
  const interceptDomains = config.proxy.interceptDomains ?? AI_PROVIDER_INTERCEPT_DOMAINS
  return config.targets.some(t => hostname === t || hostname.endsWith('.' + t))
    // A wildcard entry (*-aiplatform.googleapis.com) matches one label (#854).
    || interceptDomains.some(d => matchesDomain(hostname, canonicalHost(d)))
    || (config.proxy.inspectChatgptBackend === true && hostname === CHATGPT_HOST)
}

/** The payload parser for an intercepted request, or null when it is not an LLM call. */
export function parserForRequest(hostname: string, path: string, _config: Config): PayloadParser | null {
  if (hostname === CHATGPT_HOST && !isCodexBackendPath(path)) return null
  return getParser(path)
}

function isKnownNonLlmEndpoint(path: string): boolean {
  const p = (path.split('?')[0] ?? '')
  return NON_LLM_JSON_PATH_SUFFIXES.some(suffix => p.endsWith(suffix))
    || NON_LLM_JSON_PATH_PREFIXES.some(prefix => p.startsWith(prefix))
}

/** Return a shallow copy of the request headers with secret values redacted. */
export function sanitizeHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue
    const value = Array.isArray(v) ? v.join(', ') : String(v)
    out[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) ? '«redacted»' : value
  }
  return out
}

/**
 * How long to keep discarding a request body already refused, so the client
 * can finish writing and read the answer rather than being reset.
 */
const BODY_DRAIN_TIMEOUT_MS = 10_000

/**
 * After answering a request whose body may still be uploading (413, an early
 * content refusal (422 by default, see blockStatus) or 429), discard the rest of it instead of destroying the stream.
 * Destroying resets the socket under a client that is still writing: it never
 * reads the answer, and a keep-alive client loses the pooled connection too.
 * Claude Code, whose requests carry 100 KB+ of tools, saw every such early
 * block as ECONNRESET and retried 11 times. `Connection: close` has the same
 * effect, because Node closes once the response is written. The timer bounds
 * an upload that never ends; nothing is buffered, so memory stays bounded.
 */
function drainRefusedUpload(req: http.IncomingMessage): void {
  req.resume()
  const cutoff = setTimeout(() => req.destroy(), BODY_DRAIN_TIMEOUT_MS)
  cutoff.unref()
  const stop = (): void => { clearTimeout(cutoff) }
  req.once('end', stop)
  req.once('error', stop)
}

// Errors that mean an address did not take the connection at all (#866).
const CONNECT_FAILURES: ReadonlySet<string> = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL'])

export class ProxyServer {
  private server: http.Server
  private certFactory: CertFactory
  private upstreamContext: tls.SecureContext | null = null
  // The last TLS session per provider host, so a request resumes it (#670).
  private readonly tlsSessions = new TlsSessionCache()
  // Idle upstream connections, used only with proxy.upstreamKeepAlive (#670).
  private readonly upstreamPool = new UpstreamPool()
  private resolver: UpstreamResolver
  private pipeline: Pipeline
  // Every defense scanner is constructed unconditionally; whether it RUNS is
  // decided per-request against the live `config.*.enabled` flag (see the gates
  // in handleConnect/handleRequest). The proxy and dashboard share one Config
  // object in this process, so a Settings-tab toggle takes effect on the next
  // request with no restart.
  private urlClassifier: UrlClassifier
  private dlp: DlpScanner
  private quota: QuotaManager
  private loop: LoopDetector
  private mcp: McpScanner
  private taint: TaintTracker
  private sandbox: SandboxDetector
  private outputClassifier: OutputModerationClassifier
  private eventBus: EventBus
  private config: Config
  // Task C4 — optional shared metrics registry (see cli/start.ts). Records
  // llmfw_requests_total{surface="proxy"} + llmfw_scan_duration_seconds at the
  // pipeline.run() call boundary below; block/warn/event counters are
  // recorded centrally by EventBus.emit() instead.
  private metrics?: MetricsRegistry | undefined
  // Resolved client-credential policy (see src/auth.ts). Enforced at the very
  // top of handleConnect, BEFORE the bypass tunnel, so the fail-safe switch
  // can never turn the proxy into an anonymous open relay.
  private authPolicy: AuthPolicy
  private modules: ModuleManager
  private readonly ownsPipeline: boolean

  // Optional so every existing call site (tests, scripts) that doesn't care
  // about sharing the suppression store across Pipeline instances is
  // unaffected. When provided (see cli/start.ts), the SAME store backs both
  // this proxy's live-traffic pipeline and the dashboard's playground
  // pipeline, so a false-positive marked from the dashboard actually
  // suppresses future real traffic, not just the dashboard's own test runs.
  // `pipeline`, when given, is owned by the caller (cli/start.ts shares one
  // with the dashboard and the gateway, #863): this proxy neither initialises
  // nor closes it.
  constructor(config: Config, eventBus: EventBus, suppressions?: SuppressionStore, metrics?: MetricsRegistry, moduleManager?: ModuleManager, pipeline?: Pipeline) {
    this.config = config
    this.eventBus = eventBus
    this.ownsPipeline = pipeline === undefined
    this.metrics = metrics
    this.modules = moduleManager ?? new ModuleManager(config)
    // The CRL distribution point baked into every certificate has to be
    // fetchable by the client that receives it, so it follows the dashboard's
    // configured address rather than assuming loopback on the default port.
    this.certFactory = new CertFactory(crlUrlFor(config.dashboard?.bindHost, config.dashboard?.port))
    this.resolver = new UpstreamResolver(config.proxy)
    this.pipeline = pipeline ?? new Pipeline(config, partial => eventBus.emit(partial), suppressions)
    this.urlClassifier = new UrlClassifier(config.proxy.urlFilter)
    this.dlp = new DlpScanner(config.dlp)
    this.quota = new QuotaManager(config.dos)
    this.loop = new LoopDetector()
    this.mcp = new McpScanner(config, this.dlp)
    // Taint tracker treats the configured provider/target hosts as benign so a
    // provider domain mentioned in a tool result doesn't taint the next
    // legitimate request to that same provider.
    this.taint = new TaintTracker(config.targets)
    this.sandbox = new SandboxDetector()
    // Output-side moderation classifier (Task B5). Constructed unconditionally
    // like every other scanner; init()/classify() are no-ops unless
    // responseScan.classifier.enabled is set, so the default config never
    // downloads the model.
    this.outputClassifier = new OutputModerationClassifier(config.responseScan, config.detection.modelLoadTimeoutMs, config.detection.workerInference === true)
    // Client credential policy. Resolved once at construction so the generated
    // token is stable for the process lifetime and can be printed at startup.
    // A proxy reachable off-host without this is an open forward relay.
    this.authPolicy = resolveAuthPolicy({
      requireAuth: config.proxy.requireAuth,
      authToken: config.proxy.authToken,
      bindHost: config.proxy.bindHost,
    })
    this.server = http.createServer()
  }

  /**
   * The credential remote clients must present, and whether one is demanded at
   * all. `cli/start.ts` prints this so an operator who did not configure a
   * token still gets a usable one.
   */
  get auth(): AuthPolicy { return this.authPolicy }

  /**
   * Dashboard base URL quoted in block responses, so a developer whose request
   * was refused is told where to go rather than left to guess. Falls back to
   * loopback when the dashboard is bound to every interface, since the wildcard
   * address is not a usable link.
   */
  private dashboardUrl(): string | undefined {
    const d = this.config.dashboard
    if (!d) return undefined
    const host = d.bindHost && d.bindHost !== '0.0.0.0' ? d.bindHost : '127.0.0.1'
    return `http://${host}:${d.port}`
  }

  private sinkholeServer: tls.Server | null = null
  private sessions = new Set<Duplex>()

  async init(): Promise<void> {
    // Generate the shared host key now, while startup is already slow, so the
    // first intercepted hostname never pays the blocking RSA keygen mid-request.
    this.certFactory.warmHostKey()
    if (this.ownsPipeline) await this.pipeline.init()
    await this.outputClassifier.init() // no-op unless responseScan.classifier is enabled
  }

  start(): void {
    this.server.on('connect', (req, socket, head) => {
      this.sessions.add(socket)
      socket.once('close', () => this.sessions.delete(socket))
      // Node detaches the HTTP server's own error handler from a CONNECT
      // socket, and an 'error' with no listener is thrown out of the event
      // loop: a client that reset its connection while a refusal was being
      // written took the whole proxy down (#850).
      socket.on('error', () => socket.destroy())
      this.handleConnect(req, socket as net.Socket, head).catch((err: unknown) => {
        console.error(`llm-fw: CONNECT ${req.url ?? ''} failed: ${err instanceof Error ? err.message : String(err)}`)
        socket.destroy()
      })
    })
    // Plain proxied HTTP is not supported: this listener answers CONNECT only,
    // which is all an LLM provider ever needs. Without a handler here such a
    // request was accepted and then never answered, so a client that set
    // HTTP_PROXY hung until its own timeout — a configuration error wearing the
    // costume of a network fault. Answer immediately and name the fix instead.
    this.server.on('request', (req, res) => {
      const body = JSON.stringify({
        error: 'plain HTTP proxying is not supported',
        detail: 'llm-fw intercepts HTTPS via CONNECT. Set HTTPS_PROXY (not HTTP_PROXY) and use https:// URLs.',
        method: req.method,
        url: req.url,
      })
      res.writeHead(501, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
      })
      res.end(body)
    })
    // bindHost defaults to local-only; standalone mode sets it to 0.0.0.0 so
    // remote clients can reach the proxy.
    this.server.listen(this.config.proxy.port, this.config.proxy.bindHost ?? '127.0.0.1')
  }

  startSinkhole(httpsPort: number): void {
    const sinkholeServer = tls.createServer({
      SNICallback: (serverName, cb) => {
        try {
          cb(null, this.certFactory.getHostSecureContext(serverName))
        } catch (err) { cb(err as Error) }
      },
    })

    sinkholeServer.on('secureConnection', (tlsSocket: tls.TLSSocket) => {
      this.sessions.add(tlsSocket)
      tlsSocket.once('close', () => this.sessions.delete(tlsSocket))
      const hostname = tlsSocket.servername || this.config.targets[0] || 'api.anthropic.com'
      const innerServer = http.createServer()
      innerServer.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => { void this.handleUpgrade(hostname, 443, req, socket, head) })
      closeSilentClients(innerServer, this.config.proxy.upstreamTimeoutMs)
      innerServer.emit('connection', tlsSocket)
      innerServer.on('request', async (innerReq: http.IncomingMessage, innerRes: http.ServerResponse) => {
        try {
          await withRequestId(randomUUID(), () => this.handleRequest(hostname, 443, innerReq, innerRes), parseTraceparent(innerReq.headers['traceparent']))
        } catch (err) {
          this.logRequestError('sinkhole', hostname, innerReq, err)
          endFailedResponse(innerRes)
        }
      })
    })

    sinkholeServer.listen(httpsPort, '127.0.0.1')
    sinkholeServer.on('error', (err) => log.error('server error', { err: err }))
    this.sinkholeServer = sinkholeServer
  }

  stop(): Promise<void> {
    for (const socket of this.sessions) socket.destroy()
    this.upstreamPool.close()
    this.server.closeAllConnections()
    const closes: Promise<void>[] = [
      new Promise(resolve => this.server.close(() => resolve())),
      // Task C3 — terminates the shared inference worker thread if one was
      // ever spawned (detection.workerInference); no-op otherwise. A shared
      // pipeline is its owner's to close.
      this.ownsPipeline ? this.pipeline.close() : Promise.resolve(),
    ]
    if (this.sinkholeServer) {
      closes.push(new Promise(resolve => this.sinkholeServer!.close(() => resolve())))
    }
    return Promise.all(closes).then(() => undefined)
  }

  private async handleConnect(req: http.IncomingMessage, clientSocket: net.Socket, head: Buffer): Promise<void> {
    const { hostname, port } = parseConnectTarget(req.url ?? '')

    // Client authentication FIRST — before the bypass tunnel, before taint,
    // before any interception decision. An unauthenticated CONNECT is refused
    // outright: a proxy bound to 0.0.0.0 would otherwise relay arbitrary
    // traffic for anyone who can reach the port, including to hosts that are
    // never inspected (non-targets are tunneled) and regardless of `bypass`.
    if (!authorizeClient(this.authPolicy, clientSocket.remoteAddress, presentedProxyToken(req.headers))) {
      const body = JSON.stringify({ error: 'proxy authentication required' })
      clientSocket.write(
        'HTTP/1.1 407 Proxy Authentication Required\r\n' +
        'Proxy-Authenticate: Basic realm="llm-fw", charset="UTF-8"\r\n' +
        'Content-Type: application/json\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        'Connection: close\r\n\r\n' + body
      )
      clientSocket.destroy()
      return
    }
    // A port outside 1..65535 made net.connect throw inside this handler, an
    // unhandled rejection that ended the process (#850).
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      const body = JSON.stringify({ error: 'invalid CONNECT port', detail: 'the port must be a whole number from 1 to 65535' })
      clientSocket.end(
        'HTTP/1.1 400 Bad Request\r\n' +
        'Content-Type: application/json\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        'Connection: close\r\n\r\n' + body
      )
      return
    }
    const sb = this.sandbox.detect(req.headers['user-agent'], clientSocket.remoteAddress)

    // Tenant/regional hosts (Azure OpenAI resources, regional Vertex
    // endpoints) can't be enumerated in `targets`, so their domain suffixes
    // are matched here in addition to the configured targets. Configurable via
    // proxy.interceptDomains; the registry list is the fallback when the field
    // is absent (hand-built configs), so out-of-box behaviour never regresses.
    // FAIL-SAFE: when bypass is on, behave as a transparent tunnel for EVERY host
    // — never MITM, never run taint/url-filter, never block. One env flag
    // (LLM_FW_BYPASS=true) restores full connectivity if a detection change goes
    // wrong, so the operator can never be locked out of their LLM APIs.
    const bypass = this.config.proxy.bypass === true
    const isTarget = !bypass && isInterceptedHost(hostname, this.config)

    if (!isTarget) {
      // Cross-turn taint (host level). The destination hostname is visible at
      // CONNECT even for tunneled hosts we never decrypt. If this host first
      // appeared inside untrusted tool-result content this session, the agent is
      // dialing a destination it was told to use by untrusted data — a strong
      // exfil signal that needs no body inspection. (Only the hostname is
      // checkable here; path/query taint is caught in handleRequest for
      // inspected hosts.)
      if (!bypass && this.config.taint?.enabled) {
        const sessionKey = normalizeIp(clientSocket.remoteAddress) ?? 'unknown'
        const now = Date.now()
        const findings = this.taint.checkSink(sessionKey, hostname, now)
        if (findings.length) {
          const f = findings[0]!
          const detail = `Outbound connection to a host named in untrusted content: ${maskToken(f.token)}`
          if (this.gateMode(this.config.taint?.mode) === 'block') {
            const errBody = JSON.stringify({ error: 'tainted destination blocked', category: f.category })
            clientSocket.write(
              `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(errBody)}\r\nConnection: close\r\n\r\n${errBody}`
            )
            clientSocket.destroy()
            this.eventBus.emit({
              stage: 'none', score: 100, similarity: 0,
              target: hostname, method: 'CONNECT', path: '/',
              payload_preview: detail, payload_full: hostname,
              action: 'blocked', kind: 'taint',
              sandboxClient: sb.client, isSandboxed: sb.sandboxed, sandboxConfidence: sb.confidence,
            })
            return
          }
          // Audit mode reports a host once per session while its taint is live
          // (#489): a git remote's host tainted every later API connection.
          if (this.taint.firstReport(sessionKey, hostname, f.token, now)) {
            this.eventBus.emit({
              stage: 'none', score: 50, similarity: 0,
              target: hostname, method: 'CONNECT', path: '/',
              payload_preview: detail, payload_full: hostname,
              action: 'warned', kind: 'taint',
              sandboxClient: sb.client, isSandboxed: sb.sandboxed, sandboxConfidence: sb.confidence,
            })
          }
          // audit mode: fall through to normal tunnel handling
        }
      }

      // URL filter: check hostname before establishing any tunnel
      if (!bypass && this.config.proxy.urlFilter.enabled) {
        const urlResult = this.urlClassifier.classify(hostname)
        if (urlResult.action === 'block') {
          // The URL filter is the one gate with no audit mode of its own, so
          // observe mode is applied here: record the verdict, tunnel anyway.
          const observing = this.config.enforcement === 'observe'
          if (!observing) {
            const body = JSON.stringify({ error: 'url blocked', reason: urlResult.reason })
            clientSocket.write(
              `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
            )
            clientSocket.destroy()
          }
          this.eventBus.emit({
            stage: 'url-filter',
            score: 100,
            similarity: 0,
            target: hostname,
            method: 'CONNECT',
            path: '/',
            payload_preview: hostname,
            payload_full: hostname,
            action: 'blocked',
            kind: 'url',
            urlBlockReason: urlResult.reason,
            sandboxClient: sb.client,
            isSandboxed: sb.sandboxed,
            sandboxConfidence: sb.confidence,
            ...(observing ? { enforced: false } : {}),
          })
          if (!observing) return
        }
      }

      // Direct tunnel — no inspection. A client that is not on this host must
      // not reach this host's own loopback or link-local services through it
      // (the dashboard, a loopback gateway, cloud metadata): the tunnel would
      // arrive from 127.0.0.1 (GHSA-q53q-qg98-p9jf). IP literals skip DNS, so
      // they are checked here; names are checked on what they resolve to.
      const remoteClient = !isLoopbackAddr(clientSocket.remoteAddress)
      const refuseTunnel = (address: string): void => {
        console.warn(`llm-fw: refused CONNECT ${hostname}:${port} from ${normalizeIp(clientSocket.remoteAddress)}: ${address} is a loopback, unspecified or link-local address`)
        const body = JSON.stringify({ error: 'destination not allowed through the proxy' })
        clientSocket.end(
          'HTTP/1.1 403 Forbidden\r\n' +
          'Content-Type: application/json\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          'Connection: close\r\n\r\n' + body
        )
      }
      if (remoteClient && isPrivilegedTunnelAddress(hostname)) { refuseTunnel(hostname); return }
      const upstream = net.createConnection({ host: hostname, port, ...(remoteClient ? { lookup: privilegedAddressGuard } : {}) })

      let trafficEmitted = false
      const emitTunnelTraffic = () => {
        if (trafficEmitted) return
        trafficEmitted = true
        this.eventBus.emitTraffic({
          service: identifyService(hostname),
          host: hostname,
          bytesSent: upstream.bytesWritten || 0,
          bytesReceived: upstream.bytesRead || 0,
          fromIp: normalizeIp(clientSocket.remoteAddress),
          inspected: false,
        })
      }

      clientSocket.on('close', emitTunnelTraffic)
      upstream.on('close', emitTunnelTraffic)

      clientSocket.on('error', () => upstream.destroy())
      // A destination that never answers held the client with no bound (#868).
      const connectMs = this.config.proxy.upstreamTimeoutMs
      const connectTimer = connectMs > 0
        ? setTimeout(() => {
          upstream.destroy()
          clientSocket.end('HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        }, connectMs)
        : null
      connectTimer?.unref()
      upstream.on('error', (err) => {
        if (connectTimer) clearTimeout(connectTimer)
        if (err instanceof TunnelRefused) refuseTunnel(err.address)
        else clientSocket.destroy()
      })
      upstream.once('connect', () => {
        if (connectTimer) clearTimeout(connectTimer)
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        // Bytes the client sent along with its CONNECT were dropped (#868).
        if (head.length) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      // Either side going away ends the tunnel (#868). A client that
      // half-closes has its FIN passed on and a second for the rest of the
      // answer: the connection the CONNECT arrived on allows half-open
      // sockets, and one whose client disconnected only ever emits 'end', so
      // its destination stayed open for good.
      clientSocket.on('end', () => {
        setTimeout(() => { upstream.destroy(); clientSocket.destroy() }, TUNNEL_HALF_CLOSE_GRACE_MS).unref()
      })
      clientSocket.on('close', () => upstream.destroy())
      upstream.on('close', () => { if (!clientSocket.writableEnded) clientSocket.destroy() })
      return
    }

    // Intercept and inspect
    try {
      const secureContext = this.certFactory.getHostSecureContext(hostname)
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      // A ClientHello sent along with the CONNECT was dropped, and the
      // handshake never finished (#868).
      if (head.length) clientSocket.unshift(head)

      const tlsSocket = new tls.TLSSocket(clientSocket, {
        isServer: true,
        secureContext,
      })
      tlsSocket.on('error', () => clientSocket.destroy())

      const innerServer = http.createServer()
      // Without an `upgrade` listener Node destroys every WebSocket handshake,
      // so a Realtime session could not connect through llm-fw at all (#270).
      innerServer.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => { void this.handleUpgrade(hostname, port, req, socket, head) })
      closeSilentClients(innerServer, this.config.proxy.upstreamTimeoutMs)
      innerServer.emit('connection', tlsSocket)
      // Every log line a request writes carries one id, and the caller's W3C
      // trace context when it sent one (#874). The id is for the log only:
      // the provider's own x-request-id is what the client gets back.
      innerServer.on('request', async (innerReq, innerRes) => {
        try { await withRequestId(randomUUID(), () => this.handleRequest(hostname, port, innerReq, innerRes), parseTraceparent(innerReq.headers['traceparent'])) }
        catch (err) {
          this.logRequestError('proxy', hostname, innerReq, err)
          endFailedResponse(innerRes)
        }
      })
    } catch (err) {
      log.error(`CONNECT error for ${hostname}:${port}: ${(err as Error)?.message ?? String(err)}`)
      clientSocket.destroy()
    }
  }

  private async handleRequest(hostname: string, port: number, innerReq: http.IncomingMessage, innerRes: http.ServerResponse): Promise<void> {
    // chatgpt.com is intercepted for Codex's sake only. The rest of it (the
    // ChatGPT web app) goes through untouched: no detection, no DLP, no
    // response scan, no "unrecognized LLM endpoint" warning per page load.
    if (hostname === CHATGPT_HOST && !isCodexBackendPath(innerReq.url ?? '/')) {
      const chunks: Buffer[] = []
      let size = 0
      const max = this.config.proxy.maxBodyBytes
      for await (const chunk of innerReq) {
        size += (chunk as Buffer).length
        if (max > 0 && size > max) {
          innerRes.writeHead(413, { 'Content-Type': 'application/json' })
          innerRes.end(JSON.stringify({ error: 'request body too large', limit: max }))
          drainRefusedUpload(innerReq)
          return
        }
        chunks.push(chunk as Buffer)
      }
      await this.forwardRequest(hostname, port, innerReq, Buffer.concat(chunks), innerRes, false, false, undefined, true)
      return
    }
    {
      const dosMethod = innerReq.method ?? 'GET'
      const dosPath = innerReq.url ?? '/'

      const sb = this.sandbox.detect(innerReq.headers['user-agent'], innerReq.socket.remoteAddress)

      const emitEvent = (ev: Parameters<EventBus['emit']>[0]) => {
        this.eventBus.emit({
          ...ev,
          sandboxClient: sb.client,
          isSandboxed: sb.sandboxed,
          sandboxConfidence: sb.confidence
        })
      }

      // Stage -1 — Cost control / agentic DoS circuit breaker. The RPM and
      // session-budget checks run BEFORE the body is buffered so a run-away
      // agent is throttled as cheaply as possible. They count model calls only
      // (a path with a payload parser, the same test DLP and the loop breaker
      // use): a client's telemetry, OAuth and registry calls cost nothing,
      // and counting them spent the quota every client shares.
      if (this.config.dos.enabled && getParser(dosPath) !== null) {
        const q = this.quota.checkRpm()
        if (!q.allowed) {
          innerRes.writeHead(429, {
            'Content-Type': 'application/json',
            'Retry-After': String(q.retryAfterSec),
          })
          innerRes.end(JSON.stringify({ error: 'rate limit exceeded', retryAfter: q.retryAfterSec }))
          emitEvent({
            stage: 'dos',
            score: 100,
            similarity: 0,
            target: hostname,
            method: dosMethod,
            path: dosPath,
            payload_preview: 'rate limit exceeded',
            payload_full: 'rate limit exceeded',
            action: 'blocked',
            kind: 'dos',
            dosReason: 'rate limit exceeded',
          })
          drainRefusedUpload(innerReq)
          return
        }
        if (this.quota.sessionExceeded()) {
          innerRes.writeHead(429, { 'Content-Type': 'application/json' })
          innerRes.end(JSON.stringify({ error: 'session token budget exceeded' }))
          emitEvent({
            stage: 'dos',
            score: 100,
            similarity: 0,
            target: hostname,
            method: dosMethod,
            path: dosPath,
            payload_preview: 'session token budget exceeded',
            payload_full: 'session token budget exceeded',
            action: 'blocked',
            kind: 'dos',
            dosReason: 'session token budget exceeded',
          })
          drainRefusedUpload(innerReq)
          return
        }
      }

      // Stage 0.1 — Outbound URL exfiltration screening. The decrypted
      // request path/query is available the moment the request line is
      // parsed, so screen it BEFORE buffering the body or running the
      // pipeline: an exfil path (e.g. a query string carrying stolen data)
      // is then rejected as early and cheaply as possible.
      if (this.config.proxy.urlFilter.enabled) {
        const pathResult = this.urlClassifier.classifyPath(dosPath)
        if (pathResult.action === 'block') {
          // Observe mode: record the verdict, forward the request (see the
          // CONNECT-side URL filter above for why this gate is handled here).
          const observingUrl = this.config.enforcement === 'observe'
          if (!observingUrl) {
            innerRes.writeHead(this.config.blockStatus ?? 422, { 'Content-Type': 'application/json' })
            innerRes.end(JSON.stringify({ error: 'url blocked', reason: pathResult.reason }))
          }
          emitEvent({
            stage: 'url-filter',
            score: 100,
            similarity: 0,
            target: hostname,
            method: dosMethod,
            path: dosPath,
            payload_preview: dosPath.slice(0, 120),
            payload_full: dosPath,
            action: 'blocked',
            kind: 'url',
            urlBlockReason: pathResult.reason,
            ...(observingUrl ? { enforced: false } : {}),
          })
          if (!observingUrl) {
            drainRefusedUpload(innerReq)
            return
          }
        }
      }

      const chunks: Buffer[] = []
      let blocked = false
      let totalBytes = 0
      const maxBodyBytes = this.config.proxy.maxBodyBytes

      // Buffer the body; nothing is forwarded until it is complete. Detection
      // runs once, on the whole body, below. A per-chunk scan used to refuse
      // early, but it could not tell which part of the request a string came
      // from: it blocked suppressed prompts and the trusted system prompt that
      // the full scan passes, double-reported under observe, and rescanning the
      // growing body on every chunk cost ~2.5 s of CPU on a 107 KB request.
      innerReq.on('data', (chunk: Buffer) => {
        if (blocked) return

        // Bound buffered body size to prevent memory-exhaustion DoS from an
        // oversized (or unbounded streaming) payload.
        totalBytes += chunk.length
        if (maxBodyBytes > 0 && totalBytes > maxBodyBytes) {
          blocked = true
          // Announce the close, answer, and only then tear down. Destroying the
          // request stream the instant the 413 was written could cut the answer
          // off before it flushed, and on a keep-alive client it poisoned the
          // pooled connection: the NEXT, unrelated request through the same
          // tunnel failed with ECONNRESET instead of being served. The gateway
          // had the identical bug; see readBody in src/gateway/gateway.ts.
          innerRes.writeHead(413, { 'Content-Type': 'application/json' })
          innerRes.end(JSON.stringify({ error: 'request body too large', limit: maxBodyBytes }))
          // See readBody in src/gateway/gateway.ts for the same fix there.
          drainRefusedUpload(innerReq)
          return
        }

        chunks.push(Buffer.from(chunk))
      })

      await new Promise<void>((resolve, reject) => {
        innerReq.on('end', () => resolve())
        innerReq.on('error', (err) => reject(err))
      })

      if (blocked) return

      // Keep the original bytes for forwarding; the utf-8 decode is used
      // ONLY for text-based detection. Decoding binary payloads (e.g. image
      // uploads) to a string and back would replace invalid byte sequences
      // with U+FFFD, corrupting the request and changing its length.
      let bodyBuf: Buffer = Buffer.concat(chunks)
      let body = bodyBuf.toString('utf-8')

      // Stage 0 — Data Loss Prevention. Only LLM JSON requests (those with a
      // registered parser) and token-counting requests are scanned, so
      // binary/file uploads are skipped.
      const method = innerReq.method ?? 'GET'
      const dlpPath = innerReq.url ?? '/'
      const parser = parserForRequest(hostname, dlpPath, this.config)
      const isLlmRequest = parser !== null
      // A token-counting request carries the conversation but has no parser:
      // DLP scans it, detection does not (tokenCount.ts).
      const tokenCount = isTokenCountRequest(dlpPath)

      // A compressed LLM request is decoded before anything reads it, and the
      // decoded body is what goes upstream. Scanning the compressed bytes as
      // text found nothing, so an injection in a gzip or zstd body (Codex CLI
      // on ChatGPT sign-in compresses with zstd by default) reached the
      // provider unscanned. What cannot be decoded is refused, never forwarded.
      const requestEncoding = innerReq.headers['content-encoding']
      if ((isLlmRequest || tokenCount) && requestEncoding && !/^\s*identity\s*$/i.test(requestEncoding)) {
        const refuse = (status: number, error: string): void => {
          log.warn(`refused ${method} ${hostname}${dlpPath}: ${error}`)
          innerRes.writeHead(status, { 'Content-Type': 'application/json' })
          innerRes.end(JSON.stringify({ error }))
        }
        try {
          bodyBuf = decodeContentEncoding(bodyBuf, requestEncoding, decodeCap(maxBodyBytes))
        } catch (err) {
          if (err instanceof UnsupportedEncoding) refuse(415, `${err.message}; llm-fw cannot inspect it`)
          else if (err instanceof RangeError) refuse(413, 'request body too large once decompressed')
          else refuse(400, `request body is not valid ${requestEncoding}`)
          return
        }
        body = bodyBuf.toString('utf-8')
        delete innerReq.headers['content-encoding']
      }

      // Session identity shared across the proxy's per-client state (taint
      // tracking below, and — opt-in — the pipeline's cross-request crescendo
      // memory): the client's normalized source IP. Computed once here so both
      // consumers key on the exact same identity.
      const sessionKey = normalizeIp(innerReq.socket.remoteAddress)

      // Gateway modules (src/modules/), before DLP and detection, so both scan
      // the body that is actually forwarded. Observe mode never alters
      // traffic: the modules still run, as a dry run, so the dashboard can
      // show what they would have saved.
      const moduleCtx: GatewayModuleContext | null = this.config.modules?.enabled && isLlmRequest
        ? {
          target: hostname, method, path: dlpPath, isLlmRequest: true, parser, sessionKey,
          headers: innerReq.headers, url: dlpPath, dryRun: this.config.enforcement === 'observe',
        }
        : null
      // Request headers the modules ask for upstream (#411); under observe
      // mode the request goes as the client sent it, headers included.
      let moduleHeaders: Record<string, string> | undefined
      if (moduleCtx) {
        const dryRun = moduleCtx.dryRun
        const modRes = await this.modules.transformRequest(body, moduleCtx)
        if (modRes.modified && !dryRun) {
          body = modRes.body
          bodyBuf = Buffer.from(body, 'utf-8')
          if (Object.keys(modRes.headers).length > 0) moduleHeaders = modRes.headers
        }
        if (modRes.events && modRes.events.length > 0) {
          for (const ev of modRes.events) {
            this.eventBus.emitModuleEvent(ev)
          }
        }
      }

      // Stage T — Cross-turn taint tracking (information flow, not content
      // classification). Flags when a distinctive token (host / secret) that
      // first entered via an untrusted tool result in a PRIOR request reappears
      // in this request's destination or path — untrusted data now driving an
      // outbound action, independent of how the injection was phrased. Runs for
      // every host (the exfil sink is usually NOT an LLM provider). Sink-checked
      // first, then this request's own tool results are recorded, so a request
      // can never taint and then flag itself.
      if (this.config.taint?.enabled) {
        const now = Date.now()
        const findings = this.taint.checkSink(sessionKey, `${hostname} ${dlpPath}`, now)
        if (findings.length) {
          const f = findings[0]!
          const detail = `Untrusted ${f.category} from a prior tool result reused in outbound request: ${maskToken(f.token)}`
          if (this.gateMode(this.config.taint?.mode) === 'block') {
            innerRes.writeHead(this.config.blockStatus ?? 422, { 'Content-Type': 'application/json' })
            innerRes.end(JSON.stringify({ error: 'tainted data flow blocked', category: f.category }))
            emitEvent({
              stage: 'none', score: 100, similarity: 0,
              target: hostname, method, path: dlpPath,
              payload_preview: detail, payload_full: `${method} ${hostname}${dlpPath}`,
              action: 'blocked', kind: 'taint',
            })
            return
          }
          // Once per session, host and token while the taint is live (#489).
          if (this.taint.firstReport(sessionKey, hostname, f.token, now)) {
            emitEvent({
              stage: 'none', score: 50, similarity: 0,
              target: hostname, method, path: dlpPath,
              payload_preview: detail, payload_full: `${method} ${hostname}${dlpPath}`,
              action: 'warned', kind: 'taint',
            })
          }
        }
        const taintParser = getParser(dlpPath)
        if (taintParser) {
          const untrusted = taintParser.extractToolResults(body).map(t => t.result).join('\n')
          if (untrusted) this.taint.recordSource(sessionKey, untrusted, now)
        }
      }

      if (this.config.dlp.enabled && (getParser(dlpPath) !== null || tokenCount)) {
        const findings = this.dlp.scan(body)
        if (findings.length) {
          // NEVER log the raw secret value — only its type(s), and where it
          // was with the match masked (#702).
          const types = Array.from(new Set(findings.map(f => f.type)))
          const dlpLocations = locateDlpFindings(getParser(dlpPath), body, findings)
          const typeSummary = types.join(', ') + locationSummary(dlpLocations)
          const mode = this.gateMode(this.config.dlp.mode)

          if (mode === 'block') {
            innerRes.writeHead(this.config.blockStatus ?? 422, { 'Content-Type': 'application/json' })
            innerRes.end(JSON.stringify({ error: 'sensitive data detected', type: findings[0]!.type }))
            emitEvent({
              stage: 'dlp',
              score: 100,
              similarity: 0,
              target: hostname,
              method,
              path: dlpPath,
              payload_preview: typeSummary,
              payload_full: typeSummary,
              action: 'blocked',
              kind: 'dlp',
              dlpType: findings[0]!.type,
              dlpLocations,
            })
            return
          }

          if (mode === 'redact') {
            const redacted = this.dlp.redact(body, findings)
            bodyBuf = Buffer.from(redacted, 'utf-8')
            body = redacted
          }

          // 'redact' and 'audit' both emit a warn event and continue.
          emitEvent({
            stage: 'dlp',
            score: 100,
            similarity: 0,
            target: hostname,
            method,
            path: dlpPath,
            payload_preview: typeSummary,
            payload_full: typeSummary,
            action: 'warned',
            kind: 'dlp',
            dlpType: findings[0]!.type,
            dlpLocations,
          })
        }
      }

      // Stage 0.5 — Behavioral loop detection. Only LLM JSON requests (those
      // with a registered parser) are tracked, mirroring DLP scoping. An
      // agent stuck resending the identical body trips the circuit breaker.
      // The record is withdrawn again below if the upstream rejects the call,
      // so an SDK retrying a 429/5xx/529 is never mistaken for a loop.
      const loopTracked = this.config.dos.enabled && this.config.dos.loopDetectionEnabled && getParser(dlpPath) !== null
      if (loopTracked) {
        if (this.loop.isLooping(body)) {
          innerRes.writeHead(429, { 'Content-Type': 'application/json' })
          innerRes.end(JSON.stringify({ error: 'Agent Loop Detected' }))
          emitEvent({
            stage: 'dos',
            score: 100,
            similarity: 0,
            target: hostname,
            method,
            path: dlpPath,
            payload_preview: body.slice(0, 120),
            payload_full: body,
            action: 'blocked',
            kind: 'dos',
            dosReason: 'Agent Loop Detected',
          })
          return
        }
        this.loop.record(body)
      }

      // Stage 0.9 — Visibility for unrecognized LLM endpoints. We only MITM
      // target hosts, so a POST with a JSON body that no parser recognizes is an
      // LLM-looking request the injection pipeline silently passes — e.g. a
      // newer/agentic endpoint (Google Antigravity / Cloud Code Assist, a Vertex
      // path variant). Surface it as a non-blocking warn so it appears in Live
      // Traffic and someone can add a parser, instead of it vanishing.
      if (getParser(dlpPath) === null && method === 'POST' && looksLikeJsonBody(body) && !isKnownNonLlmEndpoint(dlpPath) && !tokenCount) {
        emitEvent({
          stage: 'none',
          score: 0,
          similarity: 0,
          target: hostname,
          method,
          path: dlpPath,
          // Path is the actionable signal; the body is unparsed and has not been
          // DLP-scanned, so don't dump it (it may carry secrets).
          payload_preview: `Unrecognized LLM endpoint — body not inspected: ${method} ${dlpPath}`,
          payload_full: `${method} ${dlpPath}`,
          action: 'warned',
          kind: 'unparsed',
        })
      }

      // Task C2 — explicit failMode. Pipeline.run() itself throwing (a bug in a
      // parser/normalizer/stage, NOT a detected injection) used to propagate
      // uncaught out of handleRequest to the per-connection catch in
      // handleConnect/startSinkhole, which 502'd the request without
      // forwarding it — an implicit deny-on-error. `failMode` makes that
      // choice explicit and configurable: 'closed' (default, matches the old
      // behavior) blocks with the standard refusal (blockStatus, 422 by default); 'open' forwards the
      // request upstream unscanned and only emits an audit event.
      let result: PipelineResult
      // Set by the pipeline's per-run event hook below; quoted back to the
      // client when this scan blocks so the block is traceable to one record.
      let scanEventId = 'unknown'
      // Task C4 — timed at this call boundary (non-invasive: Pipeline.run()
      // itself is untouched) to feed llmfw_requests_total{surface="proxy"} +
      // the overall llmfw_scan_duration_seconds histogram.
      const scanStart = Date.now()
      try {
        // inspect(): a blocked tool result is withheld from the body rather
        // than refusing the request (detection.surfaces.tool_result.onBlock).
        const inspectMeta = {
          target: hostname,
          method: innerReq.method ?? 'GET',
          path: innerReq.url ?? '/',
          sandboxClient: sb.client,
          isSandboxed: sb.sandboxed,
          sandboxConfidence: sb.confidence,
          sessionKey,
          // Quote the exact event this scan stored, so a blocked client can be
          // traced to one dashboard record instead of "whatever was last".
          onEvent: (e: { id: string }) => { scanEventId = e.id },
        }
        let inspected = await this.pipeline.inspect(innerReq.url ?? '/', body, inspectMeta)
        // A module's reference to a tool result detection just withheld leads
        // the model to a notice: restore it and scan again, so the copy is
        // judged on its own surface and path (#708).
        if (inspected.withheld > 0 && moduleCtx && !moduleCtx.dryRun) {
          const restored = this.modules.restoreWithheld(inspected.body, moduleCtx)
          if (restored !== undefined) inspected = { ...(await this.pipeline.inspect(innerReq.url ?? '/', restored, inspectMeta)), withheld: inspected.withheld }
        }
        result = inspected.result
        if (inspected.withheld > 0) {
          body = inspected.body
          bodyBuf = Buffer.from(body, 'utf-8')
        }
        this.metrics?.recordScan('proxy', Date.now() - scanStart)
      } catch (err) {
        this.metrics?.recordScan('proxy', Date.now() - scanStart)
        this.logRequestError('pipeline', hostname, innerReq, err)
        const message = (err as Error)?.message ?? String(err)
        if (this.config.detection.failMode === 'open') {
          emitEvent({
            stage: 'none',
            score: 0,
            similarity: 0,
            target: hostname,
            method,
            path: dlpPath,
            payload_preview: `Detection pipeline error — failing OPEN, forwarding unscanned: ${message}`.slice(0, 220),
            payload_full: (err as Error)?.stack ?? message,
            action: 'warned',
            kind: 'error',
          })
          // Treat as a clean pass and fall through to the same forwarding path
          // a normal 'pass' verdict takes below.
          result = { action: 'pass', stage: 'none', score: 0, similarity: 0 }
        } else {
          innerRes.writeHead(this.config.blockStatus ?? 422, { 'Content-Type': 'application/json' })
          innerRes.end(JSON.stringify({ error: 'detection pipeline error — failing closed', stage: 'error' }))
          emitEvent({
            stage: 'none',
            score: 0,
            similarity: 0,
            target: hostname,
            method,
            path: dlpPath,
            payload_preview: `Detection pipeline error — failing CLOSED, blocked: ${message}`.slice(0, 220),
            payload_full: (err as Error)?.stack ?? message,
            action: 'blocked',
            kind: 'error',
          })
          return
        }
      }

      if (result.action === 'block') {
        innerRes.writeHead(this.config.blockStatus ?? 422, { 'Content-Type': 'application/json' })
        innerRes.end(JSON.stringify(explainBlock({
          eventId: scanEventId,
          result,
          dashboardUrl: this.dashboardUrl(),
        })))
        return
      }

      // Stage 4 - MCP Request Validation. Every response of a recognised LLM
      // endpoint is gated for tool_use invocations in forwardRequest, not only
      // one whose request lists tools: Claude Code 2.1 sends `tools` on a
      // session's first request alone and later ones carry a `thread`, so
      // keying the gate on the request's tools let every command after the
      // first turn through. The gate forwards non-tool events as they arrive.
      let mcpInspectResponse = false
      if (this.config.mcp.enabled && getParser(innerReq.url ?? '/') !== null) {
        mcpInspectResponse = true
        const parser = getParser(innerReq.url ?? '/')!
        // Shared with the gateway (#866). A thread continuation's result
        // arrives without its call (Claude Code through the proxy); the call
        // came in the response before it.
        const checked = checkMcpRequest(parser, body, this.mcp, id => this.pipeline.learnedCall(id)?.name)
        for (const e of checked.events) {
          emitEvent({ ...e, target: hostname, method: innerReq.method ?? 'GET', path: innerReq.url ?? '/' })
        }
        if (checked.refusal !== null) {
          innerRes.writeHead(this.config.blockStatus ?? 422, { 'Content-Type': 'application/json' })
          innerRes.end(JSON.stringify({ error: checked.refusal }))
          return
        }
      }

      // A module may answer the request itself (the response cache), after
      // every gate above has passed it. Otherwise modules that read responses
      // (the usage meter, the cache) see what the client received, captured
      // as forwardRequest writes it.
      const answer = moduleCtx ? this.modules.respond(body, moduleCtx) : undefined
      let bytesReceived: number
      if (answer) {
        for (const ev of answer.events ?? []) this.eventBus.emitModuleEvent(ev)
        // A hit is the provider's answer as stored, usage chunk and tool calls
        // included (#871): drop the chunk as the live path does, and learn the
        // calls, which a thread continuation's results are paired with.
        if (moduleCtx?.stripStreamUsage) stripUsageChunk(innerRes)
        if (isLlmRequest && (this.pipeline.wantsCalls() || mcpInspectResponse)) this.pipeline.learnCalls(answer.response)
        bytesReceived = await this.replayStoredResponse(answer.response, innerReq, innerRes, hostname, mcpInspectResponse)
      } else {
        // Before the tap, so the Usage Meter still sees the usage chunk (#421).
        if (moduleCtx?.stripStreamUsage) stripUsageChunk(innerRes)
        // Detection reads the response's tool calls too, for the results a
        // thread continuation sends without them: trusted paths, a tool's own
        // harness template, and the tool name on an MCP tool-result event.
        const learnCalls = isLlmRequest && (this.pipeline.wantsCalls() || mcpInspectResponse)
        const captured = (moduleCtx && this.modules.wantsResponses()) || learnCalls
          ? tapResponse(innerRes, bodyCap(this.config.proxy.maxBodyBytes))
          : null
        try {
          bytesReceived = await this.forwardRequest(hostname, port, innerReq, bodyBuf, innerRes, isLlmRequest, mcpInspectResponse, moduleHeaders)
        } catch (err) {
          if (loopTracked) this.loop.forget(body)
          throw err
        }
        const response = captured?.()
        if (response && learnCalls) this.pipeline.learnCalls(response)
        if (moduleCtx && response && this.modules.wantsResponses()) this.modules.observeResponse(body, moduleCtx, response)
      }
      if (loopTracked && innerRes.statusCode >= 400) this.loop.forget(body)
      // `body` is the decoded request payload, already DLP-redacted in place when
      // a finding triggered redact mode, so no raw secret is exposed to the UI.
      const bodyTruncated = body.length > TRAFFIC_BODY_CAP
      this.eventBus.emitTraffic({
        service: identifyService(hostname),
        host: hostname,
        bytesSent: bodyBuf.length,
        bytesReceived,
        fromIp: normalizeIp(innerReq.socket.remoteAddress),
        inspected: true,
        method: innerReq.method ?? 'GET',
        path: innerReq.url ?? '/',
        reqHeaders: sanitizeHeaders(innerReq.headers),
        requestBody: bodyTruncated ? body.slice(0, TRAFFIC_BODY_CAP) : body,
        bodyTruncated,
      })

      // Account the INPUT (request) tokens against the budget; forwardRequest
      // additionally accounts the response tokens as they stream back.
      if (this.config.dos.enabled && isLlmRequest) this.quota.addTokens(this.quota.estimateTokens(body))
    }
  }

  // Push streamed SSE text through the MCP gate, forward the (possibly filtered)
  // result to the agent, emit audit events, and return the bytes forwarded.
  private gateSse(gate: SseGate, text: string, res: http.ServerResponse, req: http.IncomingMessage, hostname: string): number {
    const { forward, decisions } = gate.push(text)
    this.reportGateDecisions(decisions, forward, req, hostname)
    if (forward) { res.write(Buffer.from(forward, 'utf8')); return Buffer.byteLength(forward) }
    return 0
  }

  /** Report a stream gate's tool decisions as MCP events. */
  private reportGateDecisions(decisions: ToolDecision[], forward: string, req: http.IncomingMessage, hostname: string): void {
    for (const d of decisions) {
      if (d.action === 'block') {
        const preview = d.reason ? `Blocked tool invocation: ${d.toolName} (${d.reason})` : `Blocked tool invocation: ${d.toolName}`
        this.emitMcp('blocked', preview, forward, req, hostname, d.toolName, d.reason)
      } else if (d.audit) {
        const preview = d.reason ? `Audit: would block ${d.toolName} (${d.reason})` : `Audit: would block ${d.toolName}`
        this.emitMcp('warned', preview, forward, req, hostname, d.toolName, d.reason)
      } else {
        this.emitMcp('passed', `Tool invoked by LLM: ${d.toolName}`, forward, req, hostname, d.toolName)
      }
    }
  }

  private emitMcp(action: 'blocked' | 'warned' | 'passed', preview: string, full: string, req: http.IncomingMessage, hostname: string, toolName?: string, mcpRule?: string): void {
    this.eventBus.emit({
      stage: 'mcp-filter',
      score: action === 'blocked' ? 100 : action === 'warned' ? 50 : 0,
      similarity: 0,
      target: hostname,
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      payload_preview: preview,
      payload_full: full,
      action,
      kind: 'mcp',
      ...(toolName ? { mcpTool: toolName } : {}),
      ...(mcpRule ? { mcpRule } : {}),
    })
  }

  /**
   * Scan decoded response text for data-exfiltration markup (markdown/HTML image
   * & link URLs to exfil sinks, judged by the URL classifier). Emits an event per
   * finding. Returns the neutralized text when blocking is enabled AND the body is
   * still rewritable (buffered, non-streamed); otherwise null (audit / can't strip).
   */
  /** A response repeated the system-prompt canary (#539). */
  private emitCanary(blocked: boolean, req: http.IncomingMessage, hostname: string): void {
    this.eventBus.emit({
      stage: 'response-canary',
      score: 100,
      similarity: 0,
      target: hostname,
      method: req.method ?? 'POST',
      path: req.url ?? '/',
      payload_preview: `${blocked ? 'Cut' : 'Detected'} a response that repeated the system-prompt canary: the model was reciting its system prompt`,
      // The response is not recorded: it holds the system prompt.
      payload_full: '',
      action: blocked ? 'blocked' : 'warned',
      kind: 'response-exfil',
    })
  }

  private runResponseExfilScan(text: string, req: http.IncomingMessage, hostname: string, canNeutralize: boolean): string | null {
    if (!this.config.responseScan?.enabled) return null
    const findings = scanResponseExfil(text, this.isExfilDestination)
    if (!findings.length) return null
    const block = this.gateMode(this.config.responseScan.mode) === 'block' && canNeutralize
    this.emitExfil(findings, block, req, hostname)
    return block ? neutralizeExfil(text, findings) : null
  }

  /**
   * The end-of-stream audit of a forwarded SSE response, which can only
   * report. It reads what the model wrote, assembled across events, so a URL
   * split over two deltas is reported whole; the raw stream held it only in
   * pieces, reported as a fragment cut at the JSON framing (#674). The raw
   * text is still read for anything the assembly drops; a raw finding the
   * assembled text already holds is not reported twice.
   */
  private auditSseExfil(sseText: string, req: http.IncomingMessage, hostname: string): void {
    if (!this.config.responseScan?.enabled) return
    const assembled = sseStreamText(sseText)
    const whole = scanResponseExfil(assembled, this.isExfilDestination)
    const raw = scanResponseExfil(sseText, this.isExfilDestination)
      .filter(f => !assembled.includes(f.url.split('"')[0] ?? f.url))
    if (whole.length || raw.length) this.emitExfil([...whole, ...raw], false, req, hostname)
  }

  private readonly isExfilDestination = (hostname: string, path: string): boolean =>
    this.urlClassifier.classifyDetailed(hostname, path).action === 'block'

  /**
   * The exfil scan of a buffered JSON body: the raw body, then its decoded
   * text fields, which is where markup a serializer escaped (Go's `\u003cimg`)
   * becomes a tag again (#580). Returns the body to forward.
   */
  private runJsonExfilScan(text: string, req: http.IncomingMessage, hostname: string): string {
    if (!this.config.responseScan?.enabled) return text
    const raw = scanResponseExfil(text, this.isExfilDestination)
    const fields = scanJsonTextFields(text, this.isExfilDestination, raw)
    if (!raw.length && !fields.length) return text
    const block = this.gateMode(this.config.responseScan.mode) === 'block'
    this.emitExfil([...raw, ...fields], block, req, hostname)
    if (!block) return text
    return neutralizeJsonExfil(text, this.isExfilDestination, raw)
  }

  private emitExfil(findings: readonly ExfilFinding[], block: boolean, req: http.IncomingMessage, hostname: string): void {
    for (const f of findings) {
      this.eventBus.emit({
        stage: 'response-exfil',
        score: 100,
        similarity: 0,
        target: hostname,
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        payload_preview: `${block ? 'Blocked' : 'Detected'} response exfil (${f.kind}): ${f.url.slice(0, 160)}`,
        payload_full: f.url,
        action: block ? 'blocked' : 'warned',
        kind: 'response-exfil',
        exfilUrl: f.url,
      })
    }
  }

  /**
   * Response-harm scan, two layers over the decoded response text:
   *
   * 1. Regex harmful-compliance co-occurrence (detectHarmfulCompliance) —
   *    audit-only defense-in-depth, exactly as before: flags a harmful HOW-TO
   *    the model produced because a jailbreak slipped past input detection.
   *    Always warns, never blocks, independent of responseScan.mode.
   * 2. Opt-in trained output-moderation classifier (Task B5, Option D — see
   *    outputClassifier.ts). A verdict at/above the configured threshold
   *    respects responseScan.mode: 'audit' emits a warn event; 'block' emits a
   *    blocked event and — when `canBlock` (buffered JSON, bytes not yet sent)
   *    — tells the caller to withhold the response. Streamed SSE text is
   *    already forwarded by the time it is scored, so it degrades to audit.
   *
   * Returns true when the caller must BLOCK the response (classifier layer,
   * block mode, blockable body only).
   */
  private async runResponseHarmScan(text: string, req: http.IncomingMessage, hostname: string, canBlock: boolean): Promise<boolean> {
    if (!this.config.responseScan?.enabled) return false

    if (this.config.responseScan.harmfulCompliance !== false) {
      const finding = detectHarmfulCompliance(text)
      if (finding) {
        this.eventBus.emit({
          stage: 'none',
          score: 0,
          similarity: 0,
          target: hostname,
          method: req.method ?? 'GET',
          path: req.url ?? '/',
          payload_preview: `Possible harmful compliance in response (${finding.term}): ${finding.snippet.slice(0, 120)}`,
          payload_full: finding.snippet,
          action: 'warned',
          kind: 'response-harm',
        })
      }
    }

    if (this.config.responseScan.classifier?.enabled) {
      // classify() applies responseScan.classifier.blockThreshold itself and
      // returns null when the stage is unavailable (model failed to load), so
      // the proxy degrades gracefully to the regex layer above.
      const verdict = await this.outputClassifier.classify(text)
      if (verdict?.flagged) {
        const block = this.gateMode(this.config.responseScan.mode) === 'block' && canBlock
        this.eventBus.emit({
          stage: 'none',
          score: Math.round(verdict.score * 100),
          similarity: 0,
          target: hostname,
          method: req.method ?? 'GET',
          path: req.url ?? '/',
          payload_preview: `${block ? 'Blocked' : 'Flagged'} response by output classifier (${(verdict.score * 100).toFixed(1)}%): ${text.slice(0, 120).replace(/\s+/g, ' ').trim()}`,
          payload_full: text.slice(0, 2000),
          action: block ? 'blocked' : 'warned',
          kind: 'response-harm',
        })
        return block
      }
    }
    return false
  }

  /**
   * Task C1 — outbound tool-call argument exfiltration guard. Scans every
   * tool_use/tool_call/functionCall the model's response carries for secrets
   * (existing DLP pattern engine, this.dlp) and exfil-sink URLs (existing
   * UrlClassifier, this.urlClassifier) in its serialized ARGUMENTS. This
   * closes a vector the request-side scans never see: a model handing a tool
   * a secret/PII value, or an attacker-controlled exfil URL, that only
   * appears in its own OUTPUT. Buffered JSON can be withheld in block mode
   * (bytes not yet sent); flushed SSE text has already reached the agent, so
   * it always degrades to audit — same rule as runResponseHarmScan's
   * classifier layer. Returns true when the caller must BLOCK the response.
   */
  /**
   * A gate's mode as it applies now: `audit` whenever the deployment observes
   * (#860). `applyObserveMode` relaxes every mode at start and on reload, but
   * `config.enforcement` is the switch, so a gate reads it on every request
   * rather than trusting each mode to have been rewritten.
   */
  private gateMode<M extends string>(mode: M | undefined): M | 'audit' | undefined {
    return this.config.enforcement === 'observe' ? 'audit' : mode
  }

  private runToolUseScan(calls: ScannedToolCall[], req: http.IncomingMessage, hostname: string, canBlock: boolean): boolean {
    if (!this.config.responseScan?.enabled) return false
    if (calls.length === 0) return false
    const cfg = this.config.responseScan.toolUse
    if (cfg?.enabled === false) return false

    // Memory WRITES are gated before the exfil scan, because this is the only
    // point at which the firewall can stop a poisoned memory from becoming
    // persistent state it will otherwise re-inspect on every future recall.
    // Blocking one write prevents an unbounded number of replays.
    let memoryBlock = false
    if (this.config.memoryPoisoning?.enabled) {
      const memFindings = scanToolCallsForMemoryPoisoning(calls)
      const memBlockMode = this.gateMode(this.config.memoryPoisoning.mode) === 'block' && canBlock
      for (const f of memFindings) {
        this.eventBus.emit({
          stage: 'memory-poisoning',
          score: 100,
          similarity: 0,
          target: hostname,
          method: req.method ?? 'GET',
          path: req.url ?? '/',
          payload_preview: `${memBlockMode ? 'Blocked' : 'Flagged'} memory write '${f.toolName}' (${f.kind}): ${f.snippet}`.slice(0, 220),
          payload_full: serializeToolArgs(f.args).slice(0, 2000),
          action: memBlockMode ? 'blocked' : 'warned',
          kind: 'memory-poisoning',
          mcpTool: f.toolName,
        })
      }
      if (memFindings.length > 0 && memBlockMode) memoryBlock = true
    }

    const findings = scanToolCallsForExfil(calls, this.dlp, (h, p) => this.urlClassifier.classifyDetailed(h, p).action === 'block')
    if (findings.length === 0) return memoryBlock

    const block = this.gateMode(cfg?.mode ?? 'audit') === 'block' && canBlock
    for (const f of findings) {
      const parts: string[] = []
      if (f.dlpFindings.length) parts.push(`secrets: ${[...new Set(f.dlpFindings.map(d => d.label))].join(', ')}`)
      if (f.urlFindings.length) parts.push(`exfil URL: ${f.urlFindings.map(u => u.url).join(', ')}`)
      this.eventBus.emit({
        stage: 'none',
        score: 100,
        similarity: 0,
        target: hostname,
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        payload_preview: `${block ? 'Blocked' : 'Flagged'} tool call '${f.toolName}' args (${parts.join('; ')})`.slice(0, 220),
        payload_full: serializeToolArgs(f.args).slice(0, 2000),
        action: block ? 'blocked' : 'warned',
        kind: 'tool-use-exfil',
        mcpTool: f.toolName,
        ...(f.dlpFindings[0] ? { dlpType: f.dlpFindings[0].type } : {}),
        ...(f.urlFindings[0] ? { exfilUrl: f.urlFindings[0].url } : {}),
      })
    }
    return block || memoryBlock
  }

  /**
   * A WebSocket handshake on an intercepted host. The OpenAI Realtime API
   * (`/v1/realtime`, #270) and Gemini Live (`BidiGenerateContent`, #344)
   * are relayed with their client messages inspected (see relayRealtimeSession);
   * any other WebSocket path is refused with 501 rather than tunnelled
   * unscanned, which is what destroying the socket used to amount to without
   * saying why. The Responses API gets 426 instead, so Codex CLI falls back
   * to HTTP at once (#566).
   */
  private async handleUpgrade(hostname: string, port: number, req: http.IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    const path = req.url ?? '/'
    client.on('error', () => client.destroy())
    const protocol = realtimeProtocolFor(path)
    if (!protocol) {
      const refusal = wsRefusal(path)
      const body = JSON.stringify({ error: 'websocket not inspectable', detail: refusal.detail })
      client.end(`HTTP/1.1 ${refusal.status} ${refusal.reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`)
      return
    }

    // The checks an HTTP request on this host passes first (#866): an upgrade
    // skipped them. Rate and session budget count a session as one request.
    const refuseUpgrade = (status: number, reason: string, body: Record<string, unknown>, extra = ''): void => {
      const text = JSON.stringify(body)
      client.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n${extra}Connection: close\r\n\r\n${text}`)
    }
    if (this.config.dos.enabled) {
      const q = this.quota.checkRpm()
      const why = !q.allowed ? 'rate limit exceeded' : this.quota.sessionExceeded() ? 'session token budget exceeded' : null
      if (why !== null) {
        this.eventBus.emit({
          stage: 'dos', score: 100, similarity: 0, target: hostname, method: 'WS', path,
          payload_preview: why, payload_full: why, action: 'blocked', kind: 'dos', dosReason: why,
        })
        refuseUpgrade(429, 'Too Many Requests', { error: why }, q.allowed ? '' : `Retry-After: ${q.retryAfterSec}\r\n`)
        return
      }
    }
    if (this.config.proxy.urlFilter.enabled) {
      const verdict = this.urlClassifier.classifyPath(path)
      if (verdict.action === 'block') {
        const observing = this.config.enforcement === 'observe'
        this.eventBus.emit({
          stage: 'url-filter', score: 100, similarity: 0, target: hostname, method: 'WS', path,
          payload_preview: path.slice(0, 120), payload_full: path, action: 'blocked', kind: 'url', urlBlockReason: verdict.reason,
          ...(observing ? { enforced: false } : {}),
        })
        if (!observing) {
          refuseUpgrade(this.config.blockStatus ?? 422, 'Unprocessable Entity', { error: 'url blocked', reason: verdict.reason })
          return
        }
      }
    }

    let upstream: tls.TLSSocket
    try {
      const ip = await this.resolver.resolve(hostname)
      upstream = tls.connect({ host: ip, port, servername: sniName(hostname) })
    } catch (err) {
      log.warn(`${protocol.label} upstream connect failed for ${hostname}: ${(err as Error).message}`)
      client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    const lines = [`GET ${path} HTTP/1.1`, `host: ${hostname}`]
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined && !WS_SKIPPED_HEADERS.has(k)) lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
    }
    relayRealtimeSession(
      { config: this.config, pipeline: this.pipeline, dlp: this.dlp, eventBus: this.eventBus, dashboardUrl: () => this.dashboardUrl() },
      { protocol, target: hostname, path, sessionKey: normalizeIp(req.socket.remoteAddress) },
      { client, head, upstream, readyEvent: 'secureConnect', requestHead: lines.join('\r\n') + '\r\n\r\n' },
    )
  }

  // One-line, context-rich console output for failed requests. Expected
  // operational conditions (upstream idle timeouts) log as a concise warning;
  // genuinely unexpected errors keep their stack so they stay debuggable.
  private logRequestError(scope: string, hostname: string, req: http.IncomingMessage, err: unknown): void {
    const where = `${req.method ?? 'GET'} ${hostname}${req.url ?? '/'}`
    if (err instanceof UpstreamTimeoutError) {
      log.warn(`${err.message} (${where}). The provider sent no data within the idle window; raise proxy.upstreamTimeoutMs if long non-streaming completions are expected.`, { scope })
      return
    }
    if (err instanceof UpstreamClosedError) {
      log.warn(`${err.message} (${where}).`, { scope })
      return
    }
    const e = err as Error
    log.error(`request error (${where}): ${e?.message ?? String(err)}`, { scope })
    if (e?.stack) log.error(e.stack)
  }

  // `extraHeaders`: request headers a module asked for (lower-case names),
  // each replacing the client's.
  private async forwardRequest(hostname: string, port: number, req: http.IncomingMessage, body: Buffer, res: http.ServerResponse, isLlmRequest: boolean = true, mcpInspect: boolean = false, extraHeaders?: Record<string, string>, passThrough: boolean = false): Promise<number> {
    // #539: the system-prompt canary goes in after detection has passed the
    // request, and only when there is a system prompt to leak.
    let canary: string | null = null
    // Not while observing (#860): observation forwards the request as sent.
    if (isLlmRequest && !passThrough && this.config.responseScan?.canary?.enabled && this.config.enforcement !== 'observe') {
      const token = canaryToken(getLlmFwDir())
      const injected = injectCanary(req.url ?? '/', body.toString('utf8'), token)
      if (injected !== null) { body = Buffer.from(injected, 'utf8'); canary = token }
    }
    const ip = await this.resolver.resolve(hostname)
    // #670: with upstreamKeepAlive on, the request goes on an idle connection
    // to the same host when one is pooled. One the provider closed just as it
    // was taken fails before a byte of the answer arrives; the request then
    // goes once more, on a new connection.
    const poolKey = this.config.proxy.upstreamKeepAlive === true ? `${hostname}:${port}:${ip}` : null
    const pooled = poolKey === null ? null : this.upstreamPool.take(poolKey)
    const exchange = (socket: tls.TLSSocket | null): Promise<number> =>
      this.exchange(hostname, port, ip, req, body, res, isLlmRequest, mcpInspect, extraHeaders, passThrough, canary, poolKey, socket)
    try {
      return await exchange(pooled)
    } catch (err) {
      if (pooled !== null && err instanceof StaleUpstreamError) return exchange(null)
      // An address that would not take the connection: the next request for
      // this host goes to its next address (#866).
      if (CONNECT_FAILURES.has((err as NodeJS.ErrnoException)?.code ?? '')) this.resolver.markFailed(hostname, ip)
      throw err
    }
  }

  /**
   * One request and its response on one upstream connection: `pooled` when
   * it is a kept connection, else a new one. With `poolKey` set the request
   * asks for keep-alive, and a response read to the end of its framing with
   * nothing after it hands the connection to the pool (#670).
   */
  private exchange(hostname: string, port: number, ip: string, req: http.IncomingMessage, body: Buffer, res: http.ServerResponse, isLlmRequest: boolean, mcpInspect: boolean, extraHeaders: Record<string, string> | undefined, passThrough: boolean, canary: string | null, poolKey: string | null, pooled: tls.TLSSocket | null): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const startedAt = Date.now()
      const writeRequest = (): void => {
        upstream.write(req.method + ' ' + (req.url ?? '/') + ' HTTP/1.1\r\n')
        const headers = { ...req.headers, ...extraHeaders, host: hostname }
        for (const [k, v] of Object.entries(headers)) {
          if (v && !HOP_BY_HOP.has(k.toLowerCase())) upstream.write(k + ': ' + (Array.isArray(v) ? v.join(', ') : v) + '\r\n')
        }
        // A GET or HEAD without a body carries no Content-Length (#868), as the
        // gateway sends it; any other method says its length, 0 included.
        if (body.length > 0 || !BODYLESS_METHODS.has(req.method ?? '')) upstream.write('Content-Length: ' + body.length + '\r\n')
        upstream.write('Accept-Encoding: identity\r\n')
        upstream.write(poolKey === null ? 'Connection: close\r\n' : 'Connection: keep-alive\r\n')
        upstream.write('\r\n')
        if (body.length) upstream.write(body)
      }
      // One context for every upstream connection, verifying against the same
      // default CA store a context per connection would load.
      this.upstreamContext ??= tls.createSecureContext()
      // Resumes the host's last TLS session when it has one (#670).
      const upstream = pooled ?? this.tlsSessions.connect({ host: ip, port, servername: hostname, secureContext: this.upstreamContext }, writeRequest)
      if (pooled) writeRequest()
      // Set once the connection went to the pool or was closed after a whole
      // response: nothing that happens to it after that is this request's.
      let released = false
      // A kept connection that failed before any byte of the answer: the
      // provider closed it while idle, and the request can go again.
      const staleBeforeAnswer = (): boolean => pooled !== null && !headersDone && rawHeaders === ''

      // Idle timeout: fires when the upstream socket sees no I/O for the
      // configured window. Note this is an *inactivity* timer — for
      // non-streaming completions the provider holds the connection silent
      // until the whole body is generated, so a long generation legitimately
      // looks idle. We report how long we actually waited and whether the
      // response had started so the cause is obvious in the console.
      const onTimeout = (): void => {
        const waited = Date.now() - startedAt
        upstream.destroy()
        reject(new UpstreamTimeoutError(hostname, port, waited, this.config.proxy.upstreamTimeoutMs,
          headersDone ? 'mid-response stall' : 'awaiting response headers'))
      }
      upstream.setTimeout(this.config.proxy.upstreamTimeoutMs)
      upstream.on('timeout', onTimeout)
      // Disarm the idle timer and surface the error once. Without clearing the
      // timer on settle, a socket lingering idle after a completed response
      // could fire a spurious "upstream timeout" against an already-resolved
      // request.
      const onError = (err: Error): void => {
        upstream.setTimeout(0)
        reject(staleBeforeAnswer() ? new StaleUpstreamError(hostname, port) : err)
      }
      upstream.on('error', onError)
      // Neither an end nor an error: nothing else would ever settle this request.
      let upstreamEnded = false
      const onClose = (): void => {
        if (upstreamEnded) return
        reject(staleBeforeAnswer() ? new StaleUpstreamError(hostname, port) : new UpstreamClosedError(hostname, port, 'without ending its response'))
      }
      upstream.on('close', onClose)
      // The client went away. Nothing can read the rest, and the provider bills
      // for every token it goes on generating.
      const onClientClose = (): void => {
        if (released) return
        upstream.destroy()
        resolve(respBodyBytes)
      }
      res.once('close', onClientClose)

      // Parse and stream the response. Any LLM response may carry tool_use
      // invocations, whether or not its request listed tools — inspect them BEFORE the bytes
      // reach the agent (see DESIGN-mcp-response.md): non-streaming JSON is
      // buffered and rewritten tool-free; streaming SSE is gated per tool block.
      // Everything else streams straight through untouched.
      // Inspected modes (MCP tool rewrite + response-exfil scan) need the
      // DECODED, DECOMPRESSED payload. JSON: buffer raw bytes, decompress+inspect
      // at end. SSE: gate/forward live, scan the accumulated text at flush.
      // Everything else streams through untouched.
      const parser = getParser(req.url ?? '/')
      const mcpActive = !!(this.config.mcp.enabled && mcpInspect && parser)
      const responseScanActive = this.config.responseScan?.enabled === true
      const wantInspect = !passThrough && (mcpActive || responseScanActive || canary !== null)
      const watch = canary !== null ? new CanaryWatch(canary) : null
      const canaryBlocks = this.gateMode(this.config.responseScan?.canary?.mode) === 'block'
      // Set once the canary cut the stream: later upstream bytes are dropped.
      let cut = false
      const maxResp = bodyCap(this.config.proxy.maxBodyBytes)

      let headersDone = false
      let rawHeaders = ''
      let respBodyBytes = 0
      // Body bytes as they came off the wire, framing included, to hold against
      // the Content-Length.
      let wireBodyBytes = 0
      // 'raw-stream' is the fail-open passthrough after an oversized inspected body.
      // 'sniff' waits for the first body bytes of an untyped response.
      let mode: 'passthrough' | 'json' | 'sse' | 'raw-stream' | 'sniff' | 'eventstream' = 'passthrough'
      // Bedrock's binary event stream, read by its MCP gate (#882), and as
      // the Anthropic SSE text it stands for by the response scans (#906).
      let binGate: BinaryGate | null = null
      let esReader: EventStreamReader | null = null
      let sniffBuf: Buffer = Buffer.alloc(0)
      let status = 200
      const respHeaders: Record<string, string | string[]> = {}
      // One header's value as text; only Set-Cookie is ever a list.
      const hdr = (name: string): string => {
        const v = respHeaders[name]
        return Array.isArray(v) ? v.join(', ') : v ?? ''
      }
      let cenc = ''
      const jsonChunks: Buffer[] = []
      let jsonRawLen = 0
      let sseText = ''
      let gate: SseGate | null = null
      // #551: block mode holds a streamed line that opens markup until it is
      // complete and scanned; see streamExfil.ts.
      let hold: ExfilStreamHold | null = null
      // The same hold over Bedrock event-stream frames (#948): whole frames
      // are held while their text opens markup, then forwarded or cut.
      let frameHold: ExfilStreamHold | null = null
      let heldFrames: Buffer[] = []
      // A newline-delimited JSON stream (Cohere v1, #881), read by its MCP gate only.
      let lineStream = false
      let dechunker: ChunkedDecoder | null = null
      const decoder = new StringDecoder('utf8')

      // Inspected modes forward decompressed plaintext, so drop framing AND
      // content-encoding (else the client would try to gunzip plaintext).
      const inspectedHeaders = (): Record<string, string | string[]> => {
        const h = { ...respHeaders }
        delete h['content-length']; delete h['transfer-encoding']; delete h['content-encoding']
        return h
      }
      // Fail-open passthrough of still-encoded bytes: drop framing but KEEP
      // content-encoding so the client decodes them itself.
      const failoverHeaders = (): Record<string, string | string[]> => {
        const h = { ...respHeaders }
        delete h['content-length']; delete h['transfer-encoding']
        return h
      }
      // Nothing of the event that completed a canary token or an exfil URL is
      // written. The stream ends with the provider's error event saying why
      // (#573), so the client reports it rather than retrying a lost
      // connection; only when what was forwarded stopped mid-event, or the
      // protocol has no such event, is the connection reset instead.
      let atEventBoundary = true
      const cutStream = (message: string) => {
        cut = true
        upstream.destroy()
        // An event stream is only ever forwarded in whole frames, so it ends
        // on a frame boundary with an exception frame its SDK reports (#906).
        const ending = mode === 'eventstream' ? eventStreamException(message) : atEventBoundary ? streamErrorEvent(req.url ?? '/', message) : null
        if (ending) { res.end(ending); respBodyBytes += Buffer.byteLength(ending) } else res.destroy()
        resolve(respBodyBytes)
      }
      const EXFIL_CUT = 'llm-fw cut this response: it carried a URL to an exfil destination (responseScan block mode)'
      // Forward decoded SSE text: through the MCP gate when active, else verbatim.
      const forwardSse = (text: string) => {
        if (!text) return
        atEventBoundary = /\n\r?\n$/.test(text)
        if (gate) respBodyBytes += this.gateSse(gate, text, res, req, hostname)
        else { res.write(Buffer.from(text, 'utf8')); respBodyBytes += Buffer.byteLength(text) }
      }
      // SSE: accumulate decoded text for the end-of-stream scans, then forward
      // what the exfil hold releases.
      const feedSse = (text: string) => {
        if (cut) return
        if (watch?.push(text)) {
          this.emitCanary(canaryBlocks, req, hostname)
          if (canaryBlocks) { cutStream(CANARY_CUT); return }
        }
        if (sseText.length < maxResp) sseText += text
        const out = hold ? hold.push(text) : text
        if (out === null) { cutStream(EXFIL_CUT); return }
        forwardSse(out)
      }

      // Bedrock event-stream bytes, binary throughout (#882). Each frame is
      // read first as the SSE text it stands for: kept for the end-of-stream
      // scans, and watched for the canary, which cuts before the frame that
      // completes it is forwarded (#906). Then the MCP gate decides what is
      // forwarded, or, without it, every whole frame read so far goes out.
      // Bytes the exfil frame hold releases go out; while it holds, they wait.
      const writeFrames = (b: Buffer) => {
        if (!b.length) return
        if (heldOpen) { heldFrames.push(b); return }
        const out = heldFrames.length ? Buffer.concat([...heldFrames, b]) : b
        heldFrames = []
        res.write(out)
        respBodyBytes += out.length
      }
      let heldOpen = false
      const feedFrames = (bytes: Buffer) => {
        if (cut || !esReader || !bytes.length) return
        const read = esReader.push(bytes)
        // Without the MCP gate, each frame is forwarded or held on its own.
        const direct: Buffer[] = []
        for (let i = 0; i < read.frames.length; i++) {
          const text = read.sse[i]!
          if (text && sseText.length < maxResp) sseText += text
          if (text && watch?.push(text)) {
            this.emitCanary(canaryBlocks, req, hostname)
            if (canaryBlocks) {
              // The frames before this one go out, unless the MCP gate decides
              // what is forwarded or the exfil hold is holding: then not.
              if (!binGate && !heldOpen) for (const raw of direct) { res.write(raw); respBodyBytes += raw.length }
              cutStream(CANARY_CUT)
              return
            }
          }
          if (frameHold) {
            const d = frameHold.feed(text ? sseEventText(text, RENDERED_KEYS) ?? '' : '')
            if (d === 'cut') {
              // Nothing held, nor this frame, goes out; what was released did.
              if (!binGate) for (const raw of direct) { res.write(raw); respBodyBytes += raw.length }
              heldFrames = []
              cutStream(EXFIL_CUT)
              return
            }
            if (!binGate) {
              if (d === 'hold') {
                for (const raw of direct) { res.write(raw); respBodyBytes += raw.length }
                direct.length = 0
                if (!heldOpen) heldOpen = true
                heldFrames.push(read.frames[i]!.raw)
              } else if (heldOpen) {
                heldFrames.push(read.frames[i]!.raw)
                heldOpen = false
                const out = Buffer.concat(heldFrames)
                heldFrames = []
                res.write(out)
                respBodyBytes += out.length
              } else {
                direct.push(read.frames[i]!.raw)
              }
              continue
            }
            heldOpen = d === 'hold'
          } else if (!binGate) {
            direct.push(read.frames[i]!.raw)
          }
        }
        if (binGate) {
          // The gate reads the same bytes and reports a frame it cannot read.
          // Under the exfil hold, what it releases waits while markup is open.
          const { forward, decisions } = binGate.push(bytes)
          this.reportGateDecisions(decisions, '', req, hostname)
          writeFrames(forward)
          return
        }
        const forward = direct.length === 1 ? direct[0]! : Buffer.concat(direct)
        if (forward.length) { res.write(forward); respBodyBytes += forward.length }
        // A frame that cannot be read cannot be scanned, nor read by the
        // client's SDK: what is past it is not forwarded.
        if (read.error) {
          log.warn(`unreadable Bedrock event stream from ${hostname}${urlForLog(req.url)}: ${read.error}`)
          cutStream(`llm-fw cut this response: the event stream could not be read (${read.error})`)
        }
      }

      // Start writing the body in the chosen mode, from its first decoded bytes.
      const begin = (initial: Buffer) => {
        if (mode === 'sse') {
          gate = mcpActive ? createSseGate(parser!, this.mcp, req.url ?? '') : null
          if (responseScanActive && this.gateMode(this.config.responseScan?.mode) === 'block' && !lineStream) {
            hold = new ExfilStreamHold(text => this.runResponseExfilScan(text, req, hostname, true) !== null)
          }
          res.writeHead(status, inspectedHeaders())
          feedSse(decoder.write(initial))
        } else if (mode === 'json') {
          if (initial.length) { jsonChunks.push(initial); jsonRawLen += initial.length }
        } else if (mode === 'eventstream') {
          if (responseScanActive && this.gateMode(this.config.responseScan?.mode) === 'block') {
            frameHold = new ExfilStreamHold(text => this.runResponseExfilScan(text, req, hostname, true) !== null)
          }
          res.writeHead(status, inspectedHeaders())
          feedFrames(initial)
        } else {
          // Passthrough. Keep content-encoding (failoverHeaders) when we had to
          // dechunk; else forward bytes + original headers verbatim. Binary-safe
          // (no utf-8 round-trip) so file/image payloads survive.
          res.writeHead(status, dechunker ? failoverHeaders() : respHeaders)
          if (initial.length) { res.write(initial); respBodyBytes += initial.length }
        }
      }
      // An untyped body: SSE when it opens with an SSE field, JSON when with
      // `{` or `[`, else passthrough. Waits past leading whitespace, up to 256 bytes.
      const sniff = (more: Buffer) => {
        sniffBuf = sniffBuf.length ? Buffer.concat([sniffBuf, more]) : more
        const head = sniffBuf.subarray(0, 256).toString('latin1').trimStart()
        if (head === '' && sniffBuf.length < 256) return
        mode = /^(?:event|data|id|retry)?:/.test(head) ? 'sse' : /^[{[]/.test(head) ? 'json' : 'passthrough'
        const initial = sniffBuf
        sniffBuf = Buffer.alloc(0)
        begin(initial)
      }

      let statusLine = ''
      let upstreamConnection = ''
      // A throw in a socket's 'data' listener leaves the event loop and ends the
      // process (a malformed status line made writeHead throw, #855): fail
      // this request, and only this one.
      const onData = (chunk: Buffer): void => {
        try {
          readData(chunk)
        } catch (err) {
          upstream.destroy()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
      const readData = (chunk: Buffer): void => {
        if (headersDone) wireBodyBytes += chunk.length
        if (!headersDone) {
          rawHeaders += chunk.toString('binary')
          const head = parseResponseHead(rawHeaders)
          if (head === null) return
          headersDone = true
          const bodyStart = Buffer.from(rawHeaders.slice(head.bodyStart), 'binary')
          wireBodyBytes = bodyStart.length
          statusLine = head.statusLine
          status = head.status
          Object.assign(respHeaders, head.headers)
          // Connection and Keep-Alive are hop-by-hop: under keep-alive they
          // describe the proxy's connection to the provider (#670). The client
          // is told to close, as it always was when the provider was asked to.
          upstreamConnection = hdr('connection')
          if (poolKey !== null) {
            delete respHeaders['keep-alive']
            respHeaders['connection'] = 'close'
          }
          cenc = hdr('content-encoding').toLowerCase().trim()
          const compressed = cenc !== '' && cenc !== 'identity'

          const ctype = hdr('content-type').toLowerCase()
          // #882: Bedrock's converse-stream and invoke-with-response-stream
          // answer in binary frames, which went through unread.
          const esKind = wantInspect && !compressed && ctype.includes('application/vnd.amazon.eventstream') ? eventStreamKind(req.url ?? '') : null
          if (wantInspect && ctype.includes('text/event-stream')) {
            // Streaming decompression is unsupported — a compressed SSE stream
            // falls back to untouched passthrough rather than risk corruption.
            mode = compressed ? 'passthrough' : 'sse'
          } else if (wantInspect && ctype.includes('application/json')) {
            mode = 'json'
          } else if (esKind) {
            binGate = mcpActive ? createEventStreamGate(req.url ?? '', this.mcp) : null
            esReader = new EventStreamReader(esKind)
            mode = 'eventstream'
          } else if (wantInspect && !compressed && parser instanceof CohereParser && /stream\+json|ndjson/.test(ctype)) {
            // #881: Cohere v1 streams newline-delimited JSON, which went
            // through as passthrough, unread. Its gate (createSseGate) reads
            // lines; the SSE-only readers below are not used on it.
            mode = 'sse'
            lineStream = true
          } else if (wantInspect && ctype === '' && !compressed && parser) {
            // ChatGPT's /backend-api/codex/responses streams with no
            // Content-Type, which left every Codex response unread: no MCP
            // gate, no response scan. An LLM endpoint's untyped body is
            // classified by its first bytes instead.
            mode = 'sniff'
          }

          // Decode chunked framing so we can re-frame once (and, for JSON,
          // decompress the assembled body at end).
          if (hdr('transfer-encoding').toLowerCase().includes('chunked')) {
            dechunker = new ChunkedDecoder()
          }
          const dechunk = (raw: Buffer): Buffer => dechunker ? dechunker.push(raw) : raw

          if (mode === 'sniff') sniff(dechunk(bodyStart))
          else begin(dechunk(bodyStart))
        } else if (mode === 'sniff') {
          sniff(dechunker ? dechunker.push(chunk) : chunk)
        } else if (mode === 'sse') {
          feedSse(decoder.write(dechunker ? dechunker.push(chunk) : chunk))
        } else if (mode === 'eventstream') {
          feedFrames(dechunker ? dechunker.push(chunk) : chunk)
        } else if (mode === 'json') {
          const b = dechunker ? dechunker.push(chunk) : chunk
          if (b.length) { jsonChunks.push(b); jsonRawLen += b.length }
          if (jsonRawLen > maxResp) {
            // Oversized — fail open: forward the still-(maybe-)encoded bytes
            // verbatim and stop inspecting.
            this.emitMcp('passed', `Response too large to inspect (${jsonRawLen}B)`, '', req, hostname)
            res.writeHead(status, failoverHeaders())
            const buffered = Buffer.concat(jsonChunks)
            if (buffered.length) { res.write(buffered); respBodyBytes += buffered.length }
            jsonChunks.length = 0
            mode = 'raw-stream'
          }
        } else {
          const out = dechunker ? dechunker.push(chunk) : chunk
          if (out.length) { res.write(out); respBodyBytes += out.length }
        }
        // Finished at the end of its framing whether or not the connection is
        // kept (#920): with keep-alive off, a provider that kept the connection
        // open after a complete answer held the client to the idle timeout and
        // then 502. releaseKept closes a connection it does not pool.
        if (!released && !cut && messageRead()) releaseKept()
      }
      upstream.on('data', onData)
      // What the connection ending means, when it cannot be the response's end.
      const truncation = (): string | null => {
        if (!headersDone) return 'before answering'
        if (req.method === 'HEAD' || status === 204 || status === 304) return null
        if (dechunker) return dechunker.finished ? null : 'before the last chunk'
        const declared = Number(hdr('content-length'))
        return Number.isFinite(declared) && wireBodyBytes < declared ? `after ${wireBodyBytes} of ${declared} body bytes` : null
      }
      const onUpstreamEnd = async (): Promise<void> => {
        upstreamEnded = true
        upstream.setTimeout(0) // the connection ended — disarm the idle timer
        const cutShort = cut ? null : truncation()
        if (cutShort) {
          // What already reached the client still gets its audit; the hold's
          // unreleased text never reached it and is dropped with the connection.
          if (mode === 'sse' || mode === 'eventstream') {
            this.auditSseExfil(sseText, req, hostname)
            this.runToolUseScan(extractToolCallsFromSse(sseText), req, hostname, false)
            await this.runResponseHarmScan(sseText, req, hostname, false)
          }
          reject(staleBeforeAnswer() ? new StaleUpstreamError(hostname, port) : new UpstreamClosedError(hostname, port, cutShort))
          return
        }
        if (mode === 'sniff') {
          // Empty or all-whitespace untyped body: nothing to inspect.
          mode = 'passthrough'
          begin(sniffBuf)
        }
        if (mode === 'json') {
          const raw = Buffer.concat(jsonChunks)
          let text: string
          try {
            // The request decoder (#861): zstd and stacked encodings too, where
            // this read only gzip, br and deflate and scanned the rest as the
            // compressed bytes they were. What it cannot decode goes below.
            text = decodeContentEncoding(raw, cenc, decodeCap(this.config.proxy.maxBodyBytes)).toString('utf8')
          } catch (err) {
            // Corrupt, truncated, or expanding past maxResp: forward verbatim,
            // uninspected, as an oversized plain body is above.
            log.warn(`could not decompress ${cenc} response from ${hostname}${urlForLog(req.url)}: ${(err as Error)?.message ?? String(err)}`)
            res.writeHead(status, failoverHeaders())
            res.end(raw)
            respBodyBytes = raw.length
            if (this.config.dos.enabled && isLlmRequest) this.quota.addTokens(Math.ceil(respBodyBytes / 4))
            resolve(respBodyBytes)
            return
          }

          if (canary !== null && text.includes(canary)) {
            this.emitCanary(canaryBlocks, req, hostname)
            if (canaryBlocks) {
              const refusal = JSON.stringify({ error: 'llm-fw withheld this response: the model repeated its system prompt (canary)' })
              res.writeHead(502, { 'Content-Type': 'application/json' })
              res.end(refusal)
              resolve(Buffer.byteLength(refusal))
              return
            }
          }
          respBodyBytes = await this.deliverInspectedJson(text, status, inspectedHeaders(), req, res, hostname, parser, mcpActive)
        } else {
          if (mode === 'eventstream') {
            if (cut) return
            if (watch?.flush()) {
              this.emitCanary(canaryBlocks, req, hostname)
              if (canaryBlocks) { cutStream(CANARY_CUT); return }
            }
            // Block mode's frame hold judges what it still holds (#948).
            if (frameHold) {
              if (!frameHold.finish()) { heldFrames = []; cutStream(EXFIL_CUT); return }
              heldOpen = false
            }
            if (binGate) {
              const tail = binGate.flush()
              writeFrames(tail)
            }
            if (heldFrames.length) {
              const out = Buffer.concat(heldFrames)
              heldFrames = []
              res.write(out)
              respBodyBytes += out.length
            }
            // Already streamed: the exfil, tool-call and harm scans audit,
            // as they do an SSE stream's (#906); in block mode the frame
            // hold above already judged every frame that opened markup.
            this.auditSseExfil(sseText, req, hostname)
            this.runToolUseScan(extractToolCallsFromSse(sseText), req, hostname, false)
            await this.runResponseHarmScan(sseText, req, hostname, false)
          }
          if (mode === 'sse') {
            if (cut) return
            // A last event no blank line closed (#859). Its text was forwarded,
            // so block mode resets the connection: atEventBoundary is false
            // there, and a client drops an unterminated event.
            if (watch?.flush()) {
              this.emitCanary(canaryBlocks, req, hostname)
              if (canaryBlocks) { cutStream(CANARY_CUT); return }
            }
            if (hold) {
              const rest = hold.end()
              if (rest === null) { cutStream(EXFIL_CUT); return }
              forwardSse(rest)
            }
            // finish(), not flush(): a call held to the end is decided here,
            // and that decision is recorded like any other (#954).
            if (gate) {
              const tail = gate.finish()
              this.reportGateDecisions(tail.decisions, tail.forward, req, hostname)
              if (tail.forward) { res.write(tail.forward); respBodyBytes += Buffer.byteLength(tail.forward) }
            }
            // Already streamed → audit only (cannot retract sent bytes); in
            // block mode the hold above already judged every line that opened
            // markup.
            this.auditSseExfil(sseText, req, hostname)
            this.runToolUseScan(extractToolCallsFromSse(sseText), req, hostname, false)
            await this.runResponseHarmScan(sseText, req, hostname, false)
          }
          res.end()
        }
        // Account the RESPONSE size against the token budget. Runaway agents and
        // large generations rack up cost on the response side, not just input.
        if (this.config.dos.enabled && isLlmRequest) this.quota.addTokens(Math.ceil(respBodyBytes / 4))
        resolve(respBodyBytes)
      }
      // Rejected, not thrown into the void: a scan that throws here used to leave
      // an unhandled rejection and a client waiting for ever.
      const onEnd = (): void => {
        // The response is over: the client closing after it is no reason to
        // tear anything down (#920).
        res.removeListener('close', onClientClose)
        onUpstreamEnd().catch(reject)
      }
      upstream.on('end', onEnd)

      // #670: under keep-alive the provider does not close the connection
      // after a response, so the end of the framing is the end of the
      // response: the declared length, the last chunk and its trailers, or the
      // headers alone for a response that has no body. A response with neither
      // a length nor chunks is still read to its close.
      const noBody = (): boolean => req.method === 'HEAD' || status === 204 || status === 304
      const messageRead = (): boolean => {
        if (!headersDone) return false
        if (noBody()) return true
        if (dechunker) return dechunker.complete
        const declared = hdr('content-length').trim()
        return /^\d{1,15}$/.test(declared) && wireBodyBytes >= Number(declared)
      }
      // The response is whole: finish it as an ended connection would, and
      // pool the connection only when it is HTTP/1.1, the provider did not ask
      // to close it, and not one byte arrived past the message; any doubt
      // closes it instead.
      const releaseKept = (): void => {
        released = true
        const exact = noBody() ? wireBodyBytes === 0
          : dechunker ? dechunker.excess === 0
          : wireBodyBytes === Number(hdr('content-length').trim())
        const reusable = exact && statusLine.startsWith('HTTP/1.1 ') && !/(?:^|,)\s*close\s*(?:,|$)/i.test(upstreamConnection)
        upstream.setTimeout(0)
        upstream.removeListener('timeout', onTimeout)
        upstream.removeListener('error', onError)
        upstream.removeListener('close', onClose)
        upstream.removeListener('data', onData)
        upstream.removeListener('end', onEnd)
        res.removeListener('close', onClientClose)
        if (reusable && poolKey !== null) this.upstreamPool.put(poolKey, upstream)
        else upstream.destroy()
        onUpstreamEnd().catch(reject)
      }
    })
  }

  /**
   * A complete, decoded JSON response through the response-side gates: MCP
   * tool-invocation policy (blocked calls rewritten out), the exfil scan
   * (neutralized in block mode), the tool-call argument scan and the harm
   * scan (either may withhold the body). Returns the bytes written.
   */
  private async deliverInspectedJson(text: string, status: number, headers: Record<string, string | string[]>, req: http.IncomingMessage, res: http.ServerResponse, hostname: string, parser: PayloadParser | null, mcpActive: boolean): Promise<number> {
    let finalBody = text
    if (mcpActive && parser) {
      const { decisions, blockedNames } = inspectJsonResponse(text, parser, this.mcp)
      for (const d of decisions) {
        if (d.action === 'block') {
          this.emitMcp('blocked', d.reason ? `Blocked tool invocation: ${d.toolName} (${d.reason})` : `Blocked tool invocation: ${d.toolName}`, text, req, hostname, d.toolName, d.reason)
        } else if (d.audit) {
          this.emitMcp('warned', d.reason ? `Audit: would block ${d.toolName} (${d.reason})` : `Audit: would block ${d.toolName}`, text, req, hostname, d.toolName, d.reason)
        } else {
          this.emitMcp('passed', `Tool invoked by LLM: ${d.toolName}`, text, req, hostname, d.toolName)
        }
      }
      if (blockedNames.size > 0) finalBody = rewriteBlockedJsonResponse(finalBody, blockedNames)
    }

    // Response-exfil scan on the buffered body → can neutralize when mode=block.
    finalBody = this.runJsonExfilScan(finalBody, req, hostname)
    // Tool-call argument exfil scan (Task C1): DLP + URL-classifier over
    // the serialized arguments of every tool call the model emitted.
    // Buffered body → bytes not yet sent, so block mode can withhold it.
    const toolCalls = parser ? extractToolCallsFromJson(finalBody, parser) : []
    const toolUseBlock = this.runToolUseScan(toolCalls, req, hostname, true)
    // Response-harm scan: audit-only regex compliance layer + opt-in
    // output classifier. Buffered body → the classifier layer may block.
    const harmBlock = await this.runResponseHarmScan(finalBody, req, hostname, true)
    if (toolUseBlock || harmBlock) {
      const errBody = JSON.stringify({
        error: harmBlock ? 'response blocked by output moderation' : 'response blocked by tool-call exfiltration guard',
        kind: harmBlock ? 'response-harm' : 'tool-use-exfil',
      })
      res.writeHead(this.config.blockStatus ?? 422, { 'Content-Type': 'application/json' })
      res.end(errBody)
      return Buffer.byteLength(errBody)
    }
    res.writeHead(status, headers)
    res.end(Buffer.from(finalBody, 'utf8'))
    return Buffer.byteLength(finalBody)
  }

  /**
   * A stored response (the response cache) delivered as a live one would be:
   * through the response-side gates, under the policy in force now rather
   * than when it was stored. JSON goes through deliverInspectedJson; a stored
   * stream through the MCP gate and then the same audit-only scans a live
   * stream gets. Anything else, or with no response-side gate on, is written
   * as stored. Returns the bytes written.
   */
  private async replayStoredResponse(stored: CapturedResponse, req: http.IncomingMessage, res: http.ServerResponse, hostname: string, mcpInspect: boolean): Promise<number> {
    // A stored answer that repeated the system-prompt canary, when it was
    // stored while the canary only audited, is checked again on a hit (#920):
    // the replay never reached the canary check the live path runs.
    if (this.config.responseScan?.canary?.enabled && this.config.enforcement !== 'observe') {
      const token = canaryToken(getLlmFwDir())
      let raw: string
      try { raw = decodeContentEncoding(stored.body, stored.headers['content-encoding'] ?? '', decodeCap(this.config.proxy.maxBodyBytes)).toString('utf8') } catch { raw = stored.body.toString('utf8') }
      const isStream = (stored.headers['content-type'] ?? '').toLowerCase().includes('text/event-stream')
      if ((isStream ? sseStreamText(raw) : raw).includes(token)) {
        const blocks = this.gateMode(this.config.responseScan.canary.mode) === 'block'
        this.emitCanary(blocks, req, hostname)
        if (blocks) {
          const refusal = JSON.stringify({ error: 'llm-fw withheld this response: the model repeated its system prompt (canary)' })
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(refusal)
          return Buffer.byteLength(refusal)
        }
      }
    }
    const parser = getParser(req.url ?? '/')
    const mcpActive = !!(this.config.mcp.enabled && mcpInspect && parser)
    const ctype = (stored.headers['content-type'] ?? '').toLowerCase()
    // A stored Cohere v1 stream is newline-delimited JSON, gated line by line (#881).
    const sse = ctype.includes('text/event-stream') || (parser instanceof CohereParser && /stream\+json|ndjson/.test(ctype))
    if (!(mcpActive || this.config.responseScan?.enabled) || (!sse && !ctype.includes('application/json'))) {
      writeCapturedResponse(res, stored)
      return stored.body.length
    }
    let text: string
    try {
      text = decodeContentEncoding(stored.body, stored.headers['content-encoding'] ?? '', decodeCap(this.config.proxy.maxBodyBytes)).toString('utf8')
    } catch {
      writeCapturedResponse(res, stored)
      return stored.body.length
    }
    const headers = { ...stored.headers }
    delete headers['content-length']; delete headers['transfer-encoding']; delete headers['content-encoding']
    if (!sse) return this.deliverInspectedJson(text, stored.status, headers, req, res, hostname, parser, mcpActive)

    // #551: a stored stream is complete, so block mode judges it before a
    // byte is written and refuses it as a buffered body would be.
    if (this.config.responseScan?.enabled && this.gateMode(this.config.responseScan.mode) === 'block') {
      // The hold reads the URL a stream assembles across deltas; the scan of
      // the whole body also sees markup the hold's state machine settles on
      // differently.
      const hold = new ExfilStreamHold(t => this.runResponseExfilScan(t, req, hostname, true) !== null)
      if (hold.push(text) === null || hold.end() === null || this.runResponseExfilScan(text, req, hostname, true) !== null) {
        const errBody = JSON.stringify({ error: 'response blocked by exfiltration guard', kind: 'response-exfil' })
        res.writeHead(this.config.blockStatus ?? 422, { 'Content-Type': 'application/json' })
        res.end(errBody)
        return Buffer.byteLength(errBody)
      }
    }

    res.writeHead(stored.status, headers)
    let bytes = 0
    if (mcpActive && parser) {
      const gate = createSseGate(parser, this.mcp, req.url ?? '')
      bytes += this.gateSse(gate, text, res, req, hostname)
      const tail = gate.finish()
      this.reportGateDecisions(tail.decisions, tail.forward, req, hostname)
      if (tail.forward) { res.write(tail.forward); bytes += Buffer.byteLength(tail.forward) }
    } else {
      res.write(Buffer.from(text, 'utf8'))
      bytes += Buffer.byteLength(text)
    }
    this.runResponseExfilScan(text, req, hostname, false)
    this.runToolUseScan(extractToolCallsFromSse(text), req, hostname, false)
    await this.runResponseHarmScan(text, req, hostname, false)
    res.end()
    return bytes
  }
}

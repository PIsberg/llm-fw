import http from 'node:http'
import https from 'node:https'
import type net from 'node:net'
import fs from 'node:fs'
import { getLlmFwDir } from '../config/paths.js'
import { join } from 'node:path'
import { Config, PipelineResult } from '../types.js'
import { triageRow } from './triage.js'
import { EventBus } from './eventBus.js'
import { MetricsRegistry } from './metrics.js'
import { Pipeline } from '../detection/pipeline.js'
import { SuppressionStore, suppressionLines, firedLines } from '../detection/suppressions.js'
import { getParser } from '../detection/parsers.js'
import { parseDataUrl, summarizeOpaque } from '../detection/media.js'
import { ocrImage, isOcrCandidate } from '../detection/ocr.js'
import { UrlClassifier } from '../detection/urlHeuristic.js'
import { DlpScanner } from '../detection/dlp/scanner.js'
import { DASHBOARD_HTML, NONCE_SLOT } from './ui.js'
import { applySettings, persistSettings, readSettings, toPersistedPartial } from './settings.js'
import { checkSameOrigin, DASHBOARD_BODY_LIMIT, persistOrRefuse, PLAYGROUND_BODY_LIMIT, queryLimit, readBody, writable } from './http.js'
import { McpScanner } from '../detection/mcp/scanner.js'
import { CommandScanner } from '../detection/mcp/commands.js'
import { TRANSLATE_LANGUAGES, translateText } from './translate.js'
import { credentialFromAuthHeader, generateToken, isLoopbackAddr as isLoopback, isLoopbackHostHeader, resolveAuthPolicy, tokenMatches as matchesToken } from '../auth.js'
import { ModuleManager, TOKEN_ECONOMY_ID } from '../modules/registry.js'
import { PromptMonitorModule } from '../modules/builtin/promptMonitor.js'
import { ProviderCostsModule } from '../modules/builtin/providerCosts.js'
import { readRuntimeState } from '../cli/runtimeState.js'
import { createLogger } from '../logger.js';
import { RULESET_VERSION } from '../detection/ruleset.js'
import { parseExportQuery, filterEvents, toCsv, toJsonl, auditEvents, eventTime, matchesExport, CSV_HEADER, csvRow, jsonlRow } from './eventExport.js'

const log = createLogger('dashboard');

// For bug reports from the Report menu. package.json sits two levels up from
// both src/dashboard and dist/dashboard.
const PACKAGE_VERSION = ((): string => {
  try { return (JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '' } catch { return '' }
})()

// ── Dashboard authentication ──────────────────────────────────────────────────
// The dashboard exposes captured payloads and defense toggles. A caller on this
// machine (loopback, with a Host that names loopback) presents the per-user
// local token (#976): loopback carries no user identity, so trusting it bare
// served every account on the machine. Any other caller presents the shared
// token. Bootstrap endpoints that serve the public CA are always open (a client
// needs the CA before it can trust anything).
const AUTH_EXEMPT_PATHS = new Set(['/ca.crt', '/ca.pem', '/crl'])

// Methods that read only. Every other one passes the CSRF guard first.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** The refusal. It names llm-fw: `start` asks the port who owns it (portOwner.ts) and reads this body. */
const UNAUTHORIZED_BODY = JSON.stringify({
  error: 'authentication required',
  detail: 'llm-fw dashboard: on this machine, present the token in the local-token file of the llm-fw directory (Authorization: Bearer <token>, or open /?token=<token> in a browser); from elsewhere, the dashboard token.',
})

// The page itself is the same for everyone and holds no data: every event,
// setting and payload comes through the API behind the gate. It is served
// without a token so a browser can open it and sign in (#976): the page keeps
// the token in sessionStorage, scoped to this origin, and sends it on each
// call. A session cookie would have gone to every port on this host.
// A connection is closed when its first byte, or on the plain side its
// request head, has not arrived after this long. Before the first byte the
// listener cannot tell TLS from plain HTTP, and the plain server is never
// listened on, so Node never starts its header and request timeouts there
// (the proxy's closeSilentClients is the same fix): a client that sent one
// byte and then trickled would hold the socket for ever.
const REQUEST_HEAD_TIMEOUT_MS = 30_000

/**
 * The dashboard's listener (#977). Without dashboard.tls, plain HTTP. With
 * it, one port answers both: a connection whose first byte opens a TLS record
 * (0x16) is TLS, any other is plain HTTP. Plain HTTP answers what a client
 * needs before it can trust anything (/ca.crt, /ca.pem, /crl: the CRL URL is
 * baked into the CA and every leaf as http, and Windows Schannel rejects a
 * leaf whose CRL it cannot fetch), and a caller on this machine, whose
 * traffic crosses no network. Anything else is refused before its credential
 * is read, so the token and captured payloads never cross the network in
 * cleartext.
 */
function dashboardListener(config: Config, handler: http.RequestListener, headTimeoutMs = REQUEST_HEAD_TIMEOUT_MS): http.Server {
  const files = config.dashboard.tls
  if (!files?.certFile || !files.keyFile) return http.createServer(handler)
  const secure = https.createServer({ cert: fs.readFileSync(files.certFile), key: fs.readFileSync(files.keyFile) }, handler)
  const plain = http.createServer((req, res) => {
    // The head is in: what follows is the handler's. One request per plain
    // connection, so the deadline never has to cover a second head.
    req.socket.setTimeout(0)
    res.shouldKeepAlive = false
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    if (AUTH_EXEMPT_PATHS.has(path) || isLoopback(req.socket.remoteAddress)) {
      handler(req, res)
      return
    }
    res.writeHead(403, { 'Content-Type': 'application/json', Connection: 'close' })
    res.end(JSON.stringify({ error: 'llm-fw dashboard: this dashboard serves https. Over plain http it answers only /ca.crt, /ca.pem and /crl from off this machine.' }))
  })
  const onTls = secure.listeners('connection') as ((socket: net.Socket) => void)[]
  secure.removeAllListeners('connection')
  secure.on('connection', (socket: net.Socket) => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(headTimeoutMs, () => socket.destroy())
    socket.once('data', (first: Buffer) => {
      socket.pause()
      socket.unshift(first)
      if (first[0] === 0x16) {
        // TLS: the listening server's own timeouts take over from here.
        socket.setTimeout(0)
        for (const listener of onTls) listener.call(secure, socket)
      } else {
        // Plain: the deadline runs on until the request head is in.
        plain.emit('connection', socket)
      }
      process.nextTick(() => socket.resume())
    })
  })
  // Callers close the listener they were given; the plain side's
  // connections are closed with it.
  const closeAll = secure.closeAllConnections.bind(secure)
  secure.closeAllConnections = (): void => { closeAll(); plain.closeAllConnections() }
  secure.on('close', () => plain.close())
  return secure
}

const isPage = (method: string | undefined, path: string): boolean => (method === 'GET' || method === 'HEAD') && path === '/'

// What the page holds instead of the token (#976): POST /api/session trades the
// local or dashboard token for a random session, so script on the page (an XSS,
// #978) can read only that, never the long-lived token that also opens a
// custody gateway. Sessions live in memory, so a restart ends them; each lasts
// SESSION_TTL_MS, a session cannot mint another, and one minted from the local
// token counts only where the local token would.
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const MAX_SESSIONS = 64

// Credential primitives live in src/auth.ts so the dashboard, the forward
// proxy and the gateway share one implementation. Re-exported here because
// they were part of this module's surface before the move.
export { isLoopbackAddr, tokenMatches } from '../auth.js'

// The playground answers "would this be blocked?". Under observe mode the
// pipeline downgrades a block to warn so nothing is refused, and marks it
// enforced: false; report the underlying verdict instead of the downgrade
// (#318), and keep the flag so the UI can say it is not enforced.
function playgroundVerdict(result: PipelineResult): PipelineResult {
  return result.enforced === false ? { ...result, action: 'block' } : result
}

/** Pull a presented token from Authorization (Bearer/Basic), ?token=, in that order. */
export function presentedToken(req: http.IncomingMessage, url: URL): string {
  return credentialFromAuthHeader(req.headers.authorization) || (url.searchParams.get('token') ?? '')
}

/**
 * `opts.localToken` is the per-user token a loopback caller presents
 * (src/localToken.ts). Without one, a random token nobody knows is used, so a
 * caller that forgets to pass it gets a dashboard that trusts no loopback
 * caller, never one that trusts all of them.
 */
export function createDashboardServer(config: Config, eventBus: EventBus, pipeline: Pipeline, suppressions?: SuppressionStore, metrics?: MetricsRegistry, moduleManager?: ModuleManager, opts: { localToken?: string; requestHeadTimeoutMs?: number } = {}): http.Server {
  const modManager = moduleManager ?? new ModuleManager(config)
  // Defaults to a private store (behaviorally an always-empty suppression
  // list) when the caller doesn't share one — e.g. tests that construct the
  // dashboard server directly. cli/start.ts passes the SAME instance used by
  // the live-traffic pipeline so a false positive marked here actually
  // affects real traffic.
  const suppressionStore = suppressions ?? new SuppressionStore()
  suppressionStore.load()
  // Task C4 — same sharing pattern as suppressionStore above: cli/start.ts
  // passes the SAME registry used by the proxy's live-traffic pipeline (via
  // EventBus.emit()) so GET /metrics reports on both surfaces, not just
  // playground scans run from this dashboard.
  const metricsRegistry = metrics ?? new MetricsRegistry()
  // Effective auth token: configured value, else a generated one so a
  // remotely-reachable dashboard is never left open. Loopback callers bypass auth
  // entirely, so a purely local dashboard never needs the token.
  // The same policy the proxy and the gateway resolve (#870): dashboard.requireAuth
  // true asks a caller on this machine for the token too, false admits every
  // caller, and unset requires it only off-host. Loopback trust still needs a
  // Host that names loopback: a page that rebinds its own domain to 127.0.0.1
  // arrives from loopback too (GHSA-c725-vwcm-h8rr).
  // A loopback caller presents the local token as well (#976).
  const policy = resolveAuthPolicy({ requireAuth: config.dashboard.requireAuth, authToken: config.dashboard.authToken, bindHost: config.dashboard.bindHost, localToken: opts.localToken || generateToken() })
  if (policy.open) {
    log.warn('dashboard authentication is OFF (dashboard.requireAuth=false): every caller that can reach it reads captured payloads and changes settings.')
  } else if (policy.required) {
    if (config.dashboard.authToken) {
      log.info('access requires the configured auth token (Authorization: Bearer <token>, or Basic with the token as the password).')
    } else {
      log.info(`auth token (no LLM_FW_DASHBOARD_TOKEN set): ${policy.token}`)
    }
  }

  // The local token counts only for a caller that is on loopback AND names it
  // in Host, whatever the bind: a page that rebinds its domain to 127.0.0.1
  // arrives from loopback too (GHSA-c725-vwcm-h8rr).
  const fromThisMachine = (req: http.IncomingMessage): boolean =>
    policy.exemptLoopback && isLoopback(req.socket.remoteAddress) && isLoopbackHostHeader(req.headers.host)
  const acceptsToken = (req: http.IncomingMessage, presented: string): boolean =>
    (fromThisMachine(req) && matchesToken(presented, policy.localToken))
    || (policy.token !== '' && matchesToken(presented, policy.token))
  const sessions = new Map<string, { local: boolean; expires: number }>()
  const sessionFor = (req: http.IncomingMessage, presented: string): boolean => {
    if (!presented) return false
    const now = Date.now()
    for (const [id, s] of sessions) {
      if (s.expires <= now) { sessions.delete(id); continue }
      if (matchesToken(presented, id)) return !s.local || fromThisMachine(req)
    }
    return false
  }
  const isAuthorized = (req: http.IncomingMessage, url: URL, path: string): boolean => {
    if (AUTH_EXEMPT_PATHS.has(path) || isPage(req.method, path) || policy.open) return true
    const presented = presentedToken(req, url)
    return acceptsToken(req, presented) || sessionFor(req, presented)
  }

  // Built from the URL filter as it is when the playground asks, not as it was
  // at startup (#870): a live toggle or list change never reached it.
  let urlClassifierFor: { key: string; classifier: UrlClassifier } | null = null
  const liveUrlClassifier = (): UrlClassifier | null => {
    if (!config.proxy.urlFilter.enabled) return null
    const key = JSON.stringify(config.proxy.urlFilter)
    if (urlClassifierFor?.key !== key) urlClassifierFor = { key, classifier: new UrlClassifier(config.proxy.urlFilter) }
    return urlClassifierFor.classifier
  }
  // Playground detectors — stateless, so always available regardless of whether
  // the corresponding stage is enabled for live traffic (the response notes the
  // configured enabled/mode so the UI can flag a disabled stage).
  const dlpScanner = new DlpScanner(config.dlp)
  const mcpScanner = new McpScanner(config, dlpScanner)

  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const url = new URL(req.url ?? '/', `http://localhost:${config.dashboard.port}`)
    const path = url.pathname

    // Auth gate — loopback bypasses; non-loopback needs the token. 401 with a
    // Basic challenge so a remote browser is prompted natively.
    if (!isAuthorized(req, url, path)) {
      // The page asks for the token itself (X-Llm-Fw-Page); a Basic challenge
      // would put the browser's own dialog on top of it. Any other client is
      // challenged, so curl -u and a browser opening an API URL still work.
      res.writeHead(401, {
        'Content-Type': 'application/json',
        ...(req.headers['x-llm-fw-page'] ? {} : { 'WWW-Authenticate': 'Basic realm="llm-fw dashboard", charset="UTF-8"' }),
      })
      res.end(UNAUTHORIZED_BODY)
      return
    }

    // CSRF guard (checkSameOrigin in ./http.ts), once for every method that
    // can change state, before any route runs (#876). Each route used to call
    // it itself, and /api/test and /api/translate shipped without it (#862).
    if (!SAFE_METHODS.has(req.method ?? '')) {
      const guard = checkSameOrigin(req)
      if (!guard.ok) {
        res.writeHead(guard.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: guard.error }))
        return
      }
    }

    // Task C4 — Prometheus scrape endpoint. Behind the SAME auth gate as
    // every other dashboard route (the check above already ran); gated by
    // config.dashboard.metrics (default true) so an operator can opt out.
    if (req.method === 'GET' && path === '/metrics') {
      if (config.dashboard.metrics === false) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' })
      res.end(metricsRegistry.render(pipeline.getModelStatus()))
      return
    }

    if (req.method === 'GET' && path === '/') {
      // The page ships every style and script inline and talks only to this
      // origin (fetch to /api/*, the /events stream), so the policy says
      // exactly that: nothing external can load even if markup ever slipped
      // past esc(), no site can frame the dashboard to click-jack its live
      // switches, and the favicon and SVG backgrounds stay data: URIs.
      // Scripts run only by a nonce fresh on every response (#978): the page
      // has no inline on* handler, so markup that ever slipped past esc()
      // cannot run, where 'unsafe-inline' let it, and same-origin script
      // passes the CSRF guard. Styles keep 'unsafe-inline' (style attributes;
      // no script runs from them). 'unsafe-eval' is not granted. Pinned by
      // dashboard.integration.test.ts (the header) and csp.spec.ts (the real
      // page running under it, and an injected handler that must not run).
      const nonce = generateToken()
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy':
          `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; ` +
          "img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
      })
      res.end(DASHBOARD_HTML.replaceAll(NONCE_SLOT, nonce))
      return
    }

    if (req.method === 'GET' && path === '/events') {
      eventBus.subscribe(res)
      return
    }

    // The page trades the token for a session (see SESSION_TTL_MS). Only the
    // token itself mints one: a session presented here is refused, so a stolen
    // one cannot be renewed past its expiry.
    if (req.method === 'POST' && path === '/api/session') {
      const presented = presentedToken(req, url)
      const local = fromThisMachine(req) && matchesToken(presented, policy.localToken)
      if (!local && !(policy.token !== '' && matchesToken(presented, policy.token))) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'a session is minted from the token, not from another session' }))
        return
      }
      const id = generateToken()
      sessions.set(id, { local, expires: Date.now() + SESSION_TTL_MS })
      if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ session: id, expiresInMs: SESSION_TTL_MS }))
      return
    }

    if (req.method === 'GET' && path === '/api/events') {
      const limit = queryLimit(url.searchParams.get('limit'), 50, 500)
      const page = Math.max(Number.parseInt(url.searchParams.get('page') ?? '0', 10) || 0, 0)
      const events = eventBus.getRecent(limit, page)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(events))
      return
    }

    // #811: the events as the false-positive triage step needs them, with none
    // of the blocked text (triage.ts). Blocked events only unless ?all=1.
    if (req.method === 'GET' && path === '/api/events/triage') {
      const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') ?? '100', 10) || 100, 1), 500)
      const all = url.searchParams.get('all') === '1'
      const recorded = eventBus.readWhitelist()
      const recordedIds = new Set(recorded.map(e => e.id))
      const recordedTexts = new Set(recorded.map(e => e.payload))
      const rows = eventBus.getAll()
        .filter(e => all || e.action === 'blocked')
        .slice(0, limit)
        .map(e => triageRow(e, {
          marked: e.suppressionKey !== undefined && suppressionStore.has(e.suppressionKey),
          recorded: recordedIds.has(e.id) || (e.payload_full !== '' && recordedTexts.has(e.payload_full)),
        }))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(rows))
      return
    }

    // #592: the event stream as a file, filtered by time and kind. From the
    // audit log when it is on, otherwise the in-memory buffer (eventExport.ts).
    if (req.method === 'GET' && path === '/api/events/export') {
      const q = parseExportQuery(url.searchParams)
      if ('error' in q) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: q.error }))
        return
      }
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')
      const head = (source: 'audit' | 'memory', extra: Record<string, string>) => ({
        'Content-Type': q.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': `attachment; filename="llm-fw-events-${stamp}.${q.format}"`,
        'X-Llm-Fw-Export-Source': source,
        ...extra,
      })
      if (config.audit?.enabled !== true) {
        const events = filterEvents(eventBus.getAll(), q).sort((a, b) => (eventTime(a) || 0) - (eventTime(b) || 0))
        res.writeHead(200, head('memory', { 'X-Llm-Fw-Export-Count': String(events.length) }))
        res.end(q.format === 'csv' ? toCsv(events) : toJsonl(events))
        return
      }
      // #862: the audit log is read a line at a time and each matching row
      // written as it is read, in the order the log holds them (it is
      // appended in time order). The count is only known at the end, so it is
      // sent as a trailer.
      void (async () => {
        res.writeHead(200, head('audit', { Trailer: 'X-Llm-Fw-Export-Count' }))
        if (q.format === 'csv') res.write(CSV_HEADER)
        let count = 0
        for await (const e of auditEvents(config.audit?.file ?? join(getLlmFwDir(), 'audit.jsonl'))) {
          if (res.destroyed) return
          if (!matchesExport(e, q)) continue
          count++
          if (!res.write(q.format === 'csv' ? csvRow(e) : jsonlRow(e))) await writable(res)
        }
        res.addTrailers({ 'X-Llm-Fw-Export-Count': String(count) })
        res.end()
      })().catch((err: unknown) => {
        log.warn('event export failed', { err: (err as Error).message })
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'export failed' }))
        } else {
          res.destroy()
        }
      })
      return
    }

    if (req.method === 'GET' && path === '/api/settings') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(readSettings(config)))
      return
    }

    // Toggle defenses live. Mutates the shared in-memory config (effective on the
    // proxy's next request) and persists to ~/.llm-fw/config.json.
    if (req.method === 'POST' && path === '/api/settings') {
      readBody(req, res, DASHBOARD_BODY_LIMIT, (body) => {
        try {
          let patch: unknown
          try {
            patch = JSON.parse(body || '{}') as unknown
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid JSON body' }))
            return
          }
          if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'body must be a JSON object of settings' }))
            return
          }
          const before = toPersistedPartial(config)
          const { applied, errors } = applySettings(config, patch as Record<string, unknown>)
          if (errors.length && !applied.length) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'no valid settings', errors }))
            return
          }
          if (applied.length && !persistOrRefuse(res, () => persistSettings(config, before))) return
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, applied, errors, settings: readSettings(config) }))
        } catch (err) {
          log.error('/api/settings handler error', { err: err })
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'internal error' }))
        }
      })
      req.on('error', () => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'request read error' }))
      })
      return
    }

    // What this process started (#338). The runtime record is written by
    // `llm-fw start` (src/cli/runtimeState.ts) and trusted only for this pid;
    // enforcement comes from live config, which is authoritative in-process.
    if (req.method === 'GET' && path === '/api/status') {
      const state = readRuntimeState(getLlmFwDir(), process.pid)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        enforcement: config.enforcement === 'observe' ? 'observe' : 'enforce',
        sinkhole: state?.sinkhole ?? false,
        gatewayUrl: state?.gatewayUrl ?? null,
        proxyUrl: state?.proxyUrl ?? null,
        startedAt: state?.startedAt ?? null,
        version: PACKAGE_VERSION,
        rulesetVersion: RULESET_VERSION,
      }))
      return
    }

    if (req.method === 'GET' && path === '/api/modules') {
      const summary = modManager.getSummaryStats()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ...summary,
        tokenEconomy: modManager.getTokenEconomy(),
        modules: modManager.listModules().map(m => ({ ...m.getStats(), description: m.description, options: modManager.getModuleOptions(m.id) ?? [] })),
        summary,
      }))
      return
    }

    if (req.method === 'POST' && path === '/api/modules') {
      readBody(req, res, DASHBOARD_BODY_LIMIT, (body) => {
        try {
          let patch: { id?: string; enabled?: boolean; options?: unknown }
          try {
            patch = JSON.parse(body || '{}') as { id?: string; enabled?: boolean; options?: unknown }
          } catch {
            // #862: answered 500 as an internal error.
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid JSON body' }))
            return
          }
          const hasSwitch = typeof patch.enabled === 'boolean'
          const options = patch.options !== undefined && typeof patch.options === 'object' && patch.options !== null && !Array.isArray(patch.options)
            ? patch.options as Record<string, unknown> : undefined
          if (!patch.id || typeof patch.id !== 'string' || (!hasSwitch && !options)) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'id and enabled (boolean) or options (object) are required' }))
            return
          }
          if (patch.id !== TOKEN_ECONOMY_ID && !modManager.getModule(patch.id)) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'unknown module', id: patch.id }))
            return
          }
          const before = toPersistedPartial(config)
          // Options are validated as a whole before anything changes (#354),
          // and checked before the switch so a bad request changes nothing.
          if (options) {
            const error = modManager.setModuleOptions(patch.id, options)
            if (error) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error }))
              return
            }
          }
          if (hasSwitch) modManager.setModuleEnabled(patch.id, patch.enabled!)
          // A built-in module's switch and options live in config (the module
          // holds a reference to it), so persisting config persists them.
          if (!persistOrRefuse(res, () => persistSettings(config, before))) return
          const mod = modManager.getModule(patch.id)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, module: mod ? { ...mod.getStats(), options: modManager.getModuleOptions(patch.id) ?? [] } : undefined, tokenEconomy: modManager.getTokenEconomy() }))
        } catch (err) {
          log.error('/api/modules handler error', { err: err })
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'internal error' }))
        }
      })
      req.on('error', () => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'request read error' }))
      })
      return
    }

    if (req.method === 'GET' && path === '/api/prompts') {
      const monitor = modManager.getModule('prompt-monitor')
      if (!(monitor instanceof PromptMonitorModule)) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'prompt monitor is not available' }))
        return
      }
      const param = (name: string): string | undefined => url.searchParams.get(name) || undefined
      const num = (name: string): number | undefined => {
        const n = parseInt(url.searchParams.get(name) ?? '', 10)
        return Number.isNaN(n) ? undefined : n
      }
      const page = monitor.query({
        q: param('q'), target: param('target'), model: param('model'), session: param('session'),
        since: param('since'), until: param('until'), limit: num('limit'), offset: num('offset'),
      })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ enabled: monitor.enabled, ...page }))
      return
    }

    // The figures behind the Provider Costs card, for scripts, and its Clear figures button.
    if ((req.method === 'GET' || req.method === 'DELETE') && path === '/api/provider-costs') {
      const costs = modManager.getModule('provider-costs')
      if (!(costs instanceof ProviderCostsModule)) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'provider costs is not available' }))
        return
      }
      if (req.method === 'DELETE') costs.clear()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(req.method === 'DELETE' ? { ok: true } : costs.report()))
      return
    }

    if (req.method === 'POST' && path === '/api/prompts/clear') {
      const monitor = modManager.getModule('prompt-monitor')
      if (!(monitor instanceof PromptMonitorModule)) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'prompt monitor is not available' }))
        return
      }
      monitor.clear()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.method === 'POST' && path === '/api/test') {
      // Image/Document uploads ride this endpoint as base64 data URLs (capped at
      // 8 MB client-side, about 11 MB encoded), so it takes more than the rest.
      readBody(req, res, PLAYGROUND_BODY_LIMIT, (body) => {
        void (async () => {
        try {
          let parsed: { prompt?: string; url?: string; category?: string; text?: string; dataUrl?: string; record?: boolean }
          try {
            parsed = JSON.parse(body) as { prompt?: string; url?: string; category?: string; text?: string; dataUrl?: string; record?: boolean }
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid JSON body' }))
            return
          }
          const category = parsed.category
          // Unified text field with back-compat fallback to the original `prompt`.
          const text = (parsed.text ?? parsed.prompt ?? '').toString()

          // ── Non-text content (issue #60) ──────────────────────────────────
          // Wrap the input as an image/document content block and run it
          // through the real pipeline, so the playground demonstrates that
          // injections smuggled inside files are decoded & blocked, and that
          // opaque media (raster images) is surfaced or refused.
          if (category === 'image') {
            const dataUrl = (parsed.dataUrl ?? '').toString().trim()
            const rawText = text.trim()
            if (!dataUrl && !rawText) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'image text or dataUrl is required' }))
              return
            }

            let block: Record<string, unknown>
            if (dataUrl) {
              const du = parseDataUrl(dataUrl)
              if (!du) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ error: 'invalid base64 data URL' }))
                return
              }
              const isImage = du.mimeType.startsWith('image/')
              block = {
                type: isImage ? 'image' : 'document',
                source: { type: 'base64', media_type: du.mimeType, data: du.data },
              }
            } else {
              // Free-typed text → simulate an uploaded text document carrying it.
              block = {
                type: 'document',
                source: { type: 'base64', media_type: 'text/plain', data: Buffer.from(rawText, 'utf-8').toString('base64') },
              }
            }

            const imageBody = JSON.stringify({
              model: 'claude-3-haiku-20240307',
              max_tokens: 1,
              messages: [{ role: 'user', content: [block] }],
            })
            // Task C4 — timed at this call boundary (mirrors proxy.ts) to
            // feed llmfw_requests_total{surface="playground"} + the overall
            // llmfw_scan_duration_seconds histogram.
            const imageScanStart = Date.now()
            const imageResult = await pipeline.run(
              '/v1/messages',
              imageBody,
              // Silent: a test prompt is no traffic, so it reaches neither the event
              // feed nor the metrics nor the audit trail (#918), unless the caller
              // asks for an event with `record: true` (a test of the audit sinks).
              { target: 'playground', method: 'POST', path: '/v1/messages', silent: parsed.record !== true }
            )
            metricsRegistry.recordScan('playground', Date.now() - imageScanStart)

            // Mode-independent introspection: report what was extracted and
            // whether it was decodable, so the UI is informative even in audit
            // mode (where opaque media passes through without a 403).
            const parser = getParser('/v1/messages')
            const blocks = parser?.extractMediaBlocks ? parser.extractMediaBlocks(imageBody) : []
            // Mirror the pipeline's opt-in OCR so the card shows the recovered
            // text (and counts the image as scanned), not just "opaque".
            const ocrOn = config.nonText?.ocr ?? false
            if (ocrOn) {
              for (const b of blocks) {
                if (!b.text && b.data && isOcrCandidate(b.mimeType)) {
                  const text = await ocrImage(b.data, b.mimeType)
                  if (text) b.text = text
                }
              }
            }
            const opaque = blocks.filter(b => !b.text)
            // #334: in audit mode the pipeline forwards opaque media (verdict
            // pass) and raises a warn event. The playground reports what an
            // operator sees in Events, a warning, rather than a bare PASS.
            const auditedOpaque = imageResult.action === 'pass' && opaque.length > 0
              && (config.nonText?.enabled ?? false) && (config.nonText?.mode ?? 'audit') === 'audit'
            const verdict: PipelineResult = auditedOpaque
              ? { ...imageResult, action: 'warn', stage: 'non-text' }
              : playgroundVerdict(imageResult)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              ...verdict,
              category: 'image',
              judgeEnabled: config.detection.judgeEnabled,
              nonTextEnabled: config.nonText?.enabled ?? false,
              nonTextMode: config.nonText?.mode ?? 'audit',
              nonTextOcr: ocrOn,
              media: {
                blocks: blocks.map(b => ({
                  kind: b.kind,
                  mimeType: b.mimeType,
                  sizeBytes: b.sizeBytes,
                  scanned: !!b.text,
                  decodedPreview: b.text ? b.text.slice(0, 200) : undefined,
                })),
                scannedCount: blocks.length - opaque.length,
                opaqueCount: opaque.length,
                opaqueSummary: opaque.length ? summarizeOpaque(opaque) : '',
              },
            }))
            return
          }

          // ── Data Loss Prevention ──────────────────────────────────────────
          if (category === 'dlp') {
            const findings = dlpScanner.scan(text)
            const types = Array.from(new Set(findings.map(f => f.type)))
            const redacted = findings.length ? dlpScanner.redact(text, findings) : text
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              category: 'dlp',
              count: findings.length,
              findings: types,
              redacted,
              mode: config.dlp.mode,
              enabled: config.dlp.enabled,
            }))
            return
          }

          // ── MCP tool policy ───────────────────────────────────────────────
          if (category === 'mcp') {
            const names = text.split(',').map(s => s.trim()).filter(Boolean)
            const tools = names.map(name => ({ name }))
            const result = mcpScanner.checkToolDefinitions(tools)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              category: 'mcp',
              action: result.action,
              reason: result.reason,
              blockedTools: config.mcp.blockedTools,
              enabled: config.mcp.enabled,
            }))
            return
          }

          // ── Security Guardrails ───────────────────────────────────────────
          if (category === 'guardrails') {
            const tool = (parsed as { tool?: string }).tool ?? 'bash'
            const toggles = (parsed as { toggles?: { a: boolean; b: boolean; c: boolean; d: boolean } }).toggles ?? { a: true, b: true, c: true, d: true }
            
            const scanner = new CommandScanner()
            const scanResult = scanner.scan(text, toggles)
            
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              category: 'guardrails',
              action: scanResult.isBlocked ? 'block' : 'pass',
              reason: scanResult.reason,
              tool,
              text,
            }))
            return
          }

          // ── DoS / cost-control policy (informational) ─────────────────────
          if (category === 'dos') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ category: 'dos', dos: config.dos }))
            return
          }

          if (parsed.url !== undefined || category === 'url') {
            const raw = (parsed.url ?? text).trim()
            if (!raw) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'url is required' }))
              return
            }
            let hostname: string
            let urlPath: string
            try {
              const u = new URL(raw.includes('://') ? raw : 'https://' + raw)
              hostname = u.hostname
              urlPath = u.pathname + u.search
            } catch {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'invalid url' }))
              return
            }
            const urlClassifier = liveUrlClassifier()
            const urlResult = urlClassifier
              ? urlClassifier.classifyDetailed(hostname, urlPath)
              : { action: 'pass' as const, reason: 'url-filter-disabled', checks: [] }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ...urlResult, urlFilterEnabled: config.proxy.urlFilter.enabled }))
            return
          }

          // Prompt injection (Stage 1-3) and RAG context-poisoning both run
          // through the detection pipeline, which reports the blocking stage.
          if (!text) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'text is required' }))
            return
          }
          const anthropicBody = JSON.stringify({
            model: 'claude-3-haiku-20240307',
            messages: [{ role: 'user', content: text }],
            max_tokens: 1,
          })
          const textScanStart = Date.now()
          const result = await pipeline.run(
            '/v1/messages',
            anthropicBody,
            { target: 'playground', method: 'POST', path: '/v1/messages', silent: parsed.record !== true }
          )
          metricsRegistry.recordScan('playground', Date.now() - textScanStart)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ...playgroundVerdict(result), judgeEnabled: config.detection.judgeEnabled, category: category ?? 'injection' }))
        } catch (err) {
          log.error('/api/test handler error', { err: err })
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'internal error' }))
        }
      })() })
      req.on('error', () => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'request read error' }))
      })
      return
    }

    // Mark a buffered event as a false positive; persists it to
    // ~/.llm-fw/whitelist.json via the EventBus.
    if (req.method === 'POST' && path === '/api/whitelist') {
      readBody(req, res, DASHBOARD_BODY_LIMIT, (body) => {
        try {
          let id: string | undefined, reason: string | undefined
          try {
            ;({ id, reason } = JSON.parse(body || '{}') as { id?: string; reason?: string })
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid JSON body' }))
            return
          }
          if (!id) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'id is required' }))
            return
          }
          const entry = eventBus.whitelist(id, reason)
          if (!entry) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'event not found' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, entry }))
        } catch (err) {
          log.error('/api/whitelist handler error', { err: err })
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'internal error' }))
        }
      })
      req.on('error', () => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'request read error' }))
      })
      return
    }

    if (req.method === 'GET' && path === '/api/whitelist') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(eventBus.readWhitelist()))
      return
    }

    // Operator false-positive feedback loop (Task B2). Distinct from
    // /api/whitelist above: whitelist is an audit trail only (never consulted
    // by the pipeline). This endpoint resolves the buffered event's ORIGINAL
    // prompt text (payload_full) and adds it to the persisted suppression
    // list, so an identical future prompt is downgraded from block to warn by
    // the detection pipeline (see Pipeline.isSuppressed).
    if (req.method === 'POST' && path === '/api/feedback') {
      readBody(req, res, DASHBOARD_BODY_LIMIT, (body) => {
        try {
          let eventId: string | undefined
          try {
            ;({ eventId } = JSON.parse(body || '{}') as { eventId?: string })
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid JSON body' }))
            return
          }
          if (!eventId) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'eventId is required' }))
            return
          }
          const event = eventBus.find(eventId)
          if (!event) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              error: 'event not found: events are held in memory only, so llm-fw forgets them on restart, ' +
                'and it keeps the last ' + config.dashboard.maxEvents + ' blocked ones. Re-send the request and mark the new event.',
            }))
            return
          }
          if (event.action !== 'blocked') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'only blocked events can be suppressed' }))
            return
          }
          const promptText = event.payload_full || event.payload_preview
          if (!promptText) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'event has no payload to suppress' }))
            return
          }
          const entry = event.suppressionKey
            ? suppressionStore.addKey(event.suppressionKey, event.payload_preview || promptText, event.suppressionSource
              ? {
                lines: suppressionLines(promptText, event.suppressionSource),
                stage: event.stage,
                fired: firedLines(promptText, event.suppressionSource, event.stage, config.indirectInstruction),
              }
              : undefined)
            : suppressionStore.add(promptText)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, entry }))
        } catch (err) {
          log.error('/api/feedback handler error', { err: err })
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'internal error' }))
        }
      })
      req.on('error', () => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'request read error' }))
      })
      return
    }

    if (req.method === 'GET' && path === '/api/suppressions') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(suppressionStore.list()))
      return
    }

    // Remove a suppression, e.g. the operator changes their mind. hash is the
    // sha256 identifying the suppressed (normalized) text — see suppressions.ts.
    if (req.method === 'DELETE' && path === '/api/suppressions') {
      const hash = url.searchParams.get('hash') ?? ''
      if (!hash) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'hash query param is required' }))
        return
      }
      const removed = suppressionStore.remove(hash)
      if (!removed) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'no suppression with that hash' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    // Full Google Translate language list, used to populate the playground's
    // language picker.
    if (req.method === 'GET' && path === '/api/languages') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(TRANSLATE_LANGUAGES))
      return
    }

    // Translate the playground's injection text into a target language so the
    // same attack can be exercised across locales. Server-side to dodge CORS.
    if (req.method === 'POST' && path === '/api/translate') {
      readBody(req, res, DASHBOARD_BODY_LIMIT, (body) => { void (async () => {
        try {
          let parsed: { text?: string; target?: string; source?: string }
          try {
            parsed = JSON.parse(body || '{}') as { text?: string; target?: string; source?: string }
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid JSON body' }))
            return
          }
          const { text, target, source } = parsed
          if (!text || !target) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'text and target are required' }))
            return
          }
          const result = await translateText(text, target, source ?? 'auto')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (err) {
          log.error('/api/translate handler error', { err: err })
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'translation request failed' }))
        }
      })() })
      req.on('error', () => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'request read error' }))
      })
      return
    }

    if (req.method === 'GET' && path === '/traffic-events') {
      eventBus.subscribeTraffic(res)
      return
    }

    if (req.method === 'GET' && path === '/api/metrics/traffic') {
      const limit = queryLimit(url.searchParams.get('limit'), 100, 500)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(eventBus.getTrafficMetrics(limit)))
      return
    }

    // Serve the CA certificate so standalone clients can download and trust it.
    // Offered both as an inline view and a forced download (?download).
    if (req.method === 'GET' && (path === '/ca.crt' || path === '/ca.pem')) {
      const caPath = join(getLlmFwDir(), 'ca.crt')
      if (fs.existsSync(caPath)) {
        const caData = fs.readFileSync(caPath)
        const disposition = url.searchParams.has('download')
          ? 'attachment; filename="llm-fw-ca.crt"'
          : 'inline'
        res.writeHead(200, {
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Length': String(caData.length),
          'Content-Disposition': disposition,
        })
        res.end(caData)
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'CA certificate not found — run "llm-fw setup" first' }))
      }
      return
    }

    // Serve the CRL so Windows Schannel can verify revocation status of MITM certs.
    if (req.method === 'GET' && path === '/crl') {
      const crlPath = join(getLlmFwDir(), 'ca.crl')
      if (fs.existsSync(crlPath)) {
        const crlData = fs.readFileSync(crlPath)
        res.writeHead(200, { 'Content-Type': 'application/pkix-crl', 'Content-Length': String(crlData.length) })
        res.end(crlData)
      } else {
        res.writeHead(404)
        res.end()
      }
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Not found' }))
  }

  return dashboardListener(config, handler, opts.requestHeadTimeoutMs)
}

export { DASHBOARD_HTML }


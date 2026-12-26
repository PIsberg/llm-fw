import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { Config, PipelineResult } from '../types.js';
import { Pipeline } from '../detection/pipeline.js';
import { decodeContentEncoding, UnsupportedEncoding } from '../proxy/contentEncoding.js';
import { isTokenCountRequest } from '../proxy/tokenCount.js';
import { bodyCap, decodeCap } from '../proxy/bodyCap.js';
import { idleOnlyWhileRead, limitClientStall } from '../proxy/clientStall.js';
import { SuppressionStore } from '../detection/suppressions.js';
import { EventBus } from '../dashboard/eventBus.js';
import { MetricsRegistry } from '../dashboard/metrics.js';
import { DlpScanner } from '../detection/dlp/scanner.js';
import { getParser, isModelCall } from '../detection/parsers.js';
import { SandboxDetector } from '../detection/sandbox.js';
import { explainBlock, explainGate } from '../detection/explain.js';
import { resolveAuthPolicy, authorizeClient, credentialFromAuthHeader, generateToken, tokenMatches, type AuthPolicy } from '../auth.js';
import { BUILTIN_PROVIDERS, resolveRoute, applyUpstreamAuth, stripCredentialQuery, upstreamHostHeader, type GatewayProvider, type GatewayRoute } from './routes.js';
import { TenantRegistry, type Tenant } from './tenants.js';
import { isObserving } from '../config/config.js';
import { isAuthPath } from '../detection/urlHeuristic.js';
import { createLogger, withRequestId, urlForLog, parseTraceparent } from '../logger.js';
import { ModuleManager } from '../modules/registry.js';
import { tapResponse } from '../modules/responseTap.js';
import { stripUsageChunk } from '../modules/sseUsageStrip.js';
import type { GatewayModuleContext } from '../modules/types.js';
import { createHash, randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import { realtimeProtocolFor, wsRefusal } from '../proxy/websocket.js';
import { relayRealtimeSession, WS_SKIPPED_HEADERS } from '../proxy/realtimeRelay.js';
import { canaryToken, injectCanary, guardCanary } from '../proxy/canary.js';
import { locateDlpFindings, locationSummary } from '../proxy/dlpLocation.js';
import { getLlmFwDir } from '../config/paths.js';
import { sniName } from '../proxy/sni.js';
import { McpScanner } from '../detection/mcp/scanner.js';
import { checkMcpRequest } from '../detection/mcp/requestCheck.js';
import { UrlClassifier } from '../detection/urlHeuristic.js';
import { SessionCostGates, type SessionGates } from '../detection/dos/sessionGates.js';
import { OutputModerationClassifier } from '../detection/outputClassifier.js';
import { ResponseGuard, type ResponseScope } from '../proxy/responseGuard.js';
import { inspectUpstreamResponse, type GatewayResponseInspection } from './responseScan.js';
import { isBatchResultsPath, BATCH_RANGE_HEADERS } from '../proxy/batchResults.js';

const log = createLogger('gateway');

/**
 * Reverse-proxy ("gateway") deployment.
 *
 * The forward proxy inspects traffic by intercepting TLS to the provider, so
 * every client must trust the firewall's CA. The gateway inverts that: it is
 * the endpoint, clients set `base_url` to it, and it speaks to the provider on
 * their behalf. No CA install, which is what makes it usable from a CI
 * container, a Lambda, or a company laptop the developer does not administer.
 *
 * It also lets the operator hold the provider API keys (see applyUpstreamAuth):
 * clients authenticate to the gateway with a token the operator can revoke, and
 * never see the provider credential at all.
 *
 * SCOPE OF THIS IMPLEMENTATION: request-side detection (DLP + the full
 * injection pipeline) runs exactly as it does on the proxy path. The
 * response-side gates are the proxy's (ResponseGuard, EventStreamForward; #875,
 * #973) on JSON, SSE, Bedrock event streams, Cohere line streams and untyped
 * answers (./responseScan.ts). A compressed stream is piped through unread, as
 * the proxy forwards one.
 */
/**
 * The session a request belongs to: its tenant when it has one, else its
 * address (#860). Behind an ingress every tenant arrives from the same
 * address, and keying on it alone shared one tenant's crescendo, probe and
 * module session state with every other.
 */
/**
 * Counts the bytes written to a response, for the token budget (#912): the
 * proxy counts a streamed response at four characters a token too.
 */
function countResponseBytes(res: http.ServerResponse): () => number {
  let bytes = 0;
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => http.ServerResponse;
  const add = (chunk: unknown): void => {
    if (typeof chunk === 'string') bytes += Buffer.byteLength(chunk);
    else if (chunk instanceof Uint8Array) bytes += chunk.byteLength;
  };
  res.write = ((chunk: unknown, ...rest: unknown[]) => {
    add(chunk);
    return write(chunk, ...rest);
  }) as typeof res.write;
  res.end = ((chunk?: unknown, ...rest: unknown[]) => {
    if (typeof chunk !== 'function') add(chunk);
    return end(chunk, ...rest);
  }) as typeof res.end;
  return () => bytes;
}

function sessionKeyFor(req: http.IncomingMessage, tenant: Tenant | null | undefined): string {
  if (tenant) return `tenant:${tenant.id}`;
  return (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
}

export class GatewayServer {
  private server: http.Server;
  private pipeline: Pipeline;
  private readonly ownsPipeline: boolean;
  private readonly sandbox = new SandboxDetector();
  private dlp: DlpScanner;
  // Request-side checks the proxy also runs (#866).
  private mcp: McpScanner;
  private urlClassifier: UrlClassifier;
  private eventBus: EventBus;
  private metrics?: MetricsRegistry | undefined;
  private config: Config;
  private authPolicy: AuthPolicy;
  private providers: Record<string, GatewayProvider>;
  private apiKeys: Record<string, string>;
  private tenants: TenantRegistry;
  private modules: ModuleManager;
  /**
   * Upgraded WebSocket sockets. The http server stops tracking a socket once
   * it is upgraded, but `close()` still waits for it, so without ending them
   * a stop hung for as long as any Realtime session stayed open.
   */
  private sessions = new Set<Duplex>();
  /**
   * The proxy's request-rate quota, token budget and loop detector, one set
   * per tenant, else per client address (#912).
   */
  private costGates: SessionCostGates;
  private outputClassifier: OutputModerationClassifier;
  private readonly ownsClassifier: boolean;
  /** The proxy's response-side gates, run on what the provider answers (#875). */
  private guard: ResponseGuard;

  // `pipeline`, when given, is the caller's (cli/start.ts shares one, #863):
  // this gateway neither initialises nor closes it. `auth.localToken` is the
  // per-user token a loopback caller presents when the gateway holds a
  // provider key (#976); without one a random token is used, so a caller that
  // forgets it gets a custody gateway that trusts no loopback caller.
  constructor(config: Config, eventBus: EventBus, suppressions?: SuppressionStore, metrics?: MetricsRegistry, moduleManager?: ModuleManager, pipeline?: Pipeline, outputClassifier?: OutputModerationClassifier, auth: { localToken?: string } = {}) {
    this.config = config;
    this.eventBus = eventBus;
    this.metrics = metrics;
    this.modules = moduleManager ?? new ModuleManager(config);
    this.ownsPipeline = pipeline === undefined;
    this.pipeline = pipeline ?? new Pipeline(config, partial => eventBus.emit(partial), suppressions);
    this.dlp = new DlpScanner(config.dlp);
    this.mcp = new McpScanner(config, this.dlp);
    this.urlClassifier = new UrlClassifier(config.proxy.urlFilter);
    this.costGates = new SessionCostGates(config.dos);
    // The proxy's, when start.ts passes it, so the model is loaded once (#973).
    this.ownsClassifier = outputClassifier === undefined;
    this.outputClassifier = outputClassifier ?? new OutputModerationClassifier(config.responseScan, config.detection.modelLoadTimeoutMs, config.detection.workerInference === true);
    this.guard = new ResponseGuard(config, eventBus, this.dlp, this.urlClassifier, this.mcp, this.outputClassifier);

    const gw = config.gateway;
    this.providers = { ...BUILTIN_PROVIDERS };
    this.apiKeys = {};
    for (const [slug, entry] of Object.entries(gw?.providers ?? {})) {
      const builtin = BUILTIN_PROVIDERS[slug];
      this.providers[slug] = {
        name: entry.name ?? builtin?.name ?? slug,
        host: entry.host ?? builtin?.host ?? '',
        auth: entry.auth ?? builtin?.auth ?? 'bearer',
        port: entry.port ?? builtin?.port,
        protocol: entry.protocol ?? builtin?.protocol,
      };
      if (entry.apiKey) this.apiKeys[slug] = entry.apiKey;
    }
    // Env keys win over the config file: a container gets its secrets from the
    // environment or a mounted secret, not from a config file baked into an
    // image. LLM_FW_GATEWAY_KEY_ANTHROPIC → slug "anthropic".
    for (const [name, value] of Object.entries(process.env)) {
      if (!name.startsWith('LLM_FW_GATEWAY_KEY_') || !value) continue;
      this.apiKeys[name.slice('LLM_FW_GATEWAY_KEY_'.length).toLowerCase()] = value;
    }

    this.tenants = new TenantRegistry(gw?.tenants);

    // Under key custody a loopback caller spends the operator's provider key,
    // so it presents the local token (#976): loopback carries no user
    // identity, and every account on the machine was the operator. Without a
    // custody key the caller brings its own key, and loopback stays token-free.
    const custody = Object.keys(this.apiKeys).length > 0;
    this.authPolicy = resolveAuthPolicy({
      requireAuth: gw?.requireAuth,
      authToken: gw?.authToken,
      bindHost: gw?.bindHost,
      localToken: custody ? (auth.localToken || generateToken()) : '',
    });

    const tls = gw?.tls;
    // Every log line this request produces carries the same id, however deep
    // in the detection pipeline it is written. An inbound x-request-id is
    // honoured so the id joins up with whatever sent the request; otherwise one
    // is minted here. The id is echoed back, so a caller reporting "my request
    // was blocked" can quote something an operator can grep for. A W3C
    // traceparent's trace and span ids go on the same lines (#874).
    const serve = (req: http.IncomingMessage, res: http.ServerResponse): void => {
      const inbound = (req.headers['x-request-id'] as string | undefined)?.trim();
      const requestId = inbound && inbound.length <= 200 ? inbound : randomUUID();
      res.setHeader('x-request-id', requestId);
      withRequestId(requestId, () => { void this.handle(req, res); }, parseTraceparent(req.headers['traceparent']));
    };

    this.server = tls
      ? https.createServer(
        { cert: fs.readFileSync(tls.certFile), key: fs.readFileSync(tls.keyFile) },
        serve,
      )
      : http.createServer(serve);
    this.server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      this.sessions.add(socket);
      socket.once('close', () => this.sessions.delete(socket));
      this.handleUpgrade(req, socket, head);
    });
  }

  /** Credential clients must present. Printed at startup by cli/start.ts. */
  get auth(): AuthPolicy { return this.authPolicy; }

  /** Slugs that have an operator-held upstream key, for the startup banner. */
  get custodySlugs(): string[] { return Object.keys(this.apiKeys).sort((a, b) => a.localeCompare(b)); }

  /** Configured tenant ids, for the startup banner. */
  get tenantIds(): string[] { return this.tenants.ids; }

  async init(): Promise<void> {
    if (this.ownsPipeline) await this.pipeline.init();
    if (this.ownsClassifier) await this.outputClassifier.init(); // no-op unless responseScan.classifier is enabled
  }

  start(): void {
    const gw = this.config.gateway;
    this.server.listen(gw?.port ?? 8081, gw?.bindHost ?? '127.0.0.1');
  }

  async stop(): Promise<void> {
    for (const socket of this.sessions) socket.destroy();
    await Promise.all([
      new Promise<void>(resolve => this.server.close(() => resolve())),
      this.ownsPipeline ? this.pipeline.close() : Promise.resolve(),
    ]);
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  /** A 502 while one can still be sent, else a closed connection: json() alone left the client waiting. */
  private fail(res: http.ServerResponse, body: unknown): void {
    if (res.headersSent) res.destroy();
    else this.json(res, 502, body);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'https://gateway.local');
      const pathname = url.pathname;

      // Probes answer before auth: a Kubernetes kubelet cannot present a
      // bearer token, and a liveness probe that 401s makes the pod restart
      // forever. They expose no traffic data.
      if (pathname === '/healthz' || pathname === '/livez') {
        return this.json(res, 200, { status: 'ok' });
      }
      if (pathname === '/readyz') {
        const models = this.pipeline.getModelStatus();
        // Ready means detection can actually run. Reporting ready before the
        // embedding model is loaded would let a rollout send traffic to a pod
        // that either blocks on a cold load or scans with fewer stages.
        return models.embedding
          ? this.json(res, 200, { status: 'ready', models })
          : this.json(res, 503, { status: 'loading', models });
      }

      const { tenant, authIsInternal, authorised } = this.authenticate(req);
      if (!authorised) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="llm-fw gateway"');
        return this.json(res, 401, {
          error: 'authentication required',
          detail: 'Present the gateway token as X-Llm-Fw-Key or Authorization: Bearer.',
        });
      }

      const route = resolveRoute(pathname, {
        defaultProvider: this.config.gateway?.defaultProvider ?? 'openai',
        providers: this.providers,
      });
      if (!route) {
        return this.json(res, 404, {
          error: 'no route for path',
          detail: `Use /<provider>/<path> (e.g. /anthropic/v1/messages) or a provider-shaped path. Known providers: ${Object.keys(this.providers).sort((a, b) => a.localeCompare(b)).join(', ')}`,
        });
      }

      if (tenant) {
        // Provider allowlist before quota: refusing a provider this tenant may
        // not use should not consume their request budget.
        if (!this.tenants.allowsProvider(tenant, route.slug)) {
          return this.json(res, 403, {
            error: 'provider not permitted for this tenant',
            tenant: tenant.id,
            provider: route.slug,
            allowed: tenant.providers,
          });
        }
        const quota = this.tenants.charge(tenant, Date.now());
        if (!quota.allowed) {
          res.setHeader('Retry-After', String(quota.retryAfterSeconds));
          this.eventBus.emit({
            stage: 'dos', score: 0, similarity: 0,
            target: route.provider.host, method: req.method ?? 'POST', path: route.upstreamPath,
            payload_preview: `tenant quota exceeded: ${quota.used}/${quota.limit} per minute`,
            payload_full: `tenant ${tenant.id} exceeded ${quota.limit} requests/minute`,
            action: 'blocked', kind: 'dos', dosReason: 'tenant-quota', tenant: tenant.id,
          });
          return this.json(res, 429, {
            error: 'tenant quota exceeded',
            tenant: tenant.id,
            limit_per_minute: quota.limit,
            retry_after_seconds: quota.retryAfterSeconds,
          });
        }
      }

      // The proxy's cost gates, per tenant or address (#912): the request
      // rate and the token budget, before the body is read. Model calls only,
      // as on the proxy.
      const costed = this.config.dos.enabled && isModelCall(req.method, route.upstreamPath);
      const gates = costed ? this.gatesFor(req, tenant) : null;
      if (gates) {
        const refusal = this.checkCost(gates, route, req.method ?? 'POST', tenant);
        if (refusal) {
          if (refusal.retryAfter) res.setHeader('Retry-After', String(refusal.retryAfter));
          return this.json(res, 429, { error: refusal.why, ...(refusal.retryAfter ? { retry_after_seconds: refusal.retryAfter } : {}) });
        }
      }

      let body = await this.readBody(req, res);
      if (body === null) return; // readBody already answered (413 / read error)

      // Decode a compressed body before screening and forward it decoded, as
      // the proxy does: the compressed bytes read as text carry no prompt, so
      // they passed every detector. What cannot be decoded is refused.
      const encoding = req.headers['content-encoding'];
      if (encoding && !/^\s*identity\s*$/i.test(encoding)) {
        try {
          body = decodeContentEncoding(body, encoding, decodeCap(this.config.proxy.maxBodyBytes));
        } catch (err) {
          if (err instanceof UnsupportedEncoding) return this.json(res, 415, { error: `${err.message}; llm-fw cannot inspect it` });
          if (err instanceof RangeError) return this.json(res, 413, { error: 'request body too large once decompressed' });
          return this.json(res, 400, { error: `request body is not valid ${encoding}` });
        }
        delete req.headers['content-encoding'];
      }

      if (gates) gates.quota.addTokens(gates.quota.estimateTokens(body.toString('utf-8')));
      // The loop detector records a body when it checks it, in one step, so
      // a burst of the same body sent at once is counted (security review);
      // the record is withdrawn on every path that does not reach the provider.
      const loop: { text?: string } = {};
      const decision = await this.screen(req, route, body, tenant, loop);
      const forgetLoop = (): void => { if (gates && loop.text !== undefined) gates.loop.forget(loop.text); };
      if (decision.blocked) {
        forgetLoop();
        this.json(res, decision.status, decision.body);
        return;
      }

      // A module may answer the request itself (the response cache), after
      // every gate above has passed it. Otherwise modules that read responses
      // (the usage meter, the cache) see what the client received, captured
      // as it streams through. The context is the one the modules transformed
      // the request with, so a module can tie the response to its own state.
      const moduleCtx = decision.moduleCtx;
      const sent = decision.body.toString('utf-8');
      const answer = moduleCtx ? this.modules.respond(sent, moduleCtx) : undefined;
      if (answer) {
        forgetLoop(); // a stored answer costs nothing
        // A hit is the provider's answer as stored, usage chunk and tool calls
        // included (#871): drop the chunk as the live path does, and learn the calls.
        if (decision.stripStreamUsage) stripUsageChunk(res);
        if (this.pipeline.wantsCalls()) this.pipeline.learnCalls(answer.response);
        // A stored answer that repeated the canary while it only audited is
        // checked on a hit too (#920): it went straight to the client.
        if (this.config.responseScan?.canary?.enabled && !isObserving(this.config.enforcement, tenant?.enforcement)) {
          guardCanary(res, canaryToken(getLlmFwDir()), bodyCap(this.config.proxy.maxBodyBytes), () => this.emitCanary(req, route, tenant), route.upstreamPath);
        }
        // Through the response-side gates under the policy in force now, as a
        // live answer would be (#875); as stored when none is on.
        await this.guard.replayStoredResponse(answer.response, this.responseScope(req, route, tenant), res, true);
        for (const ev of answer.events ?? []) this.eventBus.emitModuleEvent(ev);
        return;
      }
      // Before the tap, so the Usage Meter still sees the usage chunk (#421).
      if (decision.stripStreamUsage) stripUsageChunk(res);
      // Detection reads the response's tool calls too, for the results a
      // Responses API request with previous_response_id sends without them.
      const learnCalls = this.pipeline.wantsCalls();
      const captured = (moduleCtx && this.modules.wantsResponses()) || learnCalls
        ? tapResponse(res, bodyCap(this.config.proxy.maxBodyBytes))
        : null;
      // The system-prompt canary (#552, the proxy's since #539), added after
      // every gate has passed the request. Installed after the tap, so it
      // sees each chunk first and the tap records only what the client got.
      let forwardBody = decision.body;
      let forwardHeaders = decision.headers;
      let canaryAdded: string | null = null;
      // Not for a request that is only observed (#860), the deployment's or
      // its tenant's: observation forwards the request as sent, never refuses.
      if (this.config.responseScan?.canary?.enabled && !isObserving(this.config.enforcement, tenant?.enforcement)) {
        const token = canaryToken(getLlmFwDir());
        const injected = injectCanary(route.upstreamPath, sent, token);
        if (injected !== null) {
          forwardBody = Buffer.from(injected, 'utf-8');
          canaryAdded = token;
          // The watch reads the response, so it must arrive uncompressed.
          forwardHeaders = { ...decision.headers, 'accept-encoding': 'identity' };
          guardCanary(res, token, bodyCap(this.config.proxy.maxBodyBytes), () => this.emitCanary(req, route, tenant), route.upstreamPath);
        }
      }
      // The response-side gates (#875). They read the answer, so it must arrive
      // uncompressed; a provider that compresses anyway is decoded.
      const inspection = this.responseInspection(req, route, tenant, canaryAdded);
      if (inspection) forwardHeaders = { ...forwardHeaders, 'accept-encoding': 'identity' };
      // Withdrawn when the provider refused it, as on the proxy: an SDK
      // retrying a 429 or 529 with the same body is not an agent going round
      // in circles.
      const responseBytes = gates ? countResponseBytes(res) : null;
      try {
        await this.forward(req, res, route, forwardBody, authIsInternal, forwardHeaders, inspection);
      } catch (err) {
        forgetLoop();
        if (moduleCtx && captured) this.modules.observeAnswer(sent, moduleCtx, res, captured, true);
        throw err;
      }
      if (gates && responseBytes) gates.quota.addTokens(Math.ceil(responseBytes() / 4));
      if (res.statusCode >= 400) forgetLoop();
      const response = learnCalls ? captured?.() : null;
      if (response) this.pipeline.learnCalls(response);
      if (moduleCtx && captured) this.modules.observeAnswer(sent, moduleCtx, res, captured);
    } catch (err) {
      log.error(`${req.method} ${urlForLog(req.url)} — ${(err as Error)?.message ?? String(err)}`);
      this.fail(res, { error: 'gateway error' });
    }
  }

  /** The cost gates of a request's session: its tenant's, else its address's (#912). */
  private gatesFor(req: http.IncomingMessage, tenant: Tenant | null): SessionGates {
    return tenant ? this.costGates.forTenant(tenant.id) : this.costGates.forAddress(req.socket.remoteAddress ?? 'unknown');
  }

  /**
   * The request-rate quota and the token budget of one session (#912). Returns
   * the refusal, or null to go on. An observing tenant's is recorded and never
   * refuses.
   */
  private checkCost(gates: SessionGates, route: GatewayRoute, method: string, tenant: Tenant | null): { why: string; retryAfter?: number } | null {
    const q = gates.quota.checkRpm();
    const why = !q.allowed ? 'rate limit exceeded' : gates.quota.sessionExceeded() ? 'session token budget exceeded' : null;
    if (why === null) return null;
    const observing = isObserving(this.config.enforcement, tenant?.enforcement);
    this.eventBus.emit({
      stage: 'dos', score: 100, similarity: 0, target: route.provider.host, method, path: route.upstreamPath,
      payload_preview: why, payload_full: why, action: 'blocked', kind: 'dos', dosReason: why,
      ...(observing ? { enforced: false } : {}), ...(tenant ? { tenant: tenant.id } : {}),
    });
    if (observing) return null;
    return q.allowed ? { why } : { why, retryAfter: q.retryAfterSec };
  }

  /** A response repeated the system-prompt canary; returns whether to withhold it. */
  // Named like every other gateway event (#860): the provider's host, and the
  // upstream path, which holds no query, so no `?key=` credential is stored.
  private emitCanary(req: http.IncomingMessage, route: GatewayRoute, tenant: Tenant | null): boolean {
    const blocked = this.config.responseScan?.canary?.mode === 'block';
    this.eventBus.emit({
      ...(tenant ? { tenant: tenant.id } : {}),
      stage: 'response-canary',
      score: 100,
      similarity: 0,
      target: route.provider.host,
      method: req.method ?? 'POST',
      path: route.upstreamPath,
      payload_preview: `${blocked ? 'Cut' : 'Detected'} a response that repeated the system-prompt canary: the model was reciting its system prompt`,
      // The response is not recorded: it holds the system prompt.
      payload_full: '',
      action: blocked ? 'blocked' : 'warned',
      kind: 'response-exfil',
    });
    return blocked;
  }

  /** The request a response answers, as the response-side gates' events name it (#875). */
  private responseScope(req: http.IncomingMessage, route: GatewayRoute, tenant: Tenant | null): ResponseScope {
    return {
      target: route.provider.host,
      method: req.method ?? 'POST',
      path: route.upstreamPath,
      tenant: tenant?.id,
      observing: isObserving(this.config.enforcement, tenant?.enforcement),
    };
  }

  /** What the answer to this request is inspected with, or null when no response-side gate is on. */
  private responseInspection(req: http.IncomingMessage, route: GatewayRoute, tenant: Tenant | null, canaryAdded: string | null): GatewayResponseInspection | null {
    const parser = getParser(route.upstreamPath) ?? (isBatchResultsPath(route.upstreamPath) ? getParser('/v1/messages') : null);
    const mcpActive = this.config.mcp.enabled && parser !== null;
    const scan = this.config.responseScan?.enabled === true;
    if (!mcpActive && !scan && canaryAdded === null) return null;
    const scope = this.responseScope(req, route, tenant);
    return {
      guard: this.guard,
      scope,
      parser,
      mcpActive,
      holdExfil: scan && !scope.observing && this.config.responseScan?.mode === 'block',
      maxBytes: bodyCap(this.config.proxy.maxBodyBytes),
      decodeCap: decodeCap(this.config.proxy.maxBodyBytes),
      canary: canaryAdded === null ? null : { token: canaryAdded, onLeak: () => this.emitCanary(req, route, tenant) },
    };
  }

  /** Who is calling, from the request's credential. Shared by HTTP and WebSocket upgrades. */
  private authenticate(req: http.IncomingMessage): { tenant: Tenant | null; authIsInternal: boolean; authorised: boolean } {
    // Client credential: a dedicated header first so it never collides with
    // the provider key, falling back to bearer for clients whose SDK only
    // exposes the standard auth header (the key-custody case).
    const dedicated = (req.headers['x-llm-fw-key'] as string | undefined)?.trim();
    const presented = dedicated || credentialFromAuthHeader(req.headers.authorization);
    // A tenant token authenticates on its own. The deployment-wide token
    // keeps working alongside tenants, so adding tenants to an existing
    // gateway never locks out the credential already in use.
    const tenant = this.tenants.resolve(presented);
    // Remember WHERE the gateway's own credential arrived. When it came in
    // `Authorization` — which the docs allow, for SDKs that expose no other
    // header — that header carries an internal firewall secret, not a
    // provider key, and must not be forwarded upstream. Key custody replaces
    // it anyway; with custody OFF nothing else would strip it, and the
    // operator's token would land in a third party's access logs.
    // Only a bearer that IS a gateway credential counts. Any other bearer is
    // the caller's own provider key (OpenAI-style APIs, Claude Code's OAuth
    // login), which custody-off passthrough must forward: stripping it on a
    // local gateway that asks for no token left upstream with no key at all.
    // A configured token counts even when the bind needs none: a caller whose
    // Host does not name loopback (a rebinding page, a reverse proxy on this
    // host) must present it, and it must then be stripped like any other.
    // The local token is a firewall secret too (#976).
    const authIsInternal = !dedicated && (tenant !== null
      || (this.authPolicy.token !== '' && tokenMatches(presented, this.authPolicy.token))
      || (this.authPolicy.localToken !== '' && tokenMatches(presented, this.authPolicy.localToken)));
    const authorised = tenant !== null
      || authorizeClient(this.authPolicy, req.socket.remoteAddress, presented, req.headers.host);
    return { tenant, authIsInternal, authorised };
  }

  /**
   * A WebSocket handshake (#344). The same gates as an HTTP request run first,
   * in the same order: auth, route, the tenant's provider allowlist and quota
   * (one charge per session). Then the OpenAI Realtime API and Gemini Live
   * are relayed with their client messages inspected, exactly as on the
   * proxy; any other WebSocket path answers 501. Key custody covers the
   * handshake like a request: the operator key replaces the caller's, in the
   * headers, the query and the browser-style `openai-insecure-api-key.`
   * subprotocol.
   */
  private handleUpgrade(req: http.IncomingMessage, client: Duplex, head: Buffer): void {
    client.on('error', () => client.destroy());
    const answer = (status: number, reason: string, body: unknown, extra = ''): void => {
      const json = JSON.stringify(body);
      client.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\n${extra}Connection: close\r\n\r\n${json}`);
    };
    try {
      const url = new URL(req.url ?? '/', 'https://gateway.local');
      const { tenant, authIsInternal, authorised } = this.authenticate(req);
      if (!authorised) {
        answer(401, 'Unauthorized', {
          error: 'authentication required',
          detail: 'Present the gateway token as X-Llm-Fw-Key or Authorization: Bearer.',
        }, 'WWW-Authenticate: Bearer realm="llm-fw gateway"\r\n');
        return;
      }
      const route = resolveRoute(url.pathname, {
        defaultProvider: this.config.gateway?.defaultProvider ?? 'openai',
        providers: this.providers,
      });
      if (!route) { answer(404, 'Not Found', { error: 'no route for path' }); return; }
      const protocol = realtimeProtocolFor(route.upstreamPath);
      if (!protocol) {
        const refusal = wsRefusal(route.upstreamPath);
        answer(refusal.status, refusal.reason, { error: 'websocket not inspectable', detail: refusal.detail });
        return;
      }

      if (tenant) {
        if (!this.tenants.allowsProvider(tenant, route.slug)) {
          answer(403, 'Forbidden', {
            error: 'provider not permitted for this tenant', tenant: tenant.id, provider: route.slug, allowed: tenant.providers,
          });
          return;
        }
        const quota = this.tenants.charge(tenant, Date.now());
        if (!quota.allowed) {
          this.eventBus.emit({
            stage: 'dos', score: 0, similarity: 0, target: route.provider.host, method: 'WS', path: route.upstreamPath,
            payload_preview: `tenant quota exceeded: ${quota.used}/${quota.limit} per minute`,
            payload_full: `tenant ${tenant.id} exceeded ${quota.limit} requests/minute`,
            action: 'blocked', kind: 'dos', dosReason: 'tenant-quota', tenant: tenant.id,
          });
          answer(429, 'Too Many Requests', {
            error: 'tenant quota exceeded', tenant: tenant.id, limit_per_minute: quota.limit, retry_after_seconds: quota.retryAfterSeconds,
          }, `Retry-After: ${quota.retryAfterSeconds}\r\n`);
          return;
        }
      }

      // A session counts as one request against the rate and the budget, as
      // on the proxy (#912).
      if (this.config.dos.enabled) {
        const refusal = this.checkCost(this.gatesFor(req, tenant), route, 'WS', tenant);
        if (refusal) {
          answer(429, 'Too Many Requests', { error: refusal.why }, refusal.retryAfter ? `Retry-After: ${refusal.retryAfter}\r\n` : '');
          return;
        }
      }

      // The URL-path exfil check a request runs (#866), on the handshake's
      // path and query too (security review, 2026-11-28).
      if (this.config.proxy.urlFilter.enabled) {
        const fullPath = route.upstreamPath + url.search;
        const verdict = this.urlClassifier.classifyPath(fullPath);
        if (verdict.action === 'block') {
          const observing = isObserving(this.config.enforcement, tenant?.enforcement);
          const event = this.eventBus.emit({
            stage: 'url-filter', score: 100, similarity: 0, target: route.provider.host, method: 'WS', path: route.upstreamPath,
            payload_preview: fullPath.slice(0, 120), payload_full: fullPath,
            action: 'blocked', kind: 'url', urlBlockReason: verdict.reason,
            ...(observing ? { enforced: false } : {}), ...(tenant ? { tenant: tenant.id } : {}),
          });
          if (!observing) {
            answer(this.config.blockStatus ?? 422, 'Unprocessable Entity', explainGate({
              eventId: event.id, error: 'url blocked', stage: 'url-filter', kind: 'url',
              detail: verdict.reason ?? 'exfiltration in the URL', dashboardUrl: this.dashboardUrl(),
            }));
            return;
          }
        }
      }

      const requestHead = this.upgradeRequestHead(req, route, url.search, authIsInternal);
      const plain = route.provider.protocol === 'http';
      const port = route.provider.port ?? (plain ? 80 : 443);
      const upstream = plain
        ? net.connect({ host: route.provider.host, port })
        : tls.connect({ host: route.provider.host, port, servername: sniName(route.provider.host) });
      relayRealtimeSession(
        { config: this.config, pipeline: this.pipeline, dlp: this.dlp, eventBus: this.eventBus, dashboardUrl: () => this.dashboardUrl() },
        {
          protocol, target: route.provider.host, path: route.upstreamPath,
          sessionKey: sessionKeyFor(req, tenant),
          tenant: tenant ? { id: tenant.id, enforcement: tenant.enforcement } : undefined,
        },
        { client, head, upstream, readyEvent: plain ? 'connect' : 'secureConnect', requestHead },
      );
    } catch (err) {
      log.error(`upgrade ${urlForLog(req.url)} — ${(err as Error)?.message ?? String(err)}`);
      answer(502, 'Bad Gateway', { error: 'gateway error' });
    }
  }

  /** The upstream handshake, with key custody applied as forward() applies it to a request. */
  private upgradeRequestHead(req: http.IncomingMessage, route: GatewayRoute, rawQuery: string, authIsInternal: boolean): string {
    const operatorKey = this.apiKeys[route.slug];
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || name === 'x-llm-fw-key' || WS_SKIPPED_HEADERS.has(name)) continue;
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    if (authIsInternal) delete headers['authorization'];
    const outbound = applyUpstreamAuth(headers, route, operatorKey);
    // A browser cannot set headers, so OpenAI takes its key as a subprotocol.
    // Under custody that is a caller credential like any other, and goes.
    if (operatorKey && outbound['sec-websocket-protocol']) {
      const kept = outbound['sec-websocket-protocol'].split(',').map(p => p.trim())
        .filter(p => p && !p.startsWith('openai-insecure-api-key.'));
      if (kept.length) outbound['sec-websocket-protocol'] = kept.join(', ');
      else delete outbound['sec-websocket-protocol'];
    }
    const query = operatorKey ? stripCredentialQuery(rawQuery) : rawQuery;
    const lines = [`GET ${route.upstreamPath}${query} HTTP/1.1`, `host: ${upstreamHostHeader(route.provider)}`];
    for (const [k, v] of Object.entries(outbound)) lines.push(`${k}: ${v}`);
    return lines.join('\r\n') + '\r\n\r\n';
  }

  /** Buffer the request body under the configured cap. Null means answered. */
  private readBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<Buffer | null> {
    const cap = bodyCap(this.config.proxy.maxBodyBytes);
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      // Latch. Draining means more 'data' events arrive AFTER the refusal, and
      // without this every one of them re-entered the branch below and called
      // setHeader on a response already sent, which throws.
      let refused = false;
      req.on('data', (chunk: Buffer) => {
        if (refused) return;
        size += chunk.length;
        if (size > cap) {
          refused = true;
          // Announce the close, answer, and only then tear down. Destroying the
          // request socket the instant the 413 was written could cut the answer
          // off before it flushed, and on a keep-alive client it poisoned the
          // pooled socket: the NEXT, unrelated request on that connection failed
          // with ECONNRESET instead of being served. `Connection: close` tells
          // the client not to reuse it, and pausing stops us reading the rest of
          // the upload without killing the response in flight.
          this.json(res, 413, { error: 'request body too large', limit_bytes: cap });
          // Drain the rest and keep the connection. Two earlier attempts failed
          // for the same underlying reason: the client is still uploading when
          // we refuse, so anything that ends the socket early resets it before
          // it can read the answer, and it sees a transport error instead of
          // the 413 this is documented to return. Pausing and destroying did
          // that; so did `Connection: close`, because Node closes the socket
          // once the response is written no matter how patiently we drain.
          //
          // So: read and discard, and let the connection live. The client
          // finishes its write, reads the status, and the socket stays usable.
          // Nothing is buffered, so the memory bound the cap exists for is
          // intact, and the timer bounds the other half of that same DoS: an
          // upload that never ends.
          req.resume();
          const cutoff = setTimeout(() => req.destroy(), GatewayServer.DRAIN_TIMEOUT_MS);
          cutoff.unref();
          const stopDraining = (): void => { clearTimeout(cutoff); };
          req.once('end', stopDraining);
          req.once('error', stopDraining);
          resolve(null);
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => {
        this.json(res, 400, { error: 'request read error' });
        resolve(null);
      });
    });
  }

  /**
   * Run the request-side detection stages. Returns either a block response or
   * the (possibly DLP-redacted) body to forward.
   */
  private async screen(
    req: http.IncomingMessage,
    route: GatewayRoute,
    original: Buffer,
    tenant: Tenant | null,
    /** Set to the text the loop detector recorded, for the caller to withdraw. */
    loop: { text?: string } = {},
  ): Promise<{ blocked: true; status: number; body: unknown } | { blocked: false; body: Buffer; moduleCtx: GatewayModuleContext | null; headers?: Record<string, string>; stripStreamUsage?: boolean }> {
    const method = req.method ?? 'POST';
    const path = route.upstreamPath;
    const target = route.provider.host;
    const sessionKey = sessionKeyFor(req, tenant);
    const dashboardUrl = this.dashboardUrl();
    let bodyBuf = original;
    let text = bodyBuf.toString('utf-8');
    // Request headers the modules ask for upstream (#411); an observed
    // request goes as the client sent it, headers included.
    let moduleHeaders: Record<string, string> | undefined;
    // Set when the stream usage reporter asked for usage the client did not (#421).
    let stripStreamUsage = false;

    // Whether THIS request is only being observed. The deployment-wide setting
    // is not enough: a tenant can observe while the rest of the deployment
    // enforces, and every gate below has to honour that or the guarantee is
    // per-detector rather than total.
    const observing = isObserving(this.config.enforcement, tenant?.enforcement);
    const tenantTag = tenant ? { tenant: tenant.id } : {};
    const observedTag = observing ? { enforced: false } : {};

    // Outbound URL exfiltration in the path and query, as the proxy screens
    // it before reading the body (#866: the gateway skipped it).
    if (this.config.proxy.urlFilter.enabled) {
      const q = (req.url ?? '').indexOf('?');
      const fullPath = path + (q === -1 ? '' : (req.url ?? '').slice(q));
      const verdict = this.urlClassifier.classifyPath(fullPath);
      if (verdict.action === 'block') {
        const event = this.eventBus.emit({
          stage: 'url-filter', score: 100, similarity: 0,
          target, method, path,
          payload_preview: fullPath.slice(0, 120), payload_full: fullPath,
          action: 'blocked', kind: 'url', urlBlockReason: verdict.reason,
          ...observedTag, ...tenantTag,
        });
        if (!observing) {
          return {
            blocked: true, status: this.config.blockStatus ?? 422,
            body: explainGate({
              eventId: event.id, error: 'url blocked',
              stage: 'url-filter', kind: 'url', detail: verdict.reason ?? 'exfiltration in the URL', dashboardUrl,
            }),
          };
        }
      }
    }

    const moduleCtx = this.moduleContext(req, route, tenant);
    if (moduleCtx) {
      const modRes = await this.modules.transformRequest(text, moduleCtx);
      if (modRes.modified && !observing) {
        text = modRes.body;
        bodyBuf = Buffer.from(text, 'utf-8');
        if (Object.keys(modRes.headers).length > 0) moduleHeaders = modRes.headers;
        stripStreamUsage = moduleCtx.stripStreamUsage === true;
      }
      if (modRes.events && modRes.events.length > 0) {
        for (const ev of modRes.events) {
          this.eventBus.emitModuleEvent(ev);
        }
      }
    }

    // DLP — same scoping as the proxy: only requests a parser recognises, and
    // token-counting requests, which carry the same conversation; binary
    // uploads are not scanned as if they were prompts.
    if (this.config.dlp.enabled && (getParser(path) !== null || isTokenCountRequest(path))) {
      const findings = this.dlp.scan(text);
      const firstFinding = findings[0];
      if (firstFinding) {
        const types = Array.from(new Set(findings.map(f => f.type)));
        // Where each match was, masked; never the secret (#702).
        const dlpLocations = locateDlpFindings(getParser(path), text, findings);
        const summary = types.join(', ') + locationSummary(dlpLocations);
        // Observation must not refuse the request and must not rewrite it
        // either: 'redact' alters the body the client sent, which is exactly
        // what an observing tenant is promised will not happen.
        const mode = observing ? 'audit' : this.config.dlp.mode;
        const event = this.eventBus.emit({
          stage: 'dlp', score: 100, similarity: 0,
          target, method, path,
          payload_preview: summary, payload_full: summary,
          action: this.config.dlp.mode === 'block' ? 'blocked' : 'warned',
          kind: 'dlp', dlpType: firstFinding.type, dlpLocations,
          ...observedTag, ...tenantTag,
        });
        if (mode === 'block') {
          return {
            blocked: true, status: this.config.blockStatus ?? 422,
            body: explainGate({
              eventId: event.id, error: 'sensitive data detected',
              stage: 'dlp', kind: 'dlp', detail: types.join(', '), dashboardUrl,
            }),
          };
        }
        if (mode === 'redact') {
          text = this.dlp.redact(text, findings);
          bodyBuf = Buffer.from(text, 'utf-8');
        }
      }
    }

    // The loop detector, per tenant or address (#912), on the text DLP
    // left: an agent resending the identical body trips it.
    if (this.config.dos.enabled && this.config.dos.loopDetectionEnabled && isModelCall(req.method, path)) {
      const detector = this.gatesFor(req, tenant).loop;
      if (detector.isLooping(text)) {
        // A digest, not the body: a gateway's events are read by its
        // operators, and the body is the tenant's (security review).
        const summary = `the same request body four times in 10 s (${text.length} chars, sha256 ${createHash('sha256').update(text).digest('hex').slice(0, 16)})`;
        this.eventBus.emit({
          stage: 'dos', score: 100, similarity: 0, target, method, path,
          payload_preview: summary, payload_full: summary,
          action: 'blocked', kind: 'dos', dosReason: 'Agent Loop Detected',
          ...observedTag, ...tenantTag,
        });
        if (!observing) return { blocked: true, status: 429, body: { error: 'Agent Loop Detected' } };
      }
      detector.record(text);
      loop.text = text;
    }

    // MCP request checks, shared with the proxy (#866: the gateway ran none,
    // so a blocked tool definition reached the provider).
    const mcpParser = getParser(path);
    if (mcpParser) {
      const checked = checkMcpRequest(mcpParser, text, this.mcp, id => this.pipeline.learnedCall(id)?.name);
      let refusalEventId = '';
      for (const e of checked.events) {
        const stored = this.eventBus.emit({ ...e, target, method, path, ...(e.action === 'blocked' ? observedTag : {}), ...tenantTag });
        if (e.action === 'blocked') refusalEventId = stored.id;
      }
      if (checked.refusal !== null && !observing) {
        return {
          blocked: true, status: this.config.blockStatus ?? 422,
          body: explainGate({
            eventId: refusalEventId, error: checked.refusal,
            stage: 'mcp-filter', kind: 'mcp', detail: checked.refusal, dashboardUrl,
          }),
        };
      }
    }

    const started = Date.now();
    // Capture the id of the event THIS run stored, so the client is pointed at
    // the record that actually describes their request. Reading the most recent
    // event from the shared ring would attribute the wrong id under concurrent
    // traffic — exactly when someone is trying to trace a block.
    let eventId = 'unknown';
    let result: PipelineResult;
    try {
      // inspect(): a blocked tool result is withheld from the body rather than
      // refusing the request (detection.surfaces.tool_result.onBlock).
      // Which agent sent this, read from the User-Agent as the proxy reads it.
      // Without it every client-aware rule was skipped on the gateway: Claude
      // Code's own reminders, markup tags and notices were scored as typed text,
      // and its attribution reminder blocked at 99.7% (found live).
      const sb = this.sandbox.detect(req.headers['user-agent'], req.socket.remoteAddress);
      const inspectMeta = {
        target, method, path, sessionKey,
        sandboxClient: sb.client, isSandboxed: sb.sandboxed, sandboxConfidence: sb.confidence,
        onEvent: (e: { id: string }) => { eventId = e.id; },
        // Per-tenant enforcement: one team can run in observation while the rest
        // of the deployment enforces — how a team gets onboarded without either
        // eating day-one false positives or the firewall being turned down for
        // everyone. Also stamps tenant attribution onto every event this emits.
        ...(tenant ? { enforcement: tenant.enforcement, tenant: tenant.id } : {}),
      };
      let inspected = await this.pipeline.inspect(path, text, inspectMeta);
      // A module's reference to a tool result detection just withheld leads
      // the model to a notice: restore it and scan again (#708), as the proxy does.
      if (inspected.withheld > 0 && moduleCtx && !moduleCtx.dryRun) {
        const restored = this.modules.restoreWithheld(inspected.body, moduleCtx);
        if (restored !== undefined) inspected = { ...(await this.pipeline.inspect(path, restored, inspectMeta)), withheld: inspected.withheld };
      }
      result = inspected.result;
      if (inspected.withheld > 0) {
        text = inspected.body;
        bodyBuf = Buffer.from(text, 'utf-8');
      }
    } catch (err) {
      // detection.failMode, honoured here rather than left to the outer catch.
      // A throw inside the pipeline is a BUG in detection, not a verdict about
      // the request, and the operator has already said which way they want that
      // resolved — the forward proxy reads the same setting. Letting it fall
      // through to a blanket 502 would ignore an availability decision the Helm
      // chart explicitly documents, on the deployment that chart ships.
      this.metrics?.recordScan('gateway', Date.now() - started);
      const message = (err as Error)?.message ?? String(err);
      const failOpen = this.config.detection.failMode === 'open';
      const event = this.eventBus.emit({
        stage: 'none', score: 0, similarity: 0,
        target, method, path,
        payload_preview: `Detection pipeline error — failing ${failOpen ? 'OPEN, forwarded' : 'CLOSED, blocked'}: ${message}`.slice(0, 220),
        payload_full: (err as Error)?.stack ?? message,
        action: failOpen ? 'warned' : 'blocked',
        kind: 'error',
        ...tenantTag,
      });
      log.error(`pipeline error on ${method} ${path}: ${message}`);
      if (failOpen) return { blocked: false, body: bodyBuf, moduleCtx, ...(moduleHeaders ? { headers: moduleHeaders } : {}), ...(stripStreamUsage ? { stripStreamUsage } : {}) };
      return {
        blocked: true, status: this.config.blockStatus ?? 422,
        body: explainGate({
          eventId: event.id, error: 'detection unavailable',
          stage: 'none', kind: 'error', detail: message, dashboardUrl,
          remediation: 'The firewall could not scan this request and is configured to fail closed. Set detection.failMode="open" to forward unscanned instead.',
        }),
      };
    }
    this.metrics?.recordScan('gateway', Date.now() - started);

    if (result.action === 'block') {
      return {
        blocked: true, status: this.config.blockStatus ?? 422,
        body: explainBlock({ eventId, result, dashboardUrl }),
      };
    }

    return { blocked: false, body: bodyBuf, moduleCtx, ...(moduleHeaders ? { headers: moduleHeaders } : {}), ...(stripStreamUsage ? { stripStreamUsage } : {}) };
  }

  /** What the module pipeline sees of a request; null when modules do not run on it. */
  private moduleContext(req: http.IncomingMessage, route: GatewayRoute, tenant: Tenant | null): GatewayModuleContext | null {
    const parser = getParser(route.upstreamPath);
    if (!this.config.modules?.enabled || parser === null || parser.independentRequests) return null;
    return {
      target: route.provider.host,
      method: req.method ?? 'POST',
      path: route.upstreamPath,
      isLlmRequest: true,
      parser,
      sessionKey: sessionKeyFor(req, tenant),
      tenant: tenant?.id,
      headers: req.headers,
      url: req.url,
      dryRun: isObserving(this.config.enforcement, tenant?.enforcement),
    };
  }

  /** Dashboard base URL for block remediation hints, when it is reachable. */
  private dashboardUrl(): string | undefined {
    const d = this.config.dashboard;
    if (!d) return undefined;
    const host = d.bindHost && d.bindHost !== '0.0.0.0' ? d.bindHost : '127.0.0.1';
    return `http://${host}:${d.port}`;
  }

  /**
   * How long to keep discarding a body we have already refused, so the
   * client can finish writing and read the 413 rather than being reset.
   */
  private static readonly DRAIN_TIMEOUT_MS = 10_000;

  /** Hop-by-hop headers, plus the ones we recompute for the upstream call. */
  private static readonly STRIPPED_HEADERS = new Set([
    'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade',
    'proxy-connection', 'proxy-authorization', 'proxy-authenticate',
    'host', 'content-length', 'x-llm-fw-key',
  ]);

  /**
   * Hand the provider's answer to the client. Never rejects: it runs from the
   * callback of the upstream's response, where anything thrown (a check that
   * fails, a status Node will not write) would end the process. An error ends
   * this answer, and the upstream with it.
   */
  private async deliver(upRes: http.IncomingMessage, res: http.ServerResponse, route: GatewayRoute, inspection: GatewayResponseInspection | null): Promise<void> {
    try {
      const inspected = inspection ? inspectUpstreamResponse(upRes, res, inspection) : null;
      if (inspected) { await inspected; return; }
      const done = new Promise<void>((resolve) => {
        upRes.on('end', () => resolve());
        upRes.on('error', () => { res.destroy(); resolve(); });
      });
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      // Piped, not buffered: a streaming completion must reach the client
      // token by token, exactly as the provider emitted it.
      upRes.pipe(res);
      await done;
    } catch (err) {
      log.error(`response from ${route.provider.host}${route.upstreamPath} failed: ${(err as Error)?.message ?? String(err)}`);
      upRes.on('error', () => undefined); // the abort below, if nothing listens yet
      this.fail(res, { error: 'response inspection failed' });
      upRes.destroy();
    }
  }

  private async forward(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: GatewayRoute,
    body: Buffer,
    /** True when the gateway consumed `Authorization` as its OWN credential. */
    authIsInternal: boolean,
    /** Request headers a module asked for (lower-case names), each replacing the client's. */
    extraHeaders?: Record<string, string>,
    /** The response-side gates to run on the answer, or null to pipe it untouched. */
    inspection?: GatewayResponseInspection | null,
  ): Promise<void> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (GatewayServer.STRIPPED_HEADERS.has(name) || value === undefined) continue;
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    for (const [name, value] of Object.entries(extraHeaders ?? {})) {
      if (!GatewayServer.STRIPPED_HEADERS.has(name)) headers[name] = value;
    }
    // A part of a results file starts inside a line, which nothing can read (#1081).
    if (inspection && isBatchResultsPath(route.upstreamPath)) for (const name of BATCH_RANGE_HEADERS) delete headers[name];
    headers['host'] = upstreamHostHeader(route.provider);
    if (body.length) headers['content-length'] = String(body.length);
    // Drop the internal credential before it can leave the building. Only when
    // the gateway actually consumed this header itself: a client that
    // authenticated with X-Llm-Fw-Key and sent its OWN provider key in
    // Authorization still needs that key forwarded in custody-off mode.
    if (authIsInternal) delete headers['authorization'];

    const operatorKey = this.apiKeys[route.slug];
    const outbound = applyUpstreamAuth(headers, route, operatorKey);

    // Custody has to cover the URL as well as the headers. Google documents its
    // credential as `?key=`, Azure OpenAI accepts `?api-key=`: a caller who put
    // their own key there reached the provider on it, with the operator's key
    // sitting unused in a header beside it. Only when the operator actually
    // holds the key — with custody off, the client's own credential is exactly
    // what should be forwarded, in the URL as in the header.
    const rawQuery = req.url?.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const query = (operatorKey && !isAuthPath(route.upstreamPath)) ? stripCredentialQuery(rawQuery) : rawQuery;

    const transport = route.provider.protocol === 'http' ? http : https;
    const port = route.provider.port ?? (route.provider.protocol === 'http' ? 80 : 443);

    // Node's global agent keeps upstream connections alive (the default since
    // Node 19), so a request usually goes on the connection the last one to
    // this provider used. One the provider closed while it sat idle fails
    // before any byte of the answer: `retried` sends the request once more,
    // on a new connection, as the proxy does with proxy.upstreamKeepAlive
    // (#670, #842). The provider may then see it twice, if it dropped it
    // after reading it.
    const send = (retried: boolean): Promise<void> => new Promise<void>((resolve) => {
      let answered = false;
      // Set once this attempt has answered or abandoned the client (a timeout,
      // the client gone): the 'socket hang up' that destroy() raises after it
      // must not send the request again.
      let settled = false;
      const upstream = transport.request(
        {
          host: route.provider.host,
          port,
          method: req.method,
          path: route.upstreamPath + query,
          headers: outbound,
          timeout: this.config.proxy.upstreamTimeoutMs,
          // The retry takes no kept connection: another one may be as stale.
          ...(retried ? { agent: false } : {}),
        },
        (upRes) => {
          answered = true;
          // A client that stops reading pauses the provider's connection,
          // which must not count as the provider's silence (#1087).
          idleOnlyWhileRead(upRes, this.config.proxy.upstreamTimeoutMs);
          limitClientStall(res, this.config.proxy.upstreamTimeoutMs, (ms) => {
            log.warn(`client took nothing of the answer from ${route.provider.host} for ${ms}ms: closed`);
          });
          void this.deliver(upRes, res, route, inspection ?? null).then(resolve);
        },
      );
      // Once the client has the response headers, a 504 or 502 can no longer
      // be written: end its connection so it sees a cut stream, not a hang
      // (#531). json() alone returns silently when headers were sent.
      upstream.on('timeout', () => {
        settled = true;
        upstream.destroy();
        if (res.headersSent) res.destroy();
        else this.json(res, 504, { error: 'upstream timeout', upstream: route.provider.host });
        resolve();
      });
      upstream.on('error', (err) => {
        res.off('close', onClientClose);
        if (!settled && !answered && !retried && upstream.reusedSocket && !res.headersSent && !res.destroyed) {
          log.warn(`upstream ${route.provider.host} — kept connection failed before answering (${err.message}), sending again`);
          resolve(send(true));
          return;
        }
        log.error(`upstream ${route.provider.host} — ${err.message}`);
        if (res.headersSent) res.destroy();
        else this.json(res, 502, { error: 'upstream request failed', upstream: route.provider.host });
        resolve();
      });
      // The client went away. Nothing can read the rest, and the provider bills
      // for every token it goes on generating.
      const onClientClose = (): void => { settled = true; upstream.destroy(); resolve(); };
      res.once('close', onClientClose);
      if (body.length) upstream.write(body);
      upstream.end();
    });
    await send(false);
  }
}

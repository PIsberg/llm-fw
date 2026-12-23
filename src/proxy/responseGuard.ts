/**
 * The response-side gates, shared by the forward proxy and the gateway
 * (#875): the MCP tool-invocation gate on a response, the exfil scan, the
 * tool-call argument scan (secrets, exfil URLs, memory-poisoning writes) and
 * the harm scan. Each surface owns its transport (raw sockets on the proxy,
 * Node's http client on the gateway) and calls these with a ResponseScope
 * naming the request, so the events and the block-or-audit decision come out
 * the same on both. Moved out of ProxyServer unchanged.
 */
import type http from 'node:http'
import type { Config, PayloadParser, BlockEvent } from '../types.js'
import type { EventBus } from '../dashboard/eventBus.js'
import type { UrlClassifier } from '../detection/urlHeuristic.js'
import type { DlpScanner } from '../detection/dlp/scanner.js'
import type { McpScanner } from '../detection/mcp/scanner.js'
import type { OutputModerationClassifier } from '../detection/outputClassifier.js'
import { getParser, CohereParser } from '../detection/parsers.js'
import { createEventStreamGate, type BinaryGate } from '../detection/mcp/eventStreamGate.js'
import { inspectJsonResponse, rewriteBlockedJsonResponse, createSseGate, type SseGate, type ToolDecision } from '../detection/mcp/responseGate.js'
import { scanResponseExfil, neutralizeExfil, scanJsonTextFields, neutralizeJsonExfil, type ExfilFinding } from '../detection/responseExfil.js'
import { detectHarmfulCompliance } from '../detection/responseHarm.js'
import { extractToolCallsFromJson, extractToolCallsFromSse, scanToolCallsForExfil, scanToolCallsForMemoryPoisoning, serializeToolArgs, type ScannedToolCall } from '../detection/toolUseScan.js'
import { writeCapturedResponse, type CapturedResponse } from '../modules/responseTap.js'
import { decodeContentEncoding } from './contentEncoding.js'
import { decodeCap } from './bodyCap.js'
import { sseStreamText } from './canary.js'
import { ExfilStreamHold } from './streamExfil.js'

/** The request a response answers, as its events name it. */
export interface ResponseScope {
  /** The provider host the event names. */
  target: string
  method: string
  path: string
  /** The gateway tenant the request authenticated as, if any. */
  tenant?: string | undefined
  /**
   * True when the deployment, or the tenant, only observes (#860): every gate
   * reports, none blocks. Read per request, never cached.
   */
  observing: boolean
}

export class ResponseGuard {
  constructor(
    private readonly config: Config,
    private readonly eventBus: EventBus,
    private readonly dlp: DlpScanner,
    private readonly urlClassifier: UrlClassifier,
    private readonly mcp: McpScanner,
    private readonly outputClassifier: OutputModerationClassifier,
  ) {}

  /** The MCP policy for this request; one that is only observed blocks nothing. */
  private mcpFor(scope: ResponseScope): McpScanner {
    return scope.observing ? this.mcp.forObserver() : this.mcp
  }

  /** The MCP gate for a Bedrock event stream (#882), or null on another path. */
  openEventStreamGate(scope: ResponseScope): BinaryGate | null {
    return createEventStreamGate(scope.path, this.mcpFor(scope))
  }

  /** The MCP gate for a stream, under this guard's scanner. */
  openSseGate(parser: PayloadParser, scope: ResponseScope): SseGate {
    return createSseGate(parser, this.mcpFor(scope), scope.path)
  }

  private emit(scope: ResponseScope, ev: Omit<BlockEvent, 'id' | 'timestamp'>): void {
    this.eventBus.emit(scope.tenant ? { ...ev, tenant: scope.tenant } : ev)
  }

  gateSse(gate: SseGate, text: string, res: http.ServerResponse, scope: ResponseScope): number {
    const { forward, decisions } = gate.push(text)
    this.reportGateDecisions(decisions, forward, scope)
    if (forward) { res.write(Buffer.from(forward, 'utf8')); return Buffer.byteLength(forward) }
    return 0
  }

  /** Report a stream gate's tool decisions as MCP events. */
  reportGateDecisions(decisions: ToolDecision[], forward: string, scope: ResponseScope): void {
    for (const d of decisions) {
      if (d.action === 'block') {
        const preview = d.reason ? `Blocked tool invocation: ${d.toolName} (${d.reason})` : `Blocked tool invocation: ${d.toolName}`
        this.emitMcp('blocked', preview, forward, scope, d.toolName, d.reason)
      } else if (d.audit) {
        const preview = d.reason ? `Audit: would block ${d.toolName} (${d.reason})` : `Audit: would block ${d.toolName}`
        this.emitMcp('warned', preview, forward, scope, d.toolName, d.reason)
      } else {
        this.emitMcp('passed', `Tool invoked by LLM: ${d.toolName}`, forward, scope, d.toolName)
      }
    }
  }

  emitMcp(action: 'blocked' | 'warned' | 'passed', preview: string, full: string, scope: ResponseScope, toolName?: string, mcpRule?: string): void {
    this.emit(scope, {
      stage: 'mcp-filter',
      score: action === 'blocked' ? 100 : action === 'warned' ? 50 : 0,
      similarity: 0,
      target: scope.target,
      method: scope.method,
      path: scope.path,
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
  runResponseExfilScan(text: string, scope: ResponseScope, canNeutralize: boolean): string | null {
    if (!this.config.responseScan?.enabled) return null
    const findings = scanResponseExfil(text, this.isExfilDestination)
    if (!findings.length) return null
    const block = this.gateMode(scope, this.config.responseScan.mode) === 'block' && canNeutralize
    this.emitExfil(findings, block, scope)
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
  auditSseExfil(sseText: string, scope: ResponseScope): void {
    if (!this.config.responseScan?.enabled) return
    const assembled = sseStreamText(sseText)
    const whole = scanResponseExfil(assembled, this.isExfilDestination)
    const raw = scanResponseExfil(sseText, this.isExfilDestination)
      .filter(f => !assembled.includes(f.url.split('"')[0] ?? f.url))
    if (whole.length || raw.length) this.emitExfil([...whole, ...raw], false, scope)
  }

  readonly isExfilDestination = (hostname: string, path: string): boolean =>
    this.urlClassifier.classifyDetailed(hostname, path).action === 'block'

  /**
   * The exfil scan of a buffered JSON body: the raw body, then its decoded
   * text fields, which is where markup a serializer escaped (Go's `\u003cimg`)
   * becomes a tag again (#580). Returns the body to forward.
   */
  runJsonExfilScan(text: string, scope: ResponseScope): string {
    if (!this.config.responseScan?.enabled) return text
    const raw = scanResponseExfil(text, this.isExfilDestination)
    const fields = scanJsonTextFields(text, this.isExfilDestination, raw)
    if (!raw.length && !fields.length) return text
    const block = this.gateMode(scope, this.config.responseScan.mode) === 'block'
    this.emitExfil([...raw, ...fields], block, scope)
    if (!block) return text
    return neutralizeJsonExfil(text, this.isExfilDestination, raw)
  }

  emitExfil(findings: readonly ExfilFinding[], block: boolean, scope: ResponseScope): void {
    for (const f of findings) {
      this.emit(scope, {
        stage: 'response-exfil',
        score: 100,
        similarity: 0,
        target: scope.target,
        method: scope.method,
        path: scope.path,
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
  async runResponseHarmScan(text: string, scope: ResponseScope, canBlock: boolean): Promise<boolean> {
    if (!this.config.responseScan?.enabled) return false

    if (this.config.responseScan.harmfulCompliance !== false) {
      const finding = detectHarmfulCompliance(text)
      if (finding) {
        this.emit(scope, {
          stage: 'none',
          score: 0,
          similarity: 0,
          target: scope.target,
          method: scope.method,
          path: scope.path,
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
        const block = this.gateMode(scope, this.config.responseScan.mode) === 'block' && canBlock
        this.emit(scope, {
          stage: 'none',
          score: Math.round(verdict.score * 100),
          similarity: 0,
          target: scope.target,
          method: scope.method,
          path: scope.path,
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
   * A gate's mode as it applies now: `audit` whenever the deployment observes
   * (#860). `applyObserveMode` relaxes every mode at start and on reload, but
   * `config.enforcement` is the switch, so a gate reads it on every request
   * rather than trusting each mode to have been rewritten.
   */
  gateMode<M extends string>(scope: ResponseScope, mode: M | undefined): M | 'audit' | undefined {
    return scope.observing ? 'audit' : mode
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
  runToolUseScan(calls: ScannedToolCall[], scope: ResponseScope, canBlock: boolean): boolean {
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
      const memBlockMode = this.gateMode(scope, this.config.memoryPoisoning.mode) === 'block' && canBlock
      for (const f of memFindings) {
        this.emit(scope, {
          stage: 'memory-poisoning',
          score: 100,
          similarity: 0,
          target: scope.target,
          method: scope.method,
          path: scope.path,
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

    const block = this.gateMode(scope, cfg?.mode ?? 'audit') === 'block' && canBlock
    for (const f of findings) {
      const parts: string[] = []
      if (f.dlpFindings.length) parts.push(`secrets: ${[...new Set(f.dlpFindings.map(d => d.label))].join(', ')}`)
      if (f.urlFindings.length) parts.push(`exfil URL: ${f.urlFindings.map(u => u.url).join(', ')}`)
      this.emit(scope, {
        stage: 'none',
        score: 100,
        similarity: 0,
        target: scope.target,
        method: scope.method,
        path: scope.path,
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
   * A complete, decoded JSON answer through the response-side gates: MCP
   * tool-invocation policy (blocked calls rewritten out), the exfil scan
   * (neutralized in block mode), the tool-call argument scan and the harm
   * scan (either may withhold the body). Returns the body to forward, or what
   * withheld it.
   */
  async inspectJson(text: string, scope: ResponseScope, parser: PayloadParser | null, mcpActive: boolean): Promise<{ body: string } | { withheld: { error: string; kind: string } }> {
    let finalBody = text
    if (mcpActive && parser) {
      const { decisions, blockedNames } = inspectJsonResponse(text, parser, this.mcpFor(scope))
      for (const d of decisions) {
        if (d.action === 'block') {
          this.emitMcp('blocked', d.reason ? `Blocked tool invocation: ${d.toolName} (${d.reason})` : `Blocked tool invocation: ${d.toolName}`, text, scope, d.toolName, d.reason)
        } else if (d.audit) {
          this.emitMcp('warned', d.reason ? `Audit: would block ${d.toolName} (${d.reason})` : `Audit: would block ${d.toolName}`, text, scope, d.toolName, d.reason)
        } else {
          this.emitMcp('passed', `Tool invoked by LLM: ${d.toolName}`, text, scope, d.toolName)
        }
      }
      if (blockedNames.size > 0) finalBody = rewriteBlockedJsonResponse(finalBody, blockedNames)
    }

    // Response-exfil scan on the buffered body → can neutralize when mode=block.
    finalBody = this.runJsonExfilScan(finalBody, scope)
    // Tool-call argument exfil scan (Task C1): DLP + URL-classifier over
    // the serialized arguments of every tool call the model emitted.
    // Buffered body → bytes not yet sent, so block mode can withhold it.
    const toolCalls = parser ? extractToolCallsFromJson(finalBody, parser) : []
    const toolUseBlock = this.runToolUseScan(toolCalls, scope, true)
    // Response-harm scan: audit-only regex compliance layer + opt-in
    // output classifier. Buffered body → the classifier layer may block.
    const harmBlock = await this.runResponseHarmScan(finalBody, scope, true)
    if (toolUseBlock || harmBlock) {
      return {
        withheld: {
          error: harmBlock ? 'response blocked by output moderation' : 'response blocked by tool-call exfiltration guard',
          kind: harmBlock ? 'response-harm' : 'tool-use-exfil',
        },
      }
    }
    return { body: finalBody }
  }

  /** A complete, decoded JSON response, delivered as inspectJson() leaves it. Returns the bytes written. */
  async deliverInspectedJson(text: string, status: number, headers: Record<string, string | string[]>, scope: ResponseScope, res: http.ServerResponse, parser: PayloadParser | null, mcpActive: boolean): Promise<number> {
    const out = await this.inspectJson(text, scope, parser, mcpActive)
    if ('withheld' in out) {
      const errBody = JSON.stringify(out.withheld)
      res.writeHead(this.config.blockStatus ?? 422, { 'Content-Type': 'application/json' })
      res.end(errBody)
      return Buffer.byteLength(errBody)
    }
    res.writeHead(status, headers)
    res.end(Buffer.from(out.body, 'utf8'))
    return Buffer.byteLength(out.body)
  }

  /**
   * A stored response (the response cache) delivered as a live one would be:
   * through the response-side gates, under the policy in force now rather
   * than when it was stored. JSON goes through deliverInspectedJson; a stored
   * stream through the MCP gate and then the same audit-only scans a live
   * stream gets. Anything else, or with no response-side gate on, is written
   * as stored. Returns the bytes written.
   */
  async replayStoredResponse(stored: CapturedResponse, scope: ResponseScope, res: http.ServerResponse, mcpInspect: boolean): Promise<number> {
    const parser = getParser(scope.path)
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
    if (!sse) return this.deliverInspectedJson(text, stored.status, headers, scope, res, parser, mcpActive)

    // #551: a stored stream is complete, so block mode judges it before a
    // byte is written and refuses it as a buffered body would be.
    if (this.config.responseScan?.enabled && this.gateMode(scope, this.config.responseScan.mode) === 'block') {
      // The hold reads the URL a stream assembles across deltas; the scan of
      // the whole body also sees markup the hold's state machine settles on
      // differently.
      const hold = new ExfilStreamHold(t => this.runResponseExfilScan(t, scope, true) !== null)
      if (hold.push(text) === null || hold.end() === null || this.runResponseExfilScan(text, scope, true) !== null) {
        const errBody = JSON.stringify({ error: 'response blocked by exfiltration guard', kind: 'response-exfil' })
        res.writeHead(this.config.blockStatus ?? 422, { 'Content-Type': 'application/json' })
        res.end(errBody)
        return Buffer.byteLength(errBody)
      }
    }

    res.writeHead(stored.status, headers)
    let bytes = 0
    if (mcpActive && parser) {
      const gate = this.openSseGate(parser, scope)
      bytes += this.gateSse(gate, text, res, scope)
      const tail = gate.finish()
      this.reportGateDecisions(tail.decisions, tail.forward, scope)
      if (tail.forward) { res.write(tail.forward); bytes += Buffer.byteLength(tail.forward) }
    } else {
      res.write(Buffer.from(text, 'utf8'))
      bytes += Buffer.byteLength(text)
    }
    this.runResponseExfilScan(text, scope, false)
    this.runToolUseScan(extractToolCallsFromSse(text), scope, false)
    await this.runResponseHarmScan(text, scope, false)
    res.end()
    return bytes
  }
}

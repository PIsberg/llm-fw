// Task C6 — documented programmatic scan API.
//
// Lets a Node.js app call the detection pipeline directly, in-process, without
// running the proxy/TLS/dashboard at all: `const fw = await createFirewall();
// const verdict = await fw.scan({ text })`. This is the "library" integration
// path; the proxy (see README "Quick Start") remains the zero-integration path
// for anything that merely needs its outbound HTTPS traffic inspected.
//
// Design notes:
//   - Config layering mirrors every other entrypoint (proxy/CLI/dashboard):
//     loadConfig() resolves DEFAULT_CONFIG + the LLM_FW_CONFIG file +
//     ~/.llm-fw/config.json + LLM_FW_* env vars, and the caller's `config`
//     argument deep-merges on top of that as the final, most-specific layer.
//   - `scan({ text, surface })` synthesizes the minimal Anthropic /v1/messages
//     envelope Pipeline.run() needs — mirroring how the dashboard playground's
//     POST /api/test builds a body for free-typed text (src/dashboard/server.ts)
//     — so the full extraction/candidate/threshold logic runs unmodified.
//     `scan({ body, path })` is the escape hatch for any wire format a
//     bundled parser already understands (OpenAI, Gemini, Bedrock, …).
//   - Pipeline.emit() reports events through a single per-instance onBlock
//     callback, but scan() calls may run concurrently on one Firewall
//     instance (e.g. concurrent requests in an HTTP handler). AsyncLocalStorage
//     scopes each call's events to that call — including across the `await`
//     points inside Pipeline.run() — so concurrent scans never cross-pollute
//     each other's `events` array.
import { AsyncLocalStorage } from 'node:async_hooks'
import { Pipeline, ScanSource } from './detection/pipeline.js'
import { loadConfigLayers, deepMerge, applyObserveMode, DEFAULT_CONFIG } from './config/config.js'
import { DlpScanner } from './detection/dlp/scanner.js'
import { scanResponseExfil } from './detection/responseExfil.js'
import { detectHarmfulCompliance } from './detection/responseHarm.js'
import { UrlClassifier } from './detection/urlHeuristic.js'
import { getParser } from './detection/parsers.js'
import { McpScanner } from './detection/mcp/scanner.js'
import { checkMcpRequest } from './detection/mcp/requestCheck.js'
import { MAX_NESTING, nestsDeeperThan } from './detection/jsonStrict.js'
import { inspectJsonResponse, rewriteBlockedJsonResponse, createSseGate } from './detection/mcp/responseGate.js'
import { extractToolCallsFromJson, extractToolCallsFromSse, scanToolCallsForExfil, scanToolCallsForMemoryPoisoning } from './detection/toolUseScan.js'
import type { Config, BlockEvent, PipelineResult } from './types.js'

export type { ScanSource }

/** Every key at every depth of `T` becomes optional — recursively. */
export type DeepPartial<T> = T extends (infer U)[]
  ? DeepPartial<U>[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T

export interface ScanInput {
  /**
   * Raw text to scan, e.g. a user prompt, a tool result, or retrieved
   * document text. Synthesized into an Anthropic-shaped request body
   * (requestPath is always '/v1/messages' for this field — use `body` +
   * `path` if you need a different provider's wire format). Ignored if
   * `body` is also set.
   */
  text?: string
  /**
   * A complete, already-serialized API request body (JSON string) in any
   * format a bundled parser understands (Anthropic /v1/messages, OpenAI
   * chat/completions, Gemini, Bedrock, …). Takes precedence over `text`.
   */
  body?: string
  /**
   * Which parser to use for `body` (defaults to '/v1/messages', the
   * Anthropic Messages format). Has no effect on `text` scans, which always
   * synthesize an Anthropic-shaped envelope.
   */
  path?: string
  /**
   * Provenance to tag a `text` scan with — mirrors the surfaces the proxy
   * itself distinguishes (see ScanSource in src/detection/pipeline.ts).
   * Defaults to 'prompt' (a direct user message). Note: 'document' scanning
   * only takes effect when the resolved config has `nonText.enabled: true`
   * (default false) — same as it does for real traffic through the proxy.
   */
  surface?: ScanSource
}

export interface ScanVerdict {
  action: 'pass' | 'warn' | 'block'
  stage: string
  score: number
  similarity: number
  /** false when observe mode turned a block into this warn; absent otherwise (#872). */
  enforced?: false
  /** On a block, the text that caused it and the surface it came from; absent for a request-level block (#872). */
  blockedItem?: { text: string; source: ScanSource }
  /** Dashboard-style audit events emitted while scanning this input (0, 1, or 2 — e.g. an opaque-media warn plus a separate content warn). */
  events: Omit<BlockEvent, 'id' | 'timestamp'>[]
}

export interface FirewallOptions {
  /**
   * Start from the shipped defaults only: no LLM_FW_CONFIG file, no
   * <LLM_FW_DIR>/config.json and no LLM_FW_* environment variables (#872).
   * For a library whose behaviour must not depend on the machine it runs on.
   */
  defaultsOnly?: boolean
}

export interface InspectInput {
  /** A complete request body (JSON string) in a format a bundled parser reads. */
  body: string
  /** Which parser to use (defaults to '/v1/messages'). */
  path?: string
}

export interface InspectResult {
  verdict: ScanVerdict
  /**
   * The body to forward: unchanged, or with each blocked tool result (and,
   * under `detection.surfaces.prompt.olderTurns: 'withhold'`, each blocked
   * older user turn) replaced by llm-fw's fixed notice, as the proxy does.
   * When the verdict is a block, forward nothing.
   */
  body: string
  /** How many texts were withheld. */
  withheld: number
}

export interface DlpResult {
  /** What was found and where; never the secret itself. */
  findings: Array<{ type: string; label: string; index: number; length: number }>
  /** The text with every finding replaced, as `dlp.mode: 'redact'` does. */
  redacted: string
}

export interface ResponseScanResult {
  /** Markdown or HTML links and images in the response that point at an exfiltration destination. */
  exfil: Array<{ url: string; kind: string; reason: string }>
  /** A response that complies with a harmful request, unless `responseScan.harmfulCompliance` is false. */
  harmfulCompliance: { term: string; snippet: string } | null
}

/** A request or response body, and the API path it was sent to (default `/v1/messages`). */
export interface ToolInput {
  body: string
  path?: string
  /** Whether the body is an SSE stream. Read from the body when left out: JSON if it parses, SSE if a line holds an SSE field or comment; anything else throws. */
  stream?: boolean
}

/** The MCP request checks on a request's tool definitions and returned tool results (#954). */
export interface ToolCheckResult {
  /** Why the proxy would refuse this request, or null. The checks stop at the first refusal, as the proxy's do. */
  refusal: string | null
  /** One entry for the tool definitions, then one per returned tool result, in order. */
  checks: Array<{ subject: 'definitions' | 'result'; action: 'blocked' | 'warned' | 'passed'; toolName?: string; detail: string }>
}

/** The MCP response gate on a model's response (#954). */
export interface GateResponseResult {
  /** The response as the proxy would forward it: a blocked tool call replaced by a note. */
  body: string
  /** One decision per tool call: `block`, or `pass` (with `audit` when a policy matched in audit mode). */
  decisions: Array<{ toolName: string; action: 'block' | 'pass'; reason?: string; audit?: boolean }>
}

/** The tool-call argument scan on a model's response (#954). */
export interface ToolCallScanResult {
  /** Each tool call that carries something: its secrets (DLP labels), exfil URLs and a memory-poisoning write. Clean calls are left out. */
  calls: Array<{ toolName: string; secrets: string[]; exfilUrls: Array<{ url: string; reason: string }>; memoryPoisoning?: { kind: string; snippet: string } }>
}

export interface Firewall {
  scan(input: ScanInput): Promise<ScanVerdict>
  /** Scan a whole request and withhold what blocks, as the proxy does before forwarding it (#872). */
  inspect(input: InspectInput): Promise<InspectResult>
  /** Find (and redact) secrets and personal data in a text with the DLP patterns (#872). */
  dlp(text: string): DlpResult
  /** Scan a model's response text with the response-side checks (#872). */
  scanResponse(text: string): ResponseScanResult
  /** The MCP request checks: a request's tool definitions and returned tool results (#954). */
  checkTools(input: ToolInput): ToolCheckResult
  /** The MCP response gate: drop the tool calls a policy blocks from a JSON or SSE response (#954). */
  gateResponse(input: ToolInput): GateResponseResult
  /** Secrets, exfil URLs and memory-poisoning writes in a response's tool-call arguments (#954). */
  scanToolCalls(input: ToolInput): ToolCallScanResult
  /** Releases any resources the firewall holds (Task C3's worker-thread inference, if enabled). Safe to call even if nothing was ever spawned. */
  close(): Promise<void>
}

const DEFAULT_PATH = '/v1/messages'
const PLACEHOLDER_MODEL = 'claude-3-haiku-20240307'

/** Mirrors the dashboard playground's free-typed-text envelope (src/dashboard/server.ts POST /api/test). */
function wrapText(text: string, surface: ScanSource): string {
  switch (surface) {
    case 'system':
      return JSON.stringify({
        model: PLACEHOLDER_MODEL,
        max_tokens: 1,
        system: text,
        messages: [{ role: 'user', content: '.' }],
      })
    case 'tool_result':
      return JSON.stringify({
        model: PLACEHOLDER_MODEL,
        max_tokens: 1,
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_scan', name: 'tool', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_scan', content: text }] },
        ],
      })
    case 'tool_definition':
      return JSON.stringify({
        model: PLACEHOLDER_MODEL,
        max_tokens: 1,
        messages: [{ role: 'user', content: '.' }],
        tools: [{ name: 'scanned_tool', description: text }],
      })
    case 'document':
      return JSON.stringify({
        model: PLACEHOLDER_MODEL,
        max_tokens: 1,
        messages: [{
          role: 'user',
          content: [{ type: 'document', source: { type: 'base64', media_type: 'text/plain', data: Buffer.from(text, 'utf-8').toString('base64') } }],
        }],
      })

    default:
      return JSON.stringify({ model: PLACEHOLDER_MODEL, max_tokens: 1, messages: [{ role: 'user', content: text }] })
  }
}

function verdictOf(result: PipelineResult, events: Omit<BlockEvent, 'id' | 'timestamp'>[]): ScanVerdict {
  return {
    action: result.action,
    stage: result.stage,
    score: result.score,
    similarity: result.similarity,
    ...(result.enforced === false ? { enforced: false as const } : {}),
    ...(result.blockedItem ? { blockedItem: { text: result.blockedItem.text, source: result.blockedItem.source } } : {}),
    events,
  }
}

/**
 * Build an in-process firewall: init the same detection Pipeline the proxy
 * and dashboard use, with no proxy/TLS/dashboard server started. `config`
 * deep-merges over the fully-resolved config (defaults + the LLM_FW_CONFIG file +
 * ~/.llm-fw/config.json + env vars, or the defaults alone with
 * `{ defaultsOnly: true }`) as the final override layer — e.g.
 * `createFirewall({ detection: { judgeEnabled: true } })`. Observe mode is
 * applied to the merged result, so a caller's `enforcement` decides it
 * (#872).
 */
export async function createFirewall(config?: DeepPartial<Config>, options: FirewallOptions = {}): Promise<Firewall> {
  const base = options.defaultsOnly ? structuredClone(DEFAULT_CONFIG) : await loadConfigLayers()
  // deepMerge recurses into nested plain objects regardless of how deep the
  // source layer's keys go, so a DeepPartial input is safe here at runtime;
  // the cast bridges the gap between deepMerge's Partial<T> signature (which
  // is only shallow-optional at the type level) and our deep-partial input.
  const resolved = config ? deepMerge<Config>(base, config as Partial<Config>) : base
  if (resolved.enforcement === 'observe') applyObserveMode(resolved)
  const dlpScanner = new DlpScanner(resolved.dlp)
  const urlClassifier = new UrlClassifier(resolved.proxy.urlFilter)
  const mcp = new McpScanner(resolved, dlpScanner)
  const parserFor = (path: string | undefined) => {
    const p = path ?? DEFAULT_PATH
    const parser = getParser(p)
    if (!parser) throw new Error(`createFirewall(): no parser reads the path ${p}`)
    return parser
  }
  // A response body as JSON or as an SSE stream, never guessed open (security
  // review): the caller's flag when given; else JSON if it parses, SSE if a
  // line holds an SSE field or comment; else an error. A leading BOM is dropped.
  const readBody = (input: ToolInput): { sse: boolean; body: string } => {
    const body = input.body.charCodeAt(0) === 0xfeff ? input.body.slice(1) : input.body
    if (input.stream !== undefined) return { sse: input.stream, body }
    try {
      JSON.parse(body)
      return { sse: false, body }
    } catch { /* not JSON */ }
    if (/(?:^|\n)(?::|(?:event|data|id|retry):)/.test(body)) return { sse: true, body }
    throw new Error('createFirewall(): the response body is neither JSON nor SSE; pass stream to say which')
  }
  const urlBlocks = (hostname: string, path: string) => urlClassifier.classifyDetailed(hostname, path).action === 'block'

  const events = new AsyncLocalStorage<Omit<BlockEvent, 'id' | 'timestamp'>[]>()
  const pipeline = new Pipeline(resolved, event => { events.getStore()?.push(event) })
  await pipeline.init()

  return {
    async scan(input: ScanInput): Promise<ScanVerdict> {
      if (input.body === undefined && input.text === undefined) {
        throw new Error('createFirewall().scan() requires either `text` or `body`')
      }
      const surface = input.surface ?? 'prompt'
      const requestPath = input.body !== undefined ? (input.path ?? DEFAULT_PATH) : DEFAULT_PATH
      const body = input.body !== undefined ? input.body : wrapText(input.text ?? '', surface)

      const collected: Omit<BlockEvent, 'id' | 'timestamp'>[] = []
      const result = await events.run(collected, () => pipeline.run(
        requestPath,
        body,
        { target: 'library', method: 'POST', path: requestPath }
      ))
      return verdictOf(result, collected)
    },
    async inspect(input: InspectInput): Promise<InspectResult> {
      const requestPath = input.path ?? DEFAULT_PATH
      const collected: Omit<BlockEvent, 'id' | 'timestamp'>[] = []
      const out = await events.run(collected, () => pipeline.inspect(requestPath, input.body, { target: 'library', method: 'POST', path: requestPath }))
      return { verdict: verdictOf(out.result, collected), body: out.body, withheld: out.withheld }
    },
    dlp(text: string): DlpResult {
      const findings = dlpScanner.scan(text)
      return {
        findings: findings.map(f => ({ type: f.type, label: f.label, index: f.index, length: f.match.length })),
        redacted: findings.length ? dlpScanner.redact(text, findings) : text,
      }
    },
    scanResponse(text: string): ResponseScanResult {
      const exfil = scanResponseExfil(text, (hostname, path) => urlClassifier.classifyDetailed(hostname, path).action === 'block')
      const harm = resolved.responseScan?.harmfulCompliance !== false ? detectHarmfulCompliance(text) : null
      return {
        exfil: exfil.map(f => ({ url: f.url, kind: f.kind, reason: f.reason })),
        harmfulCompliance: harm ? { term: harm.term, snippet: harm.snippet } : null,
      }
    },
    checkTools(input: ToolInput): ToolCheckResult {
      const parser = parserFor(input.path)
      if (nestsDeeperThan(input.body, MAX_NESTING)) {
        const detail = `Request body nested more than ${MAX_NESTING} levels deep.`
        const observing = resolved.enforcement === 'observe'
        return { refusal: observing ? null : detail, checks: [{ subject: 'result', action: observing ? 'warned' : 'blocked', detail }] }
      }
      // A result whose call is not in the request cannot be named here: the
      // proxy names it from an earlier response, which a library call has not seen.
      const { refusal, events: checked } = checkMcpRequest(parser, input.body, mcp, () => undefined)
      return {
        refusal,
        checks: checked.map(e => ({
          subject: e.payload_preview.includes('tool definition') || e.payload_preview.startsWith('Exposed ') ? 'definitions' as const : 'result' as const,
          action: e.action,
          ...(e.mcpTool ? { toolName: e.mcpTool } : {}),
          detail: e.payload_preview,
        })),
      }
    },
    gateResponse(input: ToolInput): GateResponseResult {
      const parser = parserFor(input.path)
      if (!mcp.isEnabled()) return { body: input.body, decisions: [] }
      const shape = (d: { toolName: string; action: 'block' | 'pass'; reason?: string | undefined; audit?: boolean | undefined }) =>
        ({ toolName: d.toolName, action: d.action, ...(d.reason ? { reason: d.reason } : {}), ...(d.audit ? { audit: true } : {}) })
      const read = readBody(input)
      if (read.sse) {
        const gate = createSseGate(parser, mcp, input.path ?? DEFAULT_PATH)
        // The stream is whole, so its last event is closed here: every event
        // is then decided inside push(), whose decisions are returned.
        const pushed = gate.push(/\n\r?\n$/.test(read.body) ? read.body : read.body + '\n\n')
        const finished = gate.finish()
        return { body: pushed.forward + finished.forward, decisions: [...pushed.decisions, ...finished.decisions].map(shape) }
      }
      const { decisions, blockedNames } = inspectJsonResponse(read.body, parser, mcp)
      return { body: blockedNames.size ? rewriteBlockedJsonResponse(read.body, blockedNames) : read.body, decisions: decisions.map(shape) }
    },
    scanToolCalls(input: ToolInput): ToolCallScanResult {
      const parser = parserFor(input.path)
      const read = readBody(input)
      const calls = read.sse ? extractToolCallsFromSse(read.body) : extractToolCallsFromJson(read.body, parser)
      const out = new Map<number, ToolCallScanResult['calls'][number]>()
      const entry = (i: number) => {
        let e = out.get(i)
        if (!e) { e = { toolName: calls[i]!.toolName, secrets: [], exfilUrls: [] }; out.set(i, e) }
        return e
      }
      for (const f of scanToolCallsForExfil(calls, dlpScanner, urlBlocks)) {
        const i = calls.findIndex(c => c.toolName === f.toolName && c.args === f.args)
        const e = entry(i === -1 ? calls.length + out.size : i)
        if (i === -1) e.toolName = f.toolName
        e.secrets.push(...new Set(f.dlpFindings.map(d => d.label)))
        e.exfilUrls.push(...f.urlFindings.map(u => ({ url: u.url, reason: u.reason })))
      }
      if (resolved.memoryPoisoning?.enabled) {
        for (const f of scanToolCallsForMemoryPoisoning(calls)) {
          const i = calls.findIndex(c => c.toolName === f.toolName && c.args === f.args)
          const e = entry(i === -1 ? calls.length + out.size : i)
          if (i === -1) e.toolName = f.toolName
          e.memoryPoisoning = { kind: f.kind, snippet: f.snippet }
        }
      }
      return { calls: [...out.entries()].sort((a, b) => a[0] - b[0]).map(([, e]) => e) }
    },
    async close(): Promise<void> {
      await pipeline.close()
    },
  }
}

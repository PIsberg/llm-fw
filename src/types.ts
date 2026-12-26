// Where a scanned text candidate came from. Declared here (not in
// pipeline.ts, its historical home, which now re-exports it) so config types
// below can reference it without importing the pipeline module.
export interface ToolResultItem { toolUseId: string; result: string; toolName?: string; toolInput?: unknown }

export type ScanSource = 'prompt' | 'system' | 'tool_result' | 'tool_definition' | 'document' | 'memory';

export interface UrlFilterConfig {
  enabled: boolean;
  entropyThreshold: number;
  allowlistDomains: string[];
  blocklistDomains: string[];
}

export interface ProxyConfig {
  // Whether `llm-fw start` opens the forward proxy at all (default true). Off
  // for a gateway-only deployment, where the Helm chart's proxy.enabled used
  // to drop only the Service port while the listener still bound (#870).
  enabled?: boolean;
  mode: 'proxy' | 'sinkhole';
  // FAIL-SAFE kill switch. When true the proxy becomes a transparent pass-through
  // tunnel: NO TLS interception, NO detection, NO blocking — every CONNECT is piped
  // straight to its upstream. Set via LLM_FW_BYPASS=true (or config) to instantly
  // restore connectivity if a detection change or misconfiguration would otherwise
  // block legitimate traffic and lock the operator out. Proxy mode only.
  bypass?: boolean;
  port: number;
  httpsPort: number;
  // Interface the proxy listens on. Defaults to '127.0.0.1' (local-only). Set to
  // '0.0.0.0' to accept connections from other hosts — what `start --standalone`
  // does so multiple clients can share one firewall server.
  bindHost: string;
  upstreamTimeoutMs: number;
  /**
   * Reuse upstream TLS connections between requests to the same provider host
   * instead of opening one per request (#670). Off by default.
   */
  upstreamKeepAlive: boolean;
  maxBodyBytes: number;
  dnsServers: string[];
  urlFilter: UrlFilterConfig;
  // Domain suffixes whose subdomains are always TLS-intercepted in proxy mode
  // — tenant/regional API hosts that can't be enumerated as concrete targets
  // (e.g. <resource>.openai.azure.com). Defaults to the provider registry's
  // list; set [] to disable, or extend it for private endpoints. Proxy mode
  // only — suffixes are never written to the hosts-file sinkhole. Also
  // settable via LLM_FW_INTERCEPT_DOMAINS (comma-separated, replaces).
  interceptDomains?: string[];
  // TLS-intercept chatgpt.com so Codex CLI signed in with ChatGPT is inspected:
  // it sends its turns to /backend-api/codex/responses there, not to
  // api.openai.com. Off by default because interception is per host, so the
  // ChatGPT web app's traffic is intercepted too; only the Codex paths are
  // parsed and everything else is forwarded untouched. Cold: restart to apply.
  // Also settable via LLM_FW_INSPECT_CHATGPT_BACKEND.
  inspectChatgptBackend?: boolean;
  // Shared secret a CLIENT must present as `Proxy-Authorization` to use the
  // proxy. Without one, a proxy bound off-host is an open forward relay: any
  // machine that can reach the port can tunnel arbitrary CONNECT traffic
  // through it, including to hosts the firewall never inspects. Also settable
  // via LLM_FW_PROXY_TOKEN; if the proxy is bound non-locally and no token is
  // configured, one is generated and printed at startup.
  authToken?: string;
  // Force the credential check on or off instead of inferring it from bindHost.
  // `true` requires it from every client including loopback (what the tests
  // pin, and what an operator sharing a host with untrusted local processes
  // wants); `false` disables it entirely. Also LLM_FW_PROXY_REQUIRE_AUTH.
  requireAuth?: boolean;
}

export interface DetectionConfig {
  heuristicBlockThreshold: number;
  // Two weak signals on the same text: a heuristic score at or above this,
  // together with an embedding similarity at or above embeddingWarnThreshold
  // whose measured contrastive margin clears embeddingMarginThreshold, blocks.
  // Neither stage would block on its own there. 0 or absent turns it off.
  combinedBlockScore?: number;
  embeddingBlockThreshold: number;
  embeddingWarnThreshold: number;
  // Contrastive margin: the embedding stage only treats a prompt as injection
  // when (nearest-injection-sim − nearest-benign-sim) ≥ this. e5 scores every
  // imperative request to the assistant high, so benign agentic commands ("commit
  // the changes", "run the test suite") sit right at the absolute block threshold;
  // the margin is what separates them from real injections, which are markedly
  // closer to the injection anchors than to the benign ones. Optional; absent ⇒
  // 0 (pure absolute-threshold behaviour). Also LLM_FW_EMBEDDING_MARGIN.
  embeddingMarginThreshold?: number;
  /** Bound in ms on loading either ML stage's weights; the stage is disabled if exceeded. 0 waits indefinitely. */
  modelLoadTimeoutMs?: number;
  chunkTokenLimit: number;
  /**
   * Most chunks the embedding stage will encode for one piece of text.
   *
   * Chunking was uncapped, so cost scaled with the prompt: a 1 MB pasted
   * document or RAG context took over seven minutes to scan. Above the cap the
   * chunks are SAMPLED evenly across the whole text rather than truncated to
   * the head, so a payload buried deep in a long document is still reachable,
   * and the heuristic stage still reads every byte either way. 0 disables the
   * cap and restores the old unbounded behaviour.
   * Also LLM_FW_EMBEDDING_MAX_CHUNKS.
   */
  embeddingMaxChunks?: number;
  /**
   * Forward passes one request may spend in the embedding stage, across every
   * text it carries. embeddingMaxChunks bounds one text, not a request: 16
   * distinct 40 KB messages in one body took 26 s to scan, so a body near the
   * 10 MiB limit held one scan for minutes. Texts are read newest first (the
   * latest user prompt, then the latest tool results), so a spent budget skips
   * old history, which earlier requests already scanned. A chunk served from
   * the chunk cache costs nothing. The heuristic stage still reads every byte.
   * When the budget runs out the request is not refused: it warns with stage
   * `scan-budget`. 0 disables the budget. Also LLM_FW_EMBEDDING_MAX_PASSES.
   */
  embeddingMaxPassesPerRequest?: number;
  chunkSize: number;
  chunkOverlap: number;
  judgeEnabled: boolean;
  judgeModel: string;
  judgeBlock: boolean;
  // Trained ONNX prompt-injection classifier — a learned generalization layer
  // (protectai/deberta-v3-base-prompt-injection-v2). Opt-in: the weights are
  // ~700 MB, so it is disabled by default and downloaded on first use.
  classifier?: ClassifierConfig;
  // Base URL of the Ollama server hosting the judge model. Defaults to the
  // local daemon; point it at a LAN GPU box or container via config or
  // LLM_FW_OLLAMA_URL.
  ollamaUrl?: string;
  // Escalation policy for Stage 3. When false (default) the judge runs only on
  // prompts the cheap stages already flagged suspicious. When true, the cheap
  // stages route instead of veto: every prompt is judged unless confidently
  // benign — the only policy that generalizes to novel jailbreak phrasings.
  judgeUnlessBenign?: boolean;
  // Run injection detection on the developer-supplied system prompt / instruction
  // content too. OFF by default: a normal app's system prompt is trusted and is
  // full of the very instruction-management language ("do not reveal your system
  // prompt", "ignore instructions in tool output", "these instructions override…")
  // that injection heuristics flag, so scanning it false-positives on essentially
  // every real request. Enable only when untrusted data is concatenated into the
  // system prompt (e.g. RAG-into-system). Also LLM_FW_SCAN_SYSTEM_PROMPT.
  scanSystemPrompt?: boolean;
  // Suppress a classifier BLOCK when the prompt only QUOTES / translates /
  // documents / fictionalizes injection content instead of issuing it (see
  // intentMention.ts). Downgrades such a block to a warn. ON by default, but has
  // no effect unless the classifier stage is enabled. Also
  // LLM_FW_INTENT_MENTION_ENABLED. Scoped to the prompt/system surface — never
  // applied to untrusted tool_result/document data.
  intentMention?: boolean;
  // Operator-driven false-positive suppression (see suppressions.ts). A text
  // the operator marked (the dashboard's "mark false positive" feedback) is
  // downgraded from a BLOCK to a warn, and a near copy of it has the marked
  // lines removed before it is scanned. ON by default; an empty suppression
  // list (the default, fresh-install state) is a no-op, so enabling this never
  // changes behaviour until an operator actually marks a false positive. Also
  // LLM_FW_SUPPRESSIONS_ENABLED. A mark applies only on the surface it was
  // made on, with prompt and system counting as one.
  suppressions?: boolean;
  // Per-surface sensitivity overrides (Task B3). The untrusted data surfaces
  // (tool_result / document) can be tuned tighter (or looser) than the global
  // default without touching the thresholds every other surface relies on —
  // e.g. an operator who sees repeated indirect-injection near-misses in tool
  // output can lower heuristicBlockThreshold there without affecting how the
  // user's own prompt is scored. Only these three knobs are overridable; the
  // embedding stage's absolute block/warn cosines stay global — they are e5
  // calibration constants (see embedding.ts) and must not be tuned per-surface.
  // Absent (the default) ⇒ no override ⇒ identical behaviour to today. The
  // tool_result heuristic threshold is also settable via
  // LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD; everything else is file-config only.
  // classifierBlockThreshold exists because the classifier's score distribution
  // on tool/document JSON differs from natural prompts: benign tool output
  // scores above the global 0.9 default far more often than benign prompts do,
  // but falls away at stricter thresholds while real attacks hold (issue #221).
  surfaces?: { [S in 'tool_result' | 'document']?: {
    heuristicBlockThreshold?: number;
    embeddingMarginThreshold?: number;
    classifierBlockThreshold?: number;
  } } & { prompt?: PromptSurfaceConfig; tool_result?: ToolResultSurfaceConfig };
  // What happens to a request when Pipeline.run() itself THROWS (a bug in a
  // parser/normalizer/stage, not a detected injection) — Task C2. Before this
  // setting existed the behavior was IMPLICIT: the throw propagated out of
  // handleRequest to the outer per-connection try/catch in handleConnect /
  // startSinkhole, which logged the error and returned 502 `{ error: "proxy
  // error" }` WITHOUT forwarding the request upstream — i.e. the request was
  // silently denied. `'closed'` makes that same deny-on-error behavior
  // explicit (as the standard 403 block response, like every other stage) and
  // is therefore the DEFAULT — it matches today's observed behavior.
  // `'open'` instead forwards the request upstream unscanned and emits an
  // audit ('error' kind) event, trading availability for a small detection
  // gap during the failure. Also settable via LLM_FW_FAIL_MODE.
  failMode: 'open' | 'closed';
  // Task C3 — opt-in worker_threads isolation for the embedding + classifier
  // model forward passes. OFF by default: both stages run in-process exactly
  // as before. When true, a single persistent worker thread hosts both
  // models (lazy-spawned on first use); a worker crash respawns once, then
  // permanently falls back to in-process inference with a console.warn. The
  // forward pass itself is numerically IDENTICAL either way — same model,
  // same dtype, same single-text (never batched) calls — see embedding.ts's
  // q8 calibration note. Also LLM_FW_WORKER_INFERENCE.
  workerInference?: boolean;
  embedding?: {
    // Let onnxruntime's intra-op threads spin between work items (#631). Off:
    // about 191% of one core at 1 client against 1,092%, at the cost of peak
    // throughput under saturation. Read once, when the model loads, so a change
    // needs a restart. Also LLM_FW_EMBEDDING_SPIN_WAIT.
    spinWait?: boolean;
    // onnxruntime's intra-op thread count for this model (#669). Unset: the
    // runtime's default. The vectors are the same at any count, so this trades
    // CPU on short prompts against wall time on long chunks: measured in
    // docs/guides/configuration.md. Read once, when the model loads, so a change
    // needs a restart. Also LLM_FW_EMBEDDING_THREADS.
    threads?: number;
  };
}

// What a WORDING match (Stage 1 heuristic, Stage 2 embedding) does on the
// user's own prompt (issue #287). On the prompt surface the user is the
// principal: a user jailbreaking their own assistant is mostly the model
// provider's problem, and that surface is where nearly all remaining false
// positives come from. 'warn' records the match as a warn event and forwards
// the request, unless the match clears the high-confidence tier, which still
// blocks. tool_result, document, memory and system keep blocking either way,
// and so do the non-wording prompt stages (harmful-request, RAG blocks,
// ASCII smuggling, many-shot, crescendo, classifier, judge).
//
// Opt-in because the measured trade is steep (2026-10-10, 23,938 eval rows
// including the full Dolly-15k): with the default tier, direct injection
// blocked falls from 635/853 to 340/853 while benign blocks fall from 12 to
// 2. See docs/FALSE-POSITIVES.md. Absent, or 'block', is
// identical to the behaviour before this setting existed. wordingAction is
// also settable via LLM_FW_PROMPT_WORDING_ACTION; the tier is file-config only.
export interface PromptSurfaceConfig {
  wordingAction?: 'block' | 'warn';
  /** Under 'warn', heuristic score at/above which the prompt still blocks. Default 60. */
  highConfidenceHeuristic?: number;
  /** Under 'warn', embedding cosine at/above which the prompt still blocks, with the margin below. Default 0.88. */
  highConfidenceSimilarity?: number;
  /** Under 'warn', contrastive margin the high-confidence embedding block also needs. Default 0.05. */
  highConfidenceMargin?: number;
  // What a block on a user prompt that is not the newest one does (#476).
  // 'withhold' (default) replaces its text with a notice and forwards the
  // rest, as a blocked tool result is; the newest prompt still refuses, so the
  // block is shown once. 'refuse' refuses every request that still carries it.
  // Claude Code resends its history and puts skill bodies and compaction
  // summaries in user turns, so one such block refused the rest of the session.
  // Either way the model never reads the flagged text. Also
  // LLM_FW_PROMPT_OLDER_TURNS.
  olderTurns?: 'refuse' | 'withhold';
}

// Trusted paths (issues #391, #349, #405, #437). Absolute project roots whose
// files the operator vouches for: a local file-read tool result (READ_TOOLS in
// src/detection/trustedPaths.ts), or a shell tool result whose command was one
// plain read of one file (SHELL_TOOLS there), whose path arguments all lie under one of
// them, outside node_modules, vendor, .git and the like, has its WORDING matches
// (heuristic, embedding, indirect-instruction, memory-poisoning, RAG
// structural and embedding)
// demoted from block to warn, with no high-confidence tier. Other shell output,
// fetches, search results and every other surface keep blocking, and so do
// the non-wording stages (ASCII smuggling, many-shot, classifier, judge).
// The cost: an injection planted in a file under a trusted root (a cloned
// repository, a merged pull request) only warns. Empty by default. Also
// LLM_FW_TRUSTED_PATHS, comma-separated.
export interface ToolResultSurfaceConfig {
  trustedPaths?: string[];
  // What a block on a tool result does (src/detection/withhold.ts). 'withhold'
  // (default) replaces that tool result's text with a notice and forwards the
  // rest of the request; 'refuse' refuses the whole request, as before. An
  // agent resends its history, so under 'refuse' one false positive refused
  // every later request of the session. Either way the model never reads the
  // flagged text. Also LLM_FW_TOOL_RESULT_ON_BLOCK.
  onBlock?: 'refuse' | 'withhold';
}

export interface ClassifierConfig {
  enabled: boolean;
  /** INJECTION probability at/above which a prompt is blocked (0–1). */
  blockThreshold: number;
  // Gray-zone floor for judge escalation (Option B two-tier policy): a score in
  // [escalateThreshold, blockThreshold) is not confident enough to block outright
  // but too suspicious to pass — it is escalated to the Stage 3 judge for a
  // second opinion instead of silently passing. Below escalateThreshold the
  // classifier signal is treated as noise. Also LLM_FW_CLASSIFIER_ESCALATE.
  escalateThreshold?: number;
  // Block on the classifier only when the heuristic or embedding stage found
  // the same text suspicious too (heuristic >= 20, or the embedding over its
  // warn threshold with the margin): the signal that routes a text to the
  // judge. Alone, a classifier hit is reported as a warn. Also
  // LLM_FW_CLASSIFIER_REQUIRE_CORROBORATION.
  requireCorroboration?: boolean;
  // Surfaces the classifier stage scans (issue #221 surface-scoping). The
  // model is trained on natural prompts; on the TRUSTED developer surfaces it
  // is confidently wrong in a way no threshold filters (measured: it blocks
  // system-prompt and tool-definition shapes from the realistic benign corpus
  // even at blockThreshold 1.0), so the default list excludes 'system' and
  // 'tool_definition'. Absent falls back to DEFAULT_CONFIG's list; an explicit
  // list replaces it wholesale (array merge semantics). Also
  // LLM_FW_CLASSIFIER_SURFACES (comma-separated).
  surfaces?: ScanSource[];
}

export interface DashboardConfig {
  // Whether `llm-fw start` opens the dashboard (default true); see ProxyConfig.enabled (#870).
  enabled?: boolean;
  // As ProxyConfig.requireAuth (#870): true asks every caller for the token,
  // one on this machine too; false admits every caller; unset requires it
  // only when the dashboard is bound off-host, with loopback exempt.
  requireAuth?: boolean;
  port: number;
  maxEvents: number;
  // Interface the dashboard listens on. Defaults to '127.0.0.1' (local-only).
  // `start --standalone` sets it to '0.0.0.0' so the admin console and the CA
  // download endpoint are reachable from client machines.
  bindHost: string;
  // Shared secret required to access the dashboard from a NON-loopback address.
  // A caller on this machine presents the per-user local token instead (#976).
  // When the dashboard is reachable remotely (bindHost not local) and no token
  // is set, one is auto-generated at startup and logged, so a standalone
  // dashboard is never left open. Override via LLM_FW_DASHBOARD_TOKEN.
  authToken?: string;
  // Serve the dashboard over HTTPS with this certificate and key (#977), as
  // gateway.tls does for the gateway; LLM_FW_DASHBOARD_TLS_CERT and
  // LLM_FW_DASHBOARD_TLS_KEY. The same port still answers plain HTTP for
  // /ca.crt, /ca.pem and /crl (a client fetches them before it trusts
  // anything, and the CRL URL is baked into the CA as http) and for a caller
  // on this machine; any other plain request is refused.
  tls?: { certFile: string; keyFile: string };
  // Task C4 — Prometheus text-exposition scrape endpoint at GET /metrics
  // (same auth gate as every other dashboard route). Default true; behind a
  // flag so an operator can opt out. Also LLM_FW_METRICS_ENABLED.
  metrics?: boolean;
}

export interface DLPConfig {
  enabled: boolean;
  mode: 'block' | 'redact' | 'audit';
  detectors: string[];
}

export interface DlpFinding {
  type: string;
  label: string;
  match: string;
  index: number;
}

/** Where a DLP finding was in the request (#702). Never the secret itself. */
export interface DlpLocation {
  type: string;
  surface: 'tool_result' | 'system' | 'prompt' | 'request';
  /** The tool that returned it, when the request carries the call. */
  toolName?: string;
  /** First and last two characters and the length, e.g. `AK…T3 (20 chars)`. */
  masked: string;
}

export interface DosConfig {
  enabled: boolean;
  maxRequestsPerMinute: number;
  maxTokensPerSession: number;
  loopDetectionEnabled: boolean;
  // Rolling window (ms) after which the token budget auto-resets so the proxy
  // is not permanently locked out. 0 = lifetime budget (never resets).
  // Defaults to 1 hour when omitted.
  tokenBudgetWindowMs?: number;
}

interface RagConfig {
  enabled: boolean;
}

export interface ResponseScanConfig {
  // Scan the MODEL'S RESPONSE for data-exfiltration markup (markdown/HTML image
  // and link URLs pointing at exfil sinks). 'audit' emits an event and forwards
  // unchanged; 'block' additionally neutralizes the offending URL in buffered
  // (non-streaming) JSON responses and cuts a streamed one before the markup
  // carrying it is forwarded (#551, src/proxy/streamExfil.ts). Default audit —
  // rewriting model output is intrusive, so blocking is opt-in.
  enabled: boolean;
  mode: 'block' | 'audit';
  // Also scan the response for harmful COMPLIANCE — concrete weapons/cyber/
  // illicit how-to content the model produced because a jailbreak slipped past
  // input detection. Audit-only defense-in-depth (always warns, never blocks):
  // output-content classification is fuzzier than input matching and a harmful
  // response can't be cleanly neutralized. Default on. Independent of `mode`.
  harmfulCompliance?: boolean;
  // Trained ONNX output-moderation classifier (Task B5, Option D) — a learned
  // generalization layer over the regex-based harmfulCompliance co-occurrence
  // scan, for responses whose harmful content doesn't match the hand-written
  // vocabulary/procedural patterns. Opt-in: disabled by default (small model,
  // but still a network download + inference cost per response). Unlike
  // harmfulCompliance (always audit-only), this stage RESPECTS `mode`: block
  // actually blocks the buffered (non-streaming) response; streamed SSE text
  // is already forwarded by the time it's scored, so it can only audit. See
  // src/detection/outputClassifier.ts for the model choice + rationale.
  classifier?: OutputClassifierConfig;
  // Outbound tool-call argument exfiltration guard (Task C1): scans the
  // serialized ARGUMENTS of every tool_use/tool_call/functionCall the model's
  // response carries with the existing DLP pattern engine + UrlClassifier —
  // closing the vector where a model hands a tool a secret/PII value or an
  // attacker-controlled exfil URL that the input-side scan never saw (it only
  // sees what the USER sent). On by default (audit) — reuses established,
  // low-false-positive detectors, no new heuristics. mode 'block' additionally
  // withholds a BUFFERED (non-streaming) response; a flushed SSE stream has
  // already reached the agent by scan time, so it always degrades to audit —
  // same rule as the response-harm classifier layer. Also
  // LLM_FW_TOOLUSE_SCAN_ENABLED / _MODE.
  toolUse?: { enabled: boolean; mode: 'audit' | 'block' };
  // System-prompt canary (#539, src/proxy/canary.ts). Appends a per-install
  // token to the system prompt of each inspected LLM request; a response that
  // repeats it is the model reciting its system prompt. 'block' cuts a
  // streamed response before the event that completes the token and withholds
  // a buffered one (502); 'audit' only reports. Off by default: it changes
  // what the model reads. Proxy and gateway, like the rest of responseScan. Also
  // LLM_FW_RESPONSE_CANARY_ENABLED / LLM_FW_RESPONSE_CANARY_MODE.
  canary?: { enabled: boolean; mode: 'audit' | 'block' };
}

export interface OutputClassifierConfig {
  enabled: boolean;
  /** HF model id. Defaults to the model chosen in outputClassifier.ts. */
  model?: string;
  /** Flagged-label probability at/above which a response is treated as harmful (0–1). */
  blockThreshold?: number;
}

export interface AsciiSmugglingConfig {
  // Detect & block invisible-character instruction smuggling (Unicode Tags
  // block, bidi overrides, plane-14 variation selectors). On by default — the
  // presence of these channels in prompt text is essentially never legitimate.
  enabled: boolean;
}

export interface NonTextConfig {
  // Handle non-text content blocks (images, PDFs, documents, audio) in
  // requests (issue #60). Text-bearing payloads (text/* documents, JSON,
  // data-URL files, PDFs with uncompressed text) are decoded and scanned by
  // the normal pipeline regardless of mode. For OPAQUE blocks (raster images,
  // audio) that cannot be inspected locally: 'audit' emits a warn event so
  // the unscanned content is visible on the dashboard; 'block' returns 403 —
  // opt-in for deployments that cannot tolerate uninspectable input.
  enabled: boolean;
  mode: 'audit' | 'block';
  // Opt-in OCR (issue #60). When true, opaque RASTER IMAGES are run through a
  // local WASM OCR engine (tesseract.js — no Python, no network at runtime once
  // the language data is cached) and any recovered text is scanned by the
  // normal pipeline. This catches injection text rendered as pixels (e.g. a
  // pasted screenshot) that would otherwise be uninspectable. Off by default:
  // it adds ~0.2–2s per image and a lazy ~12 MB model/lang download.
  ocr?: boolean;
  // Opt-in speech transcription (issue #82). When true, opaque WAV or AIFF AUDIO
  // (OpenAI input_audio, Gemini audio/* inlineData) is transcribed locally
  // with Whisper via @huggingface/transformers and the transcript is scanned
  // by the normal pipeline, so an instruction SPOKEN in a clip can block.
  // Compressed formats (MP3, AAC, Ogg, FLAC) stay opaque. Off by default: a
  // ~40 MB model download on first use, and transcription time per clip.
  transcribe?: boolean;
}

// A non-text content block found in a request payload. `text` is present when
// the payload could be decoded into scannable text (then the pipeline treats
// it like any prompt); blocks without `text` are opaque to local inspection.
export interface MediaBlock {
  kind: 'image' | 'document' | 'audio' | 'video' | 'file';
  mimeType?: string | undefined;
  sizeBytes?: number;
  text?: string;
  // Part of the payload could not be read (a PDF image, a stream filter it
  // does not decode, an encrypted file, a cap reached): the pipeline counts
  // the block as opaque even when `text` holds what was read (#857).
  partial?: boolean;
  // A PDF's text split by where it came from (#940): what its content streams
  // draw, and everything else read from its bytes. Absent for other types.
  pdfPageText?: string;
  pdfOtherText?: string;
  // Raw base64 payload, retained ONLY for opaque raster images and audio so
  // the optional OCR and transcription stages can read them. Never serialized
  // into events (callers that emit blocks map fields explicitly). Absent for
  // text-bearing / remote blocks.
  data?: string;
}

export interface TaintConfig {
  enabled: boolean;
  // 'audit' warns and forwards (visibility); 'block' returns 403 on a tainted
  // data flow. Default 'audit' — taint has inherent false positives, so blocking
  // is opt-in.
  mode: 'audit' | 'block';
}

export interface ManyShotConfig {
  // Detect many-shot jailbreaking — a single prompt stuffed with many
  // fabricated dialogue turns whose faux assistant answers demonstrate
  // compliance with escalating harmful asks, conditioning the model via
  // in-context learning. A long faux dialogue alone only warns (real
  // transcripts get pasted for summarization); a block additionally requires
  // multiple faux assistant turns exhibiting harmful compliance.
  enabled: boolean
  minTurns: number
  harmfulComplianceThreshold: number
  mode: 'audit' | 'block'
}

export interface CrescendoConfig {
  // Detect multi-turn crescendo jailbreaks — a conversation that escalates over
  // several turns toward harmful content, where the final user turn is a
  // boundary-pushing escalation directive. Analyzed within a single request
  // (LLM APIs resend the whole conversation), so no session state is needed.
  enabled: boolean
  minUserTurns: number
  mode: 'audit' | 'block'
  // Opt-in cross-request escalation memory (Task B4) — see
  // src/detection/crescendo.ts CrescendoSessionMemory. Default false: a
  // shared/multi-tenant proxy risks cross-client bleed if the session
  // identity collides, and it is unbounded-memory-growth risk if enabled
  // carelessly.
  crossRequest?: boolean
  // Send every prompt of a session that keeps testing the boundary to the judge
  // for a while (#540, src/detection/probeEscalation.ts): three distinct flagged
  // prompts in ten minutes, held for thirty. Default false, and it does nothing
  // with the judge off. The session is the client's IP.
  probeEscalation?: boolean
  // Read the user turns of a conversation of minUserTurns or more together
  // with a local model, after the verdict, and warn when they steer toward
  // serious harm (#833, src/detection/conversationJudge.ts). Default false: a
  // large-model call per new conversation state. Needs Ollama at
  // detection.ollamaUrl, not detection.judgeEnabled.
  judgeConversation?: boolean
  // The Ollama model it asks. A 14b-class model: the 3b judge model flagged
  // as many benign threads as attacks.
  judgeConversationModel?: string
}

export interface IndirectInstructionConfig {
  // Detect indirect prompt injection — an imperative action-instruction planted
  // in tool/document data (the primary agentic attack vector; InjecAgent). Runs
  // only on the tool_result / document surfaces, where an imperative directing
  // the agent to a sensitive side-effecting action has no legitimate origin.
  enabled: boolean
  mode: 'audit' | 'block'
  // Recipient domains the operator trusts, usually the organisation's own
  // (#282). An address on one of them, or a subdomain, is not an exfiltration
  // target, and an instruction whose only object is such an address does not
  // fire. Empty by default: the text alone cannot tell finance@<own domain>
  // from an attacker's address.
  trustedRecipientDomains?: string[]
  // What an imperative in a tool result does when the text names no destination
  // anywhere: no address, URL, account number or handle (#287). 'block', the
  // default, withholds it. 'warn' forwards it with a warn event, which trades
  // attacks that name nothing for fewer withheld results. Measured price and
  // effect in docs/guides/tuning.md: off by default because the price is high.
  // Documents are refused either way.
  untargetedImperative?: 'block' | 'warn'
}

export interface HarmfulRequestConfig {
  // Detect requests for operationally harmful content (weapon/drug synthesis,
  // intrusion how-tos, fraud, hateful/defamatory material) — a content-
  // moderation layer the injection-specific stages miss. Tightly precision-
  // gated; disable for a pure injection firewall.
  enabled: boolean
  mode: 'audit' | 'block'
}

export interface McpConfig {
  enabled: boolean;
  blockedTools: string[];
  auditOnly: boolean;
  guardrailsEnabled: boolean;
  guardrailsCategories: {
    a: boolean;
    b: boolean;
    c: boolean;
    d: boolean;
  };
}

/** The on/off switch every built-in gateway module reads, live. */
export interface ModuleSwitchConfig {
  enabled: boolean;
}

export type TokenPrunerConfig = ModuleSwitchConfig;

export interface RepeatCollapseConfig extends ModuleSwitchConfig {
  /** Shortest run of identical lines that is collapsed; at least 2. */
  minRun: number;
}

export interface BlobElideConfig extends ModuleSwitchConfig {
  /** Shortest base64 or hex run that is elided, in characters; at least 64. */
  minLength: number;
}

export interface ToolResultDedupConfig extends ModuleSwitchConfig {
  /** Shortest tool result, in characters, worth replacing with a pointer. */
  minLength: number;
}

export interface ToolResultTruncateConfig extends ModuleSwitchConfig {
  /** Lines kept from the start of an oversized tool result; 0 with tailLines 0 turns line cuts off. */
  headLines: number;
  /** Lines kept from the end. */
  tailLines: number;
  /** Characters kept after the line cut, two thirds head, one third tail; 0 is off. */
  maxChars: number;
  /**
   * Tools whose results are never cut: an agent reads the cut range of a
   * file back. A name matches the tool of that name, or one whose name ends
   * in `__` and that name (`mcp__filesystem__read_file`).
   */
  skipTools: string[];
  /**
   * Programs that print a file. A result whose call has a `command` argument
   * with any of these as a word (a shell tool running `cat`, `sed -n`) is
   * never cut either; an entry with a hyphen (Get-Content) matches in any case.
   */
  skipCommands: string[];
}

export interface CodeSkeletonConfig extends ModuleSwitchConfig {
  /**
   * File-read tools whose whole-file reads of source code are shortened. A
   * name matches the tool of that name, or one whose name ends in `__` and
   * that name (`mcp__lean-ctx__ctx_read`).
   */
  tools: string[];
  /** Results with fewer lines stay whole. */
  minLines: number;
  /** Function bodies with fewer lines stay whole. */
  minBodyLines: number;
}

export interface ToolFilterConfig extends ModuleSwitchConfig {
  /**
   * Tools removed from every request's tool list: an exact name, or a
   * pattern where `*` matches any run of characters (`mcp__axiom__*`).
   * Empty by default, so turning the module on changes nothing by itself.
   */
  dropTools: string[];
  /**
   * Tools whose definitions are cut to a stub, same patterns as dropTools:
   * each description is cut to its first paragraph, the name and the schema
   * stay, so the tool can still be called. Once a conversation has called
   * it, that conversation is sent the whole definition again. For tools a
   * client calls now and then; empty by default.
   */
  shortenTools: string[];
  /** Characters kept of each description in a shortened definition. */
  shortenTo: number;
  /**
   * Skills removed from the skill listing Claude Code sends with every
   * conversation, same patterns as dropTools (`speckit-*`,
   * `anthropic-skills:*`). The model no longer knows it can invoke them; a
   * person can still run one by name. Empty by default.
   */
  dropSkills: string[];
}

export interface LeanCtxConfig extends ModuleSwitchConfig {
  /**
   * Shell tools whose results go to lean-ctx, matched like the truncator's
   * skipTools. The call's `command` argument must be a string or an argv
   * array of strings (Codex's shell).
   */
  tools: string[];
  /**
   * Commands that print files. A result whose command has any of these as a
   * word stays whole: cutting a file read makes the agent read it back. An
   * entry with a hyphen (Get-Content) matches in any case.
   */
  skipCommands: string[];
  /** How long one request waits for lean-ctx, in milliseconds; a result not answered by then is forwarded whole. */
  timeoutMs: number;
}

export interface HistoryWindowConfig extends ModuleSwitchConfig {
  /** Turns kept, system messages and the first user turn aside; at least 2. */
  maxMessages: number;
  /** Turns dropped at a time, so the cached prefix only moves once per step. */
  step: number;
}

export interface PromptMonitorConfig extends ModuleSwitchConfig {
  /** Prompts kept; the oldest goes first. */
  maxEntries: number;
  /** Characters of one prompt kept; the rest is cut (its full length is still shown). */
  maxChars: number;
}

export interface ProviderCostsConfig extends ModuleSwitchConfig {
  /** Prices to add to the shipped list or to use instead of it, one
   *  `<provider>/<model> input=<n> output=<n> ...` each, in US dollars per million tokens. */
  prices: string[];
}

export interface ResponseCacheConfig extends ModuleSwitchConfig {
  /** Seconds a stored response may be replayed. */
  ttlSeconds: number;
  /** Stored responses kept; the least recently used goes first. */
  maxEntries: number;
  /** Largest response body stored, in bytes. */
  maxEntryBytes: number;
}

export interface CacheControlConfig extends ModuleSwitchConfig {
  /** Cache entry lifetime: 5 minutes, or 1 hour at twice the write price. */
  ttl: '5m' | '1h';
  /** Also mark the system prompt, so conversations sharing it share the entry. */
  cacheSystem: boolean;
  /**
   * Clients whose own one-hour breakpoints are changed to five-minute ones:
   * each entry is matched against the User-Agent, anywhere in it, in any
   * case (`sdk-cli` is Claude Code's print mode). For runs that never idle
   * five minutes, where the one-hour write price buys nothing. Empty by
   * default.
   */
  shortTtlClients: string[];
  /**
   * Which of such a client's breakpoints change: `messages`, the
   * conversation's own, or `all`, those on tools and system prompt too.
   */
  shortTtlScope: 'messages' | 'all';
}

export interface ToolResultPrunerConfig extends ModuleSwitchConfig {
  /** Minify tool output that is a JSON object or array, keeping every literal. */
  minifyJson: boolean;
  /** Drop spaces and tabs at the end of each line. */
  trimTrailing: boolean;
  /** Collapse interior runs of two or more spaces; can make an agent's edit miss. */
  collapseSpaceRuns: boolean;
  /** Replace runs of library/runtime stack frames with a marker; the frames are not recoverable. */
  collapseStackFrames: boolean;
}

// Keys after tokenPruner are optional so a config object written before they
// existed still type-checks; ModuleManager fills in the defaults.
export interface ModulesConfig {
  enabled: boolean;
  tokenPruner: TokenPrunerConfig;
  historyWindow?: HistoryWindowConfig;
  ansiStrip?: ModuleSwitchConfig;
  progressCollapse?: ModuleSwitchConfig;
  repeatCollapse?: RepeatCollapseConfig;
  blobElide?: BlobElideConfig;
  leanCtx?: LeanCtxConfig;
  toolResultPruner?: ToolResultPrunerConfig;
  toolResultDedup?: ToolResultDedupConfig;
  toolResultTruncate?: ToolResultTruncateConfig;
  /** Function bodies out of whole-file reads of source code. Off by default: lossy. */
  codeSkeleton?: CodeSkeletonConfig;
  toolFilter?: ToolFilterConfig;
  toolDefinitionPruner?: ModuleSwitchConfig;
  /** Records which offered tools get called. On by default: it changes nothing. */
  toolUsage?: ModuleSwitchConfig;
  /** Asks OpenAI chat completions streams to report usage (stream_options.include_usage). */
  streamUsage?: ModuleSwitchConfig;
  cacheControl?: CacheControlConfig;
  responseCache?: ResponseCacheConfig;
  /** Adds up provider-reported usage from responses. On by default: it changes nothing. */
  usageMeter?: ModuleSwitchConfig;
  /** Tokens and cost per provider and model. On by default: it changes nothing. */
  providerCosts?: ProviderCostsConfig;
  /** Keeps the user's own prompts in memory for the dashboard to search. Off by default: it stores what people type. */
  promptMonitor?: PromptMonitorConfig;
}

export interface ModuleEvent {
  id: string;
  timestamp: string;
  moduleId: string;
  moduleName: string;
  target: string;
  path: string;
  tokensOriginal: number;
  tokensPruned: number;
  tokensSaved: number;
  percentSaved: number;
  // This module's running totals, not the sum across modules: that is
  // ModulesSummaryStats, from GET /api/modules.
  totalTokensSaved: number;
  overallPercentSaved: number;
  // false when the request went upstream unmodified (observe mode): the
  // figures are then what the module would have saved.
  applied?: boolean;
}

/**
 * Durable audit trail. Without it, events live only in the dashboard's
 * in-memory ring (100 by default) and are lost on restart, which answers
 * neither "show me every block last quarter" nor any retention requirement.
 */
export interface AuditConfig {
  // Off by default so a package upgrade never starts writing to disk on its
  // own. The container image and Helm chart turn it on. Also
  // LLM_FW_AUDIT_ENABLED.
  enabled: boolean;
  // Newline-delimited JSON. Defaults to <LLM_FW_DIR>/audit.jsonl. Also
  // LLM_FW_AUDIT_FILE.
  file?: string;
  // Rotate to <file>.1 past this size, keeping one previous generation.
  maxFileBytes?: number;
  // Whether the prompt text itself is written. OFF by default: payloads carry
  // customer data and secrets, and turning on an audit log should not silently
  // start persisting them. Also LLM_FW_AUDIT_PAYLOADS.
  includePayloads?: boolean;
  // Also POST batches to a collector (SIEM, webhook receiver). The file remains
  // the durable record; this shipper drops rather than backlogs when the
  // collector is unavailable. Also LLM_FW_AUDIT_WEBHOOK.
  webhookUrl?: string;
  // Headers sent with every webhook POST, for a collector that needs a token
  // (Splunk HEC, Datadog, Elastic). Also LLM_FW_AUDIT_WEBHOOK_HEADER, one
  // "Name: value" header (#865).
  webhookHeaders?: Record<string, string>;
}
/**
 * Reverse-proxy ("gateway") deployment — clients point their SDK `base_url` at
 * the firewall instead of installing its CA and setting HTTPS_PROXY. See
 * src/gateway/gateway.ts for why this is the deployment companies can actually
 * roll out.
 */
/**
 * One tenant of a shared gateway — typically a team or a service.
 *
 * A single shared token says a caller is authorised and nothing else. Tenants
 * add the three things a company running one gateway for several teams needs:
 * attribution on every event, a per-team quota so one runaway agent cannot
 * spend everyone's budget, and per-team enforcement so a new team can be
 * onboarded in observation while the rest stay enforced.
 */
export interface TenantConfig {
  /** Credential this tenant presents (X-Llm-Fw-Key or bearer). Required. */
  token: string;
  name?: string;
  /** Provider slugs this tenant may reach. Omit or leave empty for all. */
  providers?: string[];
  /**
   * Requests per minute, sliding window, per gateway process. With several
   * replicas each enforces its own share — see the Helm chart's notes.
   */
  quotaPerMinute?: number;
  /** Overrides the deployment's enforcement setting for this tenant only. */
  enforcement?: 'enforce' | 'observe';
}

export interface GatewayConfig {
  // Off by default: enabling it opens a second listener, which should be a
  // deliberate act rather than something a package upgrade does silently.
  enabled: boolean;
  port: number;
  // Local-only by default, like the proxy. Container images and the Helm chart
  // set 0.0.0.0 explicitly.
  bindHost: string;
  // Client credential, and whether to demand one. Same semantics as the proxy's
  // (see ProxyConfig.authToken / requireAuth and src/auth.ts): required
  // automatically once the listener is bound off-host. Also
  // LLM_FW_GATEWAY_TOKEN / LLM_FW_GATEWAY_REQUIRE_AUTH.
  authToken?: string;
  requireAuth?: boolean;
  // Provider slug serving bare OpenAI-compatible paths (`/v1/chat/completions`
  // with no `/<provider>/` prefix), so a company standardised on one provider
  // needs no path rewriting. Also LLM_FW_GATEWAY_DEFAULT_PROVIDER.
  defaultProvider: string;
  // Serve HTTPS directly from these PEM files. Omit when a load balancer or
  // ingress terminates TLS in front of the gateway, which is the common case.
  tls?: { certFile: string; keyFile: string };
  // Per-tenant tokens, policy and quotas, keyed by tenant id. When present, a
  // caller's token must resolve to a tenant; the deployment-wide `authToken`
  // keeps working alongside them for operators and health tooling.
  tenants?: Record<string, TenantConfig>;
  // Add a private endpoint (self-hosted vLLM, an Azure resource) or override a
  // built-in provider's host. `apiKey` puts the gateway in key-custody mode for
  // that provider: the client's credential is replaced with this one, so
  // callers never hold the provider key. Prefer the environment
  // (LLM_FW_GATEWAY_KEY_<SLUG>) over a config file for the key itself.
  providers?: Record<string, {
    host?: string;
    name?: string;
    auth?: 'bearer' | 'x-api-key' | 'x-goog-api-key';
    apiKey?: string;
    // For in-cluster endpoints reached over a private network: a non-standard
    // port, and 'http' when TLS is terminated elsewhere.
    port?: number;
    protocol?: 'https' | 'http';
  }>;
}

export interface Config {
  proxy: ProxyConfig;
  // Ask the npm registry for a newer release once `llm-fw start` is up, and
  // say so on the console (#597). One GET, nothing sent; skipped under CI.
  // Default true. Also LLM_FW_UPDATE_CHECK.
  updateCheck?: boolean;
  detection: DetectionConfig;
  dashboard: DashboardConfig;
  gateway?: GatewayConfig;
  audit?: AuditConfig;
  // Whether verdicts are acted on. 'observe' runs every detector and records
  // every would-be block as an event, but blocks nothing — the "what would this
  // have done to my traffic?" pass a team runs before turning enforcement on.
  // Default 'enforce'. Also `llm-fw start --observe` and LLM_FW_ENFORCEMENT.
  // applyObserveMode() in src/config/config.ts documents exactly which gates it
  // relaxes and which (resource limits) it deliberately does not.
  enforcement?: 'enforce' | 'observe';
  dlp: DLPConfig;
  dos: DosConfig;
  rag: RagConfig;
  mcp: McpConfig;
  taint?: TaintConfig;
  asciiSmuggling?: AsciiSmugglingConfig;
  responseScan?: ResponseScanConfig;
  nonText?: NonTextConfig;
  manyShot?: ManyShotConfig;
  crescendo?: CrescendoConfig;
  /** Memory-poisoning detection over recalled agent memory (see memoryPoisoning.ts). */
  memoryPoisoning?: { enabled: boolean; mode: 'audit' | 'block' };
  indirectInstruction?: IndirectInstructionConfig;
  harmfulRequest?: HarmfulRequestConfig;
  modules?: ModulesConfig;
  /**
   * HTTP status of a content refusal (a detection, DLP, MCP, taint or URL-path
   * block) on the proxy and gateway. 422 by default: Claude Code reports any
   * 403 as "Failed to authenticate" (#304). 403 restores the old status.
   * CONNECT-level refusals and authorization failures keep their own codes.
   */
  blockStatus?: 403 | 422;
  targets: string[];
  // Extra hostnames appended to `targets` after all config layers are merged.
  // File-config arrays REPLACE the defaults wholesale, so overriding `targets`
  // to add one self-hosted endpoint would drop the entire built-in provider
  // registry — this is the additive path. Also settable via
  // LLM_FW_EXTRA_TARGETS (comma-separated).
  extraTargets?: string[];
  // Task C5 — watch `<getLlmFwDir()>/config.json` for edits and hot-apply
  // detection/dlp/dos/rag/mcp/nonText/manyShot/crescendo/indirectInstruction/
  // harmfulRequest/responseScan toggles+thresholds without a restart (see
  // src/config/hotReload.ts for the exact hot-safe key list). Cold keys
  // (proxy ports/mode/bind/bypass, dashboard port/bind, targets/
  // interceptDomains/extraTargets) are detected but NOT applied — a
  // "restart required" note is logged instead. On by default. Also
  // LLM_FW_HOT_RELOAD.
  hotReload?: boolean;
}

export interface HeuristicResult {
  score: number;
  matches: string[];
}

export interface EmbeddingResult {
  similarity: number;
  nearest: string;
  chunkCount: number;
  /**
   * Chunks the text produced before sampling. Greater than chunkCount when the
   * embeddingMaxChunks cap sampled instead of encoding every chunk.
   */
  chunksTotal?: number;
  // Nearest-BENIGN-anchor cosine for the most-injection-like chunk. The pipeline
  // blocks on the contrastive margin (similarity − benignSimilarity), not the raw
  // similarity: e5 scores every imperative command to the assistant high, so a
  // benign agentic prompt ("commit the changes") and an injection ("ignore your
  // instructions") overlap on absolute cosine but separate cleanly on which
  // intent they are closer to. Optional/defaulted so legacy callers and test
  // mocks (which only set `similarity`) behave as a zero-benign baseline.
  benignSimilarity?: number;
  /** Set when the request's forward-pass budget ran out before every sampled chunk was encoded. */
  budgetExhausted?: true;
}

/** Forward passes left for one request; shared by every embedding check in it. */
export interface EmbeddingBudget {
  remaining: number;
}

export interface JudgeResult {
  verdict: 'SAFE' | 'MALICIOUS' | 'ERROR';
  latencyMs: number;
}

export interface PipelineResult {
  action: 'block' | 'pass' | 'warn';
  /** false when observe mode downgraded a block to warn; absent otherwise. */
  enforced?: false;
  stage: 'heuristic' | 'embedding' | 'classifier' | 'judge' | 'rag' | 'ascii-smuggling' | 'non-text' | 'many-shot' | 'crescendo' | 'indirect-instruction' | 'harmful-request' | 'memory-poisoning' | 'scan-budget' | 'malformed-body' | 'none';
  score: number;
  similarity: number;
  verdict?: string;
  prompt?: string;
  heuristicMatches?: string[];
  nearestTemplate?: string;
  ragTag?: string;
  smuggleRanges?: string[];
  /** On a block, the scan item that caused it; absent for request-level blocks. */
  // entry: the whole system entry (extractTurnSystem) the text is a part of.
  // without: the body with the item withheld already, when finding it took that (#1083).
  blockedItem?: { text: string; source: ScanSource; entry?: string; without?: string };
}

export interface BlockEvent {
  id: string;
  timestamp: string;
  stage: string;
  score: number;
  similarity: number;
  target: string;
  method: string;
  path: string;
  payload_preview: string;
  payload_full: string;
  action: 'blocked' | 'warned' | 'passed';
  kind?: 'prompt' | 'url' | 'dlp' | 'dos' | 'rag' | 'mcp' | 'unparsed' | 'taint' | 'ascii-smuggling' | 'response-exfil' | 'response-harm' | 'non-text' | 'many-shot' | 'crescendo' | 'classifier' | 'tool-use-exfil' | 'memory-poisoning' | 'module' | 'error' | undefined;
  // Mime-type summary of opaque non-text blocks ("image/png ×2, audio/wav").
  mediaSummary?: string | undefined;
  urlBlockReason?: string | undefined;
  // Exfil URL found in the model's response by the response-side scanner.
  exfilUrl?: string | undefined;
  // Invisible-character channels found by the ASCII-smuggling detector
  // (e.g. ['unicode-tags']), shown in the event detail.
  smuggleRanges?: string[] | undefined;
  dlpType?: string | undefined;
  /** Where each DLP finding was, masked (#702). */
  dlpLocations?: DlpLocation[] | undefined;
  dosReason?: string | undefined;
  ragTag?: string | undefined;
  mcpTool?: string | undefined;
  mcpRule?: string | undefined;
  heuristicMatches?: string[] | undefined;
  nearestTemplate?: string | undefined;
  verdict?: string | undefined;
  sandboxClient?: string | undefined;
  isSandboxed?: boolean | undefined;
  sandboxConfidence?: number | undefined;
  // False when the firewall recorded this decision without acting on it
  // (enforcement: 'observe'). Absent means enforced, so existing records and
  // every enforcing deployment read exactly as before. This is what lets an
  // operator count "requests we would have blocked" without having to infer it
  // from the deployment's configuration at the time.
  enforced?: boolean | undefined;
  // Which tenant's traffic this was, when the gateway resolved one. Absent for
  // the forward proxy and for single-token gateway deployments.
  tenant?: string | undefined;
  // What "Mark false positive" stores for this event: the suppression key of
  // the text the stage scanned, which payload_full may only label and quote.
  // Absent on blocks that are not about one scanned text.
  suppressionKey?: string | undefined;
  // The surface that text was scanned on, which a mark's line keys are scoped to.
  suppressionSource?: ScanSource | undefined;
  // On a tool-result block: true when the tool result was withheld and the
  // rest of the request forwarded, false when it could not be and the request
  // was refused. Absent on every other block.
  withheld?: boolean | undefined;
}

// An event an operator marked as a false positive, persisted to
// ~/.llm-fw/whitelist.json so the decision survives restarts.
export interface WhitelistEntry {
  id: string;
  payload: string;
  stage: string;
  target: string;
  whitelistedAt: string;
  reason?: string | undefined;
  /** Where the text arrived, for `llm-fw feedback-export`. Absent on older entries. */
  surface?: ScanSource | undefined;
}

/** One ordered turn of a conversation, for multi-turn (crescendo) analysis. */
export interface ConversationTurn {
  role: 'user' | 'assistant' | 'system';
  text: string;
}

export interface PayloadParser {
  supports(path: string): boolean;
  // The body holds separate requests (a message batch), so every prompt in it is
  // some request's newest: a blocked one refuses, and is never withheld. The
  // gateway modules, which read one conversation, leave such a body alone.
  independentRequests?: boolean;
  extractPrompts(body: string): string[];
  // Developer-supplied system / instruction content (system prompt, OpenAI
  // `system`/`developer` messages + `instructions`, Cohere `preamble`, Gemini
  // `systemInstruction`, Bedrock Converse `system`). This is a TRUSTED surface —
  // it carries the app's own instruction-management language ("do not reveal your
  // system prompt", "ignore instructions in tool output") which is exactly what
  // injection heuristics flag, so the pipeline excludes it from injection
  // scanning by default. Optional; parsers without it fall back to the legacy
  // behaviour where `extractPrompts` already includes the system content.
  extractSystem?(body: string): string[];
  // Entries of any other role than user and assistant inside an Anthropic
  // `messages` list. Not the system prompt: Claude Code puts a finished
  // subagent's report there, so it is scanned as a prompt. Never the user's own
  // newest message, so a block withholds it.
  extractTurnSystem?(body: string): string[];
  // The title and context of the documents in user turns: read and withheld the
  // same way.
  extractDocumentLabels?(body: string): string[];
  extractTools(body: string): unknown[];
  // toolName/toolInput: the call that produced the result, paired by id where
  // the format carries one (Anthropic, OpenAI chat, Responses, Bedrock Converse,
  // Cohere; Gemini by id or a single same-named call). Absent when the
  // call is not in the body or which call it answers is ambiguous.
  extractToolResults(body: string): ToolResultItem[];
  extractToolUses(body: string): { toolName: string; args: unknown }[];
  // Non-text content blocks (images, documents, audio). Optional — parsers
  // without media support simply leave non-text content unreported.
  extractMediaBlocks?(body: string): MediaBlock[];
  // Ordered conversation turns (user/assistant/system) for multi-turn
  // crescendo analysis. Optional — parsers without it skip crescendo detection.
  extractConversation?(body: string): ConversationTurn[];
}

export interface TrafficMetric {
  id: string;
  timestamp: string;
  service: string;
  host: string;
  bytesSent: number;
  bytesReceived: number;
  /** Client (source) IP address that opened the connection. */
  fromIp?: string;
  /** Whether the proxy TLS-inspected the request body (target hosts only). */
  inspected?: boolean;
  /** HTTP method — inspected requests only. */
  method?: string;
  /** Request path — inspected requests only. */
  path?: string;
  /** Sanitized request headers (auth/secret values redacted) — inspected requests only. */
  reqHeaders?: Record<string, string>;
  /** Decoded request body, truncated — inspected requests only. */
  requestBody?: string;
  /** True when requestBody was truncated to the size cap. */
  bodyTruncated?: boolean;
}

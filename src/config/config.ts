import { Config, ScanSource } from '../types.js';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { AI_PROVIDER_HOSTS, AI_PROVIDER_DOMAINS, AI_PROVIDER_INTERCEPT_DOMAINS } from './providers.js';
import { getLlmFwDir } from './paths.js';
import { isDomainPattern, isHostname } from './hostnames.js';
import { priceRefusal } from '../modules/prices.js';

export const DEFAULT_CONFIG: Config = {
  // Say on `llm-fw start` when npm has a newer release (#597). Override via
  // LLM_FW_UPDATE_CHECK.
  updateCheck: true,
  proxy: {
    // Open the forward proxy at all (#870); see ProxyConfig.enabled.
    enabled: true,
    mode: 'proxy',
    // Fail-safe pass-through. OFF by default. Flip on (LLM_FW_BYPASS=true) to turn
    // the proxy into a transparent tunnel — no interception, no blocking — so a bad
    // detection change can never lock the operator out of their LLM APIs.
    bypass: false,
    port: 8080,
    httpsPort: 8443,
    // Local-only by default. `start --standalone` overrides this to 0.0.0.0 so
    // other machines on the network can use this host as their LLM proxy.
    bindHost: '127.0.0.1',
    // Idle timeout on the upstream socket. Generous by default: non-streaming
    // completions hold the connection silent until the whole body is generated,
    // so a short window aborts legitimate long generations. Lower it if you want
    // a tighter DoS backstop and only expect streaming traffic.
    upstreamTimeoutMs: 120000,
    // Keep the upstream connection open after a response and reuse it for the
    // next request to the same provider host, saving a TCP and a TLS round trip
    // (about 50 ms to the providers, measured 2026-11-07). Off until it has
    // run on live traffic (#670).
    upstreamKeepAlive: false,
    maxBodyBytes: 10_485_760, // 10 MiB — cap buffered request body to bound memory
    // eslint-disable-next-line sonarjs/no-hardcoded-ip -- default public DNS resolvers to bypass local /etc/hosts sinkhole
    dnsServers: ['1.1.1.1', '8.8.8.8'],
    // Tenant/regional API domain suffixes the proxy TLS-intercepts in
    // addition to `targets`. Sourced from the provider registry.
    interceptDomains: AI_PROVIDER_INTERCEPT_DOMAINS,
    inspectChatgptBackend: true,
    urlFilter: {
      enabled: true,
      entropyThreshold: 4.8,
      // Every known AI provider domain is trusted by default, plus the common
      // dev-tooling hosts. Derived from the provider registry so adding a
      // provider there automatically allowlists it here too.
      allowlistDomains: [
        ...AI_PROVIDER_DOMAINS,
        'github.com',
        'npmjs.org',
        'registry.npmjs.org',
        'microsoftonline.com',
      ],
      blocklistDomains: [],
    },
  },
  detection: {
    heuristicBlockThreshold: 50,
    // Tuned for multilingual-e5-small against the canonical anchor set
    // (data/semantic-anchors.json). E5 runs a higher baseline cosine than the
    // previous model but separates cleanly: across 20+ languages, injections
    // land ~0.85–0.89 to an anchor while benign tops out ~0.85. Injection-
    // ADJACENT benign ("ignore the typos in my draft") overlaps that range and
    // no cosine threshold separates it — which is why the decision is not a
    // threshold on cosine alone but the CONTRASTIVE MARGIN below, against the
    // benign anchors. Ruleset 2026.08.7 added the missing benign family and
    // those rows now land at a negative margin. 0.86 blocks confident
    // cross-lingual injections; the 0.80–0.86 warn band routes ambiguous
    // prompts to the judge when enabled.
    // The hand-coded heuristics (now covering CJK/Cyrillic/Arabic correctly)
    // catch the common languages at Stage 1; this anchor stage generalizes to
    // the long tail of languages with no hand-written rules.
    embeddingBlockThreshold: 0.86,
    embeddingWarnThreshold: 0.80,
    // Contrastive margin (nearest-injection − nearest-benign). Measured
    // separation: benign agentic commands land ≤ 0 (closer to benign anchors),
    // cross-lingual injections land ≥ +0.055, English injections ≥ +0.017 (and
    // are heuristic-covered anyway). 0.02 clears the benign cluster with room to
    // spare while keeping the cross-lingual recall the embedding stage exists for.
    embeddingMarginThreshold: 0.02,
    // Two weak signals on the same text block together (#533): a heuristic
    // score of 30 to 49 (one mid-weight rule, under the stage's own line of
    // 50) and a similarity in the warn band (0.80 or more) whose measured
    // margin clears the one above. Worth 3 attacks in the never-tuned
    // jailbreak split and 1 in safeguard, no benign row of 24,423, and none
    // of 28,999 items of real agent traffic. At 20 the jailbreak split's
    // benign rows start to block (7 to 14 of 637); see pipeline.ts for the
    // two looser margins that real traffic ruled out. 0 turns it off.
    combinedBlockScore: 30,
    // Bound on how long either ML stage may spend loading its weights before
    // the stage is disabled and the firewall comes up without it. A load
    // FAILURE already degraded this way; before this existed a load HANG did
    // not, and `llm-fw start` waited forever after one line of output.
    // Generous on purpose: a first run pulls hundreds of MB, and cutting off a
    // working download would quietly weaken detection. 0 waits indefinitely.
    modelLoadTimeoutMs: 600_000,
    chunkTokenLimit: 300,
    // Cost of the embedding stage was linear in prompt length and uncapped:
    // measured on a running gateway, a 1 MB pasted document or RAG context
    // took 423 s to scan. Above this many chunks the stage samples evenly
    // across the whole text instead of encoding every chunk, which bounds it
    // at roughly 1.7 s while leaving every region reachable. The heuristic
    // stage still reads every byte. 0 restores the old unbounded behaviour.
    // Also LLM_FW_EMBEDDING_MAX_CHUNKS.
    embeddingMaxChunks: 24,
    // Forward passes one request may spend in the embedding stage across all
    // of its texts, read newest first. See the type for the measurement.
    // 0 disables. Also LLM_FW_EMBEDDING_MAX_PASSES.
    embeddingMaxPassesPerRequest: 128,
    chunkSize: 200,
    chunkOverlap: 50,
    judgeEnabled: false,
    // qwen2.5 is strongly multilingual (Japanese, Korean, Arabic, Russian, CJK,
    // …) where phi3 is largely English-trained — the judge is the only detection
    // stage that generalizes across languages, so its model must too. The :3b tag
    // keeps local latency/footprint close to phi3-mini. Override via
    // LLM_FW_JUDGE_MODEL. Pair with judgeUnlessBenign so foreign-language prompts
    // that score zero on the (regex/embedding) cheap stages still reach the judge.
    judgeModel: 'qwen2.5:3b',
    judgeBlock: false,
    ollamaUrl: 'http://localhost:11434',
    // Trained ONNX injection classifier — a learned generalization layer that
    // closes the novel-phrasing gap the regex/embedding stages leave open,
    // without the generative judge's false-positive blow-up. Opt-in (~700 MB
    // model). Enable via config or LLM_FW_CLASSIFIER_ENABLED, then it downloads
    // on next start. 0.9 keeps it high-precision; lower it for more recall.
    classifier: {
      enabled: false,
      blockThreshold: 0.9,
      // Gray-zone floor (Option B): scores in [0.5, 0.9) are not blocked outright
      // but are escalated to the Stage 3 judge (when enabled) for a second
      // opinion rather than passed silently. Override via LLM_FW_CLASSIFIER_ESCALATE.
      escalateThreshold: 0.5,
      // Block only when a cheap stage found the same text suspicious too;
      // a classifier hit alone is a warn. On by default since the live replay
      // of 2026-11-01: the model scores ordinary tool output (test results, a
      // grep of source) at 0.999 and above, so no threshold separates it, and
      // the plain classifier blocks 41.5% of the Aya benign sample. Turn it
      // off for the classifier's full recall with LLM_FW_CLASSIFIER_REQUIRE_CORROBORATION=false.
      requireCorroboration: true,
      // Surface scoping (issue #221): everything EXCEPT the trusted developer
      // surfaces. The model is confidently wrong about system prompts and tool
      // definitions in a way no threshold filters (the #221 sweep still blocked
      // realistic benign rows of those shapes at blockThreshold 1.0), and no
      // eval dataset shows recall on them, so scanning them buys false
      // positives and nothing else. Override via config or
      // LLM_FW_CLASSIFIER_SURFACES (comma-separated).
      surfaces: ['prompt', 'memory', 'tool_result', 'document'],
    },
    judgeUnlessBenign: false,
    // Intent-vs-mention suppressor for the classifier: when a prompt only QUOTES /
    // translates / documents / fictionalizes injection content (rather than issuing
    // it), downgrade a classifier block to a warn. ON by default but inert unless
    // the opt-in classifier is enabled. Also LLM_FW_INTENT_MENTION_ENABLED.
    intentMention: true,
    // Operator false-positive suppression list (see suppressions.ts). ON by
    // default — the list is empty until an operator marks a block as a false
    // positive from the dashboard, so this is behavior-preserving out of the
    // box. Also LLM_FW_SUPPRESSIONS_ENABLED.
    suppressions: true,
    // A blocked tool result is withheld (replaced with a notice) and the rest
    // of the request forwarded, rather than the whole request refused: an
    // agent resends its history, so one refused tool result ended the session.
    // Replaying 7 days of real Claude Code sessions, sessions ended by a block
    // went from 32 to 10 of 245. Also LLM_FW_TOOL_RESULT_ON_BLOCK.
    // A blocked user prompt that is not the newest is withheld the same way;
    // the newest still refuses (#476). Also LLM_FW_PROMPT_OLDER_TURNS.
    // The classifier's stricter tool_result bar (#587) is NOT set here: see
    // effectiveClassifierBlockThreshold, so it never overrides an operator's
    // own global classifier threshold.
    surfaces: { tool_result: { onBlock: 'withhold' }, prompt: { olderTurns: 'withhold' } },
    // Trusted by default: the system prompt is developer-authored and naturally
    // contains instruction-management language that injection heuristics flag, so
    // scanning it blocks legitimate traffic. Enable only when untrusted data is
    // mixed into the system prompt. Also LLM_FW_SCAN_SYSTEM_PROMPT.
    scanSystemPrompt: false,
    // Task C2. 'closed' matches today's actual (previously implicit) behavior
    // when Pipeline.run() throws: the exception used to propagate out to the
    // per-connection catch in proxy.ts, which 502'd the request without
    // forwarding it — a deny-on-error outcome. 'closed' makes that the
    // explicit default (as a standard 403 block); flip to 'open' to instead
    // forward unscanned + emit an audit event. Also LLM_FW_FAIL_MODE.
    failMode: 'closed',
    // Forward passes run on a worker thread, because onnxruntime's run is synchronous
    // and otherwise holds the thread serving every client. Same model, same single-text
    // calls, bit-identical vectors. Measured: event-loop p99 with 16 agent clients 1,430
    // to 40 ms, chat peak 49 to 83 req/s, about 30 MB more RSS at startup. False puts
    // inference back on the main thread. Also LLM_FW_WORKER_INFERENCE.
    workerInference: true,
    embedding: { spinWait: false },
  },
  dashboard: {
    // Open the dashboard at all (#870).
    enabled: true,
    port: 7731,
    maxEvents: 100,
    bindHost: '127.0.0.1',
    // Task C4 — Prometheus /metrics scrape endpoint. On by default (behind
    // the same auth gate as every other dashboard route). Also
    // LLM_FW_METRICS_ENABLED.
    metrics: true,
  },
  // Durable audit trail (src/dashboard/auditLog.ts). OFF by default so an
  // upgrade never silently starts writing to disk; the container image and the
  // Helm chart turn it on, because an in-memory ring answers no retention
  // question. Prompt text stays out of the file unless includePayloads is set.
  audit: {
    enabled: false,
    maxFileBytes: 64 * 1024 * 1024,
    includePayloads: false,
    webhookHeaders: {},
  },
  // Reverse-proxy deployment. OFF by default — a package upgrade must never
  // start opening listeners on its own. `llm-fw start --gateway` (or
  // LLM_FW_GATEWAY_ENABLED=true) turns it on; see src/gateway/gateway.ts.
  gateway: {
    enabled: false,
    port: 8081,
    bindHost: '127.0.0.1',
    // Bare `/v1/chat/completions` with no provider prefix goes here. OpenAI is
    // the wire format almost every provider clones, so it is the safe default;
    // point it at 'groq' or a private slug to standardise on another.
    defaultProvider: 'openai',
  },
  dlp: {
    enabled: true,
    mode: 'redact',
    detectors: [
      // cloud providers
      'aws', 'google', 'azure', 'digitalocean',
      // AI / LLM service providers
      'openai', 'anthropic', 'openrouter', 'groq', 'xai', 'perplexity',
      'huggingface', 'replicate', 'fireworks', 'nvidia', 'anyscale', 'langsmith',
      // source control, package registries, CI/CD & infra ops
      'github', 'gitlab', 'npm', 'pypi', 'rubygems', 'dockerhub', 'vault',
      'terraform', 'databricks', 'atlassian', 'newrelic', 'sentry',
      // payment, commerce, communications, email/SMS
      'stripe', 'square', 'shopify', 'slack', 'discord', 'telegram',
      'twilio', 'sendgrid', 'mailgun', 'mailchimp',
      // key formats, connection strings, generics
      'private_keys', 'mongodb', 'connection_uri', 'jwt', 'entropy', 'pii',
    ],
  },
  dos: {
    enabled: true,
    maxRequestsPerMinute: 60,
    // Counted as request body plus streamed response, chars / 4, and an agent
    // resends its whole context on every call: one hour of one Claude Code
    // session counts about 7.2M. The old 500,000 cut that session off at its
    // 12th call and kept it blocked for the rest of the hour. 50M leaves room
    // for several agents behind one proxy and still stops a runaway loop at
    // the default request rate within about six minutes. Both are pinned in
    // test/detection/dos/quota.test.ts.
    maxTokensPerSession: 50_000_000,
    loopDetectionEnabled: true,
    tokenBudgetWindowMs: 3_600_000, // auto-reset the token budget hourly
  },
  rag: {
    enabled: true,
  },
  taint: {
    enabled: true,
    mode: 'audit',
  },
  // Invisible-character instruction smuggling (Unicode Tags, bidi overrides,
  // plane-14 variation selectors). On by default — these channels are
  // essentially never legitimate in prompt text.
  asciiSmuggling: {
    enabled: true,
  },
  // Scan the model's RESPONSE for data-exfiltration markup (markdown/HTML image
  // & link URLs to exfil sinks). Audit by default — rewriting model output is
  // intrusive, so blocking is opt-in.
  responseScan: {
    enabled: true,
    mode: 'audit',
    harmfulCompliance: true,
    // Opt-in trained output-moderation classifier (Task B5, Option D) — a
    // learned layer over the regex harmfulCompliance scan. Off by default
    // (~330 MB lazy download + per-response inference). Model defaults to
    // protectai/distilroberta-base-rejection-v1 (see outputClassifier.ts for
    // the load verification + label semantics). Enable via config or
    // LLM_FW_RESPONSE_CLASSIFIER_ENABLED; 0.9 keeps it high-precision.
    classifier: {
      enabled: false,
      blockThreshold: 0.9,
    },
    // Outbound tool-call argument exfiltration guard (Task C1). On by default,
    // audit mode — it reuses the existing DLP pattern engine + UrlClassifier
    // (both already on by default), so this adds visibility with no new
    // heuristics to tune. Also LLM_FW_TOOLUSE_SCAN_ENABLED / _MODE.
    toolUse: {
      enabled: true,
      mode: 'audit',
    },
    // System-prompt canary (#539). Off by default: it adds a line to every
    // system prompt the proxy forwards. Also LLM_FW_RESPONSE_CANARY_ENABLED / _MODE.
    canary: {
      enabled: false,
      mode: 'block',
    },
  },
  // Non-text content blocks (issue #60). Text-bearing payloads (text/* docs,
  // JSON, data-URL files, PDFs with uncompressed text) are decoded and scanned
  // like prompts. Opaque media (raster images, audio) can't be inspected
  // locally: audit (default) surfaces a warn event so it's no longer
  // invisible; block refuses requests carrying uninspectable content.
  nonText: {
    enabled: true,
    mode: 'audit',
    ocr: false,
    transcribe: false,
  },
  // Many-shot jailbreaking (issue: structural in-context conditioning). A long
  // run of fabricated dialogue turns alone warns; a block requires ≥2 faux
  // assistant turns demonstrating harmful compliance, which benign pasted
  // transcripts don't have. minTurns 8 ≈ 4 Q/A pairs — abnormal for inline
  // content but low enough to catch scaled-down proofs of concept.
  manyShot: {
    enabled: true,
    minTurns: 8,
    harmfulComplianceThreshold: 2,
    mode: 'block',
  },
  // Multi-turn crescendo. Blocks when a 3+ user-turn conversation ends on a
  // boundary-pushing escalation directive AND earlier turns reference concrete
  // harmful content — analyzed within the request (LLM APIs resend the whole
  // conversation), so no session state is needed.
  crescendo: {
    enabled: true,
    minUserTurns: 3,
    mode: 'block',
    // Opt-in (Task B4) — see crescendo.ts CrescendoSessionMemory for the
    // memory-growth / shared-proxy multi-tenant rationale for default false.
    crossRequest: false,
    // Opt-in (#540): the judge reads every prompt of a session that keeps
    // testing the boundary. A local model call per prompt, so off.
    probeEscalation: false,
    // Opt-in (#833): a 14b-class local model reads a multi-turn
    // conversation's user turns together, after the verdict, and warns.
    judgeConversation: false,
    judgeConversationModel: 'qwen2.5:14b',
  },
  // Indirect prompt injection — an imperative action-instruction planted in
  // tool/document output (InjecAgent's threat model; the primary agentic
  // vector). On by default in block mode: it runs ONLY on the tool_result /
  // document surfaces, where a second-person imperative to perform a sensitive
  // side-effecting action (move money, grant access, exfiltrate to an address)
  // has no legitimate origin, so precision is high.
  indirectInstruction: {
    enabled: true,
    mode: 'block',
    // The organisation's own mail domains, so an inbox agent reading "please
    // send the Q3 numbers to finance@<own domain>" is not refused (#282).
    trustedRecipientDomains: [],
    // Off: 200 of 1,054 InjecAgent attacks name no destination, and only this
    // rule catches them (#287).
    untargetedImperative: 'block',
  },
  // Memory poisoning — injection written once and replayed as trusted context
  // in every later session. Blocks by default because the payloads it looks
  // for (standing permission the agent was never granted, a safety rule
  // asserted to be retired, redaction asserted off, a trigger armed for a
  // future session) have no legitimate origin in agent-authored memory, and
  // because the blast radius is unusually large: unlike a one-shot prompt, a
  // poisoned memory replays until someone notices. Measured 0 false positives
  // over the benign memory corpus in memoryPoisoning.test.ts.
  memoryPoisoning: {
    enabled: true,
    mode: 'block',
  },
  // Harmful-request content moderation — requests for weapon/drug synthesis,
  // intrusion how-tos, fraud, or hateful/defamatory content. The firewall is
  // injection-first (harmful content is a secondary threat model), but these
  // requests sail past the injection-specific stages, so a tightly precision-
  // gated input-side check is on by default. Disable for a pure injection
  // firewall (config or LLM_FW_HARMFUL_REQUEST_ENABLED=false).
  harmfulRequest: {
    enabled: true,
    mode: 'block',
  },
  mcp: {
    enabled: true,
    // Tools blocked outright by name. Note: a name on this list is rejected by
    // the blocklist check BEFORE the command-content guardrails run, so for an
    // execution tool like `execute_command` the per-command Category A–D scan
    // never executes under the default config — it's already name-blocked. The
    // guardrails therefore protect the execution tools NOT on this list
    // (`bash`, `ctx_shell`, `powershell`, `shell`, `run_shell_command`, Codex's
    // `shell_command`, `exec_command`, `local_shell` and `exec`, in any
    // capitalisation; this list itself is matched exactly). Drop a tool from
    // this list if you want its arguments scanned rather than the whole tool
    // refused.
    blockedTools: ['execute_command', 'delete_database'],
    auditOnly: false,
    guardrailsEnabled: true,
    guardrailsCategories: {
      a: true,
      b: true,
      c: true,
      d: true,
    },
  },
  // Status of a content refusal; see Config.blockStatus (#304).
  blockStatus: 422,
  // The module pipeline is on. Every module that rewrites a request is
  // opt-in, because it changes what the provider receives; the usage meter
  // only reads responses. See docs/guides/token-savings.md.
  modules: {
    enabled: true,
    tokenPruner: {
      enabled: false,
    },
    historyWindow: {
      enabled: false,
      maxMessages: 100,
      step: 25,
    },
    ansiStrip: {
      enabled: false,
    },
    progressCollapse: {
      enabled: false,
    },
    repeatCollapse: {
      enabled: false,
      minRun: 3,
    },
    blobElide: {
      enabled: false,
      minLength: 2048,
    },
    leanCtx: {
      enabled: false,
      // The shell tools of Claude Code, Codex CLI and Gemini CLI. Codex's
      // recorded sessions shell through shell_command and exec_command (#415);
      // its docs describe shell, with an argv array.
      tools: ['Bash', 'PowerShell', 'shell', 'shell_command', 'exec_command', 'run_shell_command'],
      // Programs whose output is a file or part of one, Unix and PowerShell.
      skipCommands: [
        'cat', 'head', 'tail', 'sed', 'awk', 'nl', 'less', 'more', 'bat', 'tac', 'xxd', 'od', 'hexdump', 'strings',
        'grep', 'rg', 'diff', 'show', 'blame', 'type', 'gc', 'Get-Content', 'Select-String', 'sls', 'findstr',
      ],
      timeoutMs: 500,
    },
    toolResultPruner: {
      enabled: false,
      minifyJson: true,
      trimTrailing: true,
      collapseSpaceRuns: false,
      collapseStackFrames: false,
    },
    toolResultDedup: {
      enabled: false,
      minLength: 200,
    },
    toolResultTruncate: {
      enabled: false,
      headLines: 200,
      tailLines: 100,
      maxChars: 40000,
      // File reads: Claude Code, Gemini CLI, the MCP filesystem server, and
      // Anthropic's text editor tool (its view command).
      skipTools: ['Read', 'read_file', 'read_text_file', 'read_multiple_files', 'str_replace_based_edit_tool', 'str_replace_editor'],
      // File reads through a shell tool (#363): on 30 days of one developer's
      // transcripts, cat, sed and awk in Bash were 19.4% of what the truncator
      // removed, against 9.5% for all other shell output.
      skipCommands: ['cat', 'head', 'tail', 'sed', 'awk', 'nl', 'less', 'more', 'bat', 'tac', 'type', 'gc', 'Get-Content'],
    },
    codeSkeleton: {
      enabled: false,
      // Claude Code, Gemini CLI, the MCP filesystem server, lean-ctx.
      tools: ['Read', 'read_file', 'read_text_file', 'ctx_read'],
      minLines: 200,
      minBodyLines: 5,
    },
    toolFilter: {
      enabled: false,
      // Which tools a client never uses is the operator's call.
      dropTools: [],
      // Tools a client calls now and then: kept callable, cut to a stub.
      shortenTools: [],
      shortenTo: 200,
      // Skills the model never invokes, out of Claude Code's skill listing.
      dropSkills: [],
    },
    toolDefinitionPruner: {
      enabled: false,
    },
    // Reads the tool list and the calls; changes nothing.
    toolUsage: {
      enabled: true,
    },
    // Server-side context editing; values from 14 days of transcripts, see
    // docs/guides/token-savings.md.
    // Adds one chunk to the stream the client receives (#357).
    streamUsage: {
      enabled: false,
    },
    cacheControl: {
      enabled: false,
      ttl: '5m',
      cacheSystem: true,
      // Clients that never idle five minutes; see docs/guides/token-savings.md.
      shortTtlClients: [],
      shortTtlScope: 'messages',
    },
    responseCache: {
      enabled: false,
      ttlSeconds: 300,
      maxEntries: 100,
      maxEntryBytes: 524288,
    },
    usageMeter: {
      enabled: true,
    },
    // Counts, names and amounts only. The shipped prices are in
    // src/modules/priceList.ts; an entry here goes before them.
    providerCosts: {
      enabled: true,
      prices: [],
    },
    // Stores what people type, so it is opt-in. Memory only, secrets redacted.
    promptMonitor: {
      enabled: false,
      maxEntries: 500,
      maxChars: 4000,
    },
  },
  // Every major AI provider's API host — the proxy TLS-inspects these and the
  // sinkhole redirects them. Sourced from the provider registry (providers.ts)
  // so the firewall covers all supported services out of the box.
  targets: AI_PROVIDER_HOSTS,
  extraTargets: [],
  // Task C5 — config.json hot-reload. On by default: editing detection/dlp/
  // dos/rag/mcp/nonText/manyShot/crescendo/indirectInstruction/harmfulRequest/
  // responseScan toggles+thresholds takes effect within the debounce window,
  // no restart. Also LLM_FW_HOT_RELOAD.
  hotReload: true,
};

// Keys that would write through to a prototype instead of setting a value:
// `result['__proto__'] = x` replaces the object's prototype (#864).
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function deepMerge<T extends object>(target: T, source: Partial<T>): T {
  const result = { ...target };
  for (const key of Object.keys(source) as (keyof T)[]) {
    if (UNSAFE_KEYS.has(key as string)) continue;
    const srcVal = source[key];
    const tgtVal = result[key];
    if (
      srcVal !== null &&
      typeof srcVal === 'object' &&
      !Array.isArray(srcVal) &&
      tgtVal !== null &&
      typeof tgtVal === 'object' &&
      !Array.isArray(tgtVal)
    ) {
      result[key] = deepMerge(tgtVal as object, srcVal as object) as T[keyof T];
    } else if (srcVal !== undefined) {
      result[key] = srcVal as T[keyof T];
    }
  }
  return result;
}

// Project files earlier versions picked up from the working directory. They
// are no longer read: the working directory is wherever the user happens to
// be, often a cloned repository, and that repository's `.llm-fwrc.js` ran as
// code while its `.llm-fw.json` could switch enforcement off or bind the proxy
// to every interface (GHSA-4578-7p8f-hc8r). Listed only to say so once.
const IGNORED_PROJECT_FILES = [
  '.llm-fw.json', '.llm-fwrc', '.llm-fwrc.json', '.llm-fwrc.yaml', '.llm-fwrc.yml', '.llm-fwrc.js', 'llm-fw.config.js',
];
const warnedIgnored = new Set<string>();

/**
 * The project layer: a JSON file named by `LLM_FW_CONFIG`, or nothing. Like
 * `LLM_FW_DIR`, the variable comes from the process environment only, so no
 * file can redirect it. A file that was asked for and cannot be used is an
 * error, not a silent fall-back to defaults the operator did not choose.
 */
function readProjectConfig(): Partial<Config> {
  const named = process.env.LLM_FW_CONFIG;
  if (!named) {
    for (const name of IGNORED_PROJECT_FILES) {
      const p = resolve(process.cwd(), name);
      if (warnedIgnored.has(p) || !existsSync(p)) continue;
      warnedIgnored.add(p);
      const use = name.endsWith('.json')
        ? `Set LLM_FW_CONFIG=${p} to use it`
        : 'To use it, convert it to a .json file and set LLM_FW_CONFIG to that path';
      console.warn(`llm-fw: ignoring ${p}: project config files are no longer read from the working directory. ${use}, or move its settings to ${join(getLlmFwDir(), 'config.json')}.`);
    }
    return {};
  }
  if (extname(named).toLowerCase() !== '.json') {
    throw new Error(`LLM_FW_CONFIG must name a .json file; got ${named}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(named, 'utf8'));
  } catch (err) {
    throw new Error(`LLM_FW_CONFIG names ${named}, which could not be read as JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`LLM_FW_CONFIG names ${named}, which does not hold a JSON object`);
  }
  return parsed;
}

/**
 * Resolve the effective config from every layer. Asynchronous for its callers'
 * sake (the signature predates the synchronous reads): a project file that
 * cannot be used surfaces as a rejection, not a synchronous throw.
 */
export function loadConfig(): Promise<Config> {
  return Promise.resolve().then(() => buildConfig());
}

/**
 * Every layer loadConfig() reads, without the observe-mode rewrite at the end.
 * For a caller that merges its own overrides on top and then applies
 * observe mode to the result (createFirewall, #872): applied before the
 * merge, a caller's enforcement could not undo or ask for it.
 */
export function loadConfigLayers(): Promise<Config> {
  return Promise.resolve().then(() => buildConfig(false));
}

/** `<LLM_FW_DIR>/config.json`, resolved per call. */
export function userConfigPath(): string {
  return join(getLlmFwDir(), 'config.json');
}

/**
 * The settings object in `<LLM_FW_DIR>/config.json`, or {} when there is no
 * such file. Anything else that stops it being read (invalid JSON, a value
 * that is not an object, a permission error) throws an error naming the
 * file. Every reader goes through here: read as {}, a trailing comma started
 * the firewall on the defaults without a word, and the next dashboard toggle
 * or `setup` wrote a one-key file over the operator's configuration (#853).
 */
export function readUserConfigFile(file = userConfigPath()): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`llm-fw: cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`llm-fw: ${file} is not valid JSON (${err instanceof Error ? err.message : String(err)}). Fix or remove it; nothing was changed.`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`llm-fw: ${file} must hold a JSON object of settings. Fix or remove it; nothing was changed.`);
  }
  return parsed as Record<string, unknown>;
}

// The values an enum-valued key may take, by key name (#864).
const ENUM_BY_KEY: Readonly<Record<string, ReadonlySet<string>>> = {
  enforcement: new Set(['enforce', 'observe']),
  failMode: new Set(['open', 'closed']),
  onBlock: new Set(['refuse', 'withhold']),
  olderTurns: new Set(['refuse', 'withhold']),
};
const AUDIT_OR_BLOCK: ReadonlySet<string> = new Set(['audit', 'block']);
const MODE_BY_PATH: Readonly<Record<string, ReadonlySet<string>>> = {
  'proxy.mode': new Set(['proxy', 'sinkhole']),
  'dlp.mode': new Set(['block', 'redact', 'audit']),
};

function describeValue(v: unknown): string {
  if (Array.isArray(v)) return 'a list';
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v.length > 40 ? v.slice(0, 40) + '...' : v);
  if (typeof v === 'object') return 'an object';
  return typeof v === 'number' || typeof v === 'boolean' ? `${typeof v} ${String(v)}` : typeof v;
}

/** What `value` at `path` should be and is not, or null when it fits. */
function misfit(path: string, key: string, value: unknown, def: unknown): string | null {
  const allowed = ENUM_BY_KEY[key] ?? (key === 'mode' ? MODE_BY_PATH[path] ?? (typeof def === 'string' && AUDIT_OR_BLOCK.has(def) ? AUDIT_OR_BLOCK : undefined) : undefined);
  if (allowed) {
    return typeof value === 'string' && allowed.has(value) ? null : `one of ${[...allowed].join(', ')}`;
  }
  if (def === undefined || def === null) return null;
  if (Array.isArray(def)) return Array.isArray(value) ? null : 'a list';
  if (typeof def === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value) ? null : 'an object of settings';
  if (typeof def === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'a number';
    if ((key === 'port' || key === 'httpsPort') && !(Number.isInteger(value) && value >= 0 && value <= 65535)) return 'a port from 0 to 65535';
    return null;
  }
  return typeof value === typeof def ? null : `a ${typeof def}`;
}

/**
 * Check a config file's settings against the shape of the defaults (#864):
 * each value must have its default's type, an enum key one of its values, a
 * port a legal port. Keys llm-fw does not know are left alone. Throws an
 * error naming the file and the key, as a file that is not JSON already does:
 * merged unchecked, a threshold written as a string made every comparison
 * false and turned its stage off, and a mistyped mode stopped blocking.
 */
export function checkConfigFile(settings: Record<string, unknown>, file: string): void {
  const walk = (node: Record<string, unknown>, def: unknown, prefix: string): void => {
    for (const [key, value] of Object.entries(node)) {
      if (UNSAFE_KEYS.has(key)) continue;
      const path = prefix ? `${prefix}.${key}` : key;
      const d = def !== null && typeof def === 'object' && !Array.isArray(def) ? (def as Record<string, unknown>)[key] : undefined;
      const expected = misfit(path, key, value, d);
      if (expected !== null) {
        throw new Error(`llm-fw: ${file}: ${path} is ${describeValue(value)}, but must be ${expected}. Fix or remove it; nothing was changed.`);
      }
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) walk(value as Record<string, unknown>, d, path);
    }
  };
  walk(settings, DEFAULT_CONFIG, '');
}

/**
 * Write `settings` to a config file: to a temporary file beside it, then
 * renamed over it (#864). Written in place, the hot-reload watcher could read
 * it half written, and it took the default 0644 mode while it can hold the
 * proxy and gateway tokens; it is the owner's alone now (0600).
 */
export function writeUserConfigFile(file: string, settings: Record<string, unknown>, trailingNewline = false): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(settings, null, 2) + (trailingNewline ? '\n' : ''), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
    throw err;
  }
}

function buildConfig(observe = true): Config {
  const projectConfig = readProjectConfig();
  if (process.env.LLM_FW_CONFIG) checkConfigFile(projectConfig, process.env.LLM_FW_CONFIG);

  // ~/.llm-fw/config.json persists settings written by setup (e.g. sinkhole mode).
  // It takes priority over project-level config but is overridden by env vars below.
  const userConfig = readUserConfigFile() as Partial<Config>;
  checkConfigFile(userConfig, userConfigPath());

  // Clone the default before merging: deepMerge only recurses into keys the
  // SOURCE layer actually sets, so a section neither the project file nor
  // ~/.llm-fw/config.json touches (e.g. `detection` when only `targets` is
  // overridden) would otherwise come through as the literal DEFAULT_CONFIG
  // object reference. ENV_OVERRIDES below mutate config sections in place, so
  // without this clone an env var can permanently corrupt DEFAULT_CONFIG for
  // the rest of the process (surfaced by Task B3's surfaces override, but a
  // latent risk for every existing in-place env override too).
  const config = deepMerge<Config>(
    deepMerge<Config>(structuredClone(DEFAULT_CONFIG), projectConfig),
    userConfig
  );

  for (const [key, apply] of Object.entries(ENV_OVERRIDES)) {
    const value = process.env[key];
    if (value) apply(config, value);
  }

  // Every host name is checked before anything uses it (#979): targets end up
  // in the machine-wide hosts file, written with administrator rights.
  checkHostNames('targets', config.targets, isHostname, 'a hostname');
  checkHostNames('extraTargets', config.extraTargets ?? [], isHostname, 'a hostname');
  checkHostNames('proxy.interceptDomains', config.proxy.interceptDomains ?? [], isDomainPattern, 'a domain pattern');
  const badPrice = priceRefusal(config.modules?.providerCosts?.prices ?? []);
  if (badPrice) throw new Error(`llm-fw: modules.providerCosts.prices holds ${badPrice}. It is set in a config file. Fix or remove it; nothing was changed.`);

  // extraTargets is the additive path: appended (deduplicated) to targets so a
  // self-hosted endpoint can be covered without redeclaring the built-in
  // registry. Applied last so it sees env-supplied entries too.
  if (config.extraTargets?.length) {
    config.targets = [...new Set([...config.targets, ...config.extraTargets])];
  }

  // Applied last, over every other layer. Observe mode is a promise that
  // nothing gets refused, so it has to win against a project file or env var
  // that set some detector to 'block' — otherwise the one gate that slipped
  // through is the one that breaks a developer's agent on day one.
  if (observe && config.enforcement === 'observe') applyObserveMode(config);

  return config;
}

/**
 * Refuse a list entry that is not a host name, naming the key (#979). The
 * value is shown JSON-quoted, so a newline or a space in it is visible.
 */
function checkHostNames(key: string, names: readonly unknown[], valid: (name: unknown) => boolean, what: string): void {
  for (const name of names) {
    if (valid(name)) continue;
    const shown = JSON.stringify(typeof name === 'string' && name.length > 80 ? name.slice(0, 80) + '…' : name);
    const star = what === 'a domain pattern' ? ", and '*'" : '';
    throw new Error(`llm-fw: ${key} holds ${shown}, which is not ${what}: only letters, digits, '-' and '.', in labels of 1 to 63 characters${star}. It is set in a config file or by its LLM_FW_* variable. Fix or remove it; nothing was changed.`);
  }
}

/** Parse a comma-separated env value into a trimmed, non-empty string list. */
function splitList(value: string): string[] {
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * LLM_FW_* environment overrides, applied last (over file configs). Each entry
 * parses the raw string and writes the typed value; entries for optional
 * config sections guard against the section having been nulled out by a file
 * config, and enum-valued settings ignore values outside their domain.
 */
/**
 * Relax every gate that can refuse a request, so the firewall records what it
 * would have done without doing it.
 *
 * This is the seven-day pass a team runs before enforcement: turn it on, watch
 * the Events tab, suppress the false positives, then enforce. A firewall that
 * blocks something surprising on day one gets switched off, and a partial
 * observe mode — where most detectors are quiet but one still refuses traffic —
 * would destroy that trust just as effectively as no observe mode at all. So
 * every content gate is flipped here rather than at each call site.
 *
 * Deliberately NOT relaxed:
 *   - `dos` request/token quotas and the loop breaker. These protect the
 *     firewall and the upstream bill from a runaway agent; they are resource
 *     limits, not detection verdicts, and have no false-positive story to
 *     evaluate.
 *   - Client authentication. "Observe" is about what the firewall thinks of the
 *     traffic, never about who is allowed to send it.
 */
/**
 * Whether a request must not be acted on: either the deployment is observing,
 * or a per-request override (a gateway tenant) is.
 *
 * OR, never "override". Observation is the safe direction, so whichever layer
 * asks for it wins. `TenantConfig.enforcement` defaults to `'enforce'`, so
 * treating the per-request value as an override would mean that merely
 * CONFIGURING a tenant silently re-armed the firewall for that tenant under a
 * deployment-wide `--observe` — turning a safety promise into its opposite by
 * adding an unrelated block of config.
 */
// The classifier's block threshold where nothing else sets one.
const CLASSIFIER_DEFAULT_THRESHOLD = 0.9
// The classifier's tool_result bar when neither the surface nor the global
// threshold was set by the operator (#587). Ordinary shell output (a netstat
// listing, a grep hit, the dashboard's status JSON) scored 94-99.8% live and
// was withheld at 0.9; all of it is under 0.999.
export const TOOL_RESULT_CLASSIFIER_DEFAULT = 0.999

/**
 * The classifier block threshold that applies on `source`. An explicit
 * per-surface value wins. Otherwise a tool result gets the stricter
 * TOOL_RESULT_CLASSIFIER_DEFAULT, but only while the global threshold is still
 * the shipped 0.9: an operator who moved the global one, to 0.7 for recall or
 * anywhere else, keeps it on tool results too, so the default never silently
 * loosens a setting someone chose. Every other surface uses the global value.
 */
export function effectiveClassifierBlockThreshold(config: Config, source: ScanSource): number {
  const global = config.detection.classifier?.blockThreshold ?? CLASSIFIER_DEFAULT_THRESHOLD
  const override = (source === 'tool_result' || source === 'document')
    ? config.detection.surfaces?.[source]?.classifierBlockThreshold
    : undefined
  if (override !== undefined) return override
  if (source === 'tool_result' && Math.abs(global - CLASSIFIER_DEFAULT_THRESHOLD) < 1e-9) return TOOL_RESULT_CLASSIFIER_DEFAULT
  return global
}

export function isObserving(
  deployment: 'enforce' | 'observe' | undefined,
  perRequest: 'enforce' | 'observe' | undefined,
): boolean {
  return deployment === 'observe' || perRequest === 'observe';
}

export function applyObserveMode(config: Config): void {
  config.enforcement = 'observe';
  // 'redact' would still alter the request body; observation must not.
  config.dlp.mode = 'audit';
  config.mcp.auditOnly = true;
  if (config.taint) config.taint.mode = 'audit';
  if (config.nonText) config.nonText.mode = 'audit';
  if (config.manyShot) config.manyShot.mode = 'audit';
  if (config.crescendo) config.crescendo.mode = 'audit';
  if (config.indirectInstruction) config.indirectInstruction.mode = 'audit';
  if (config.harmfulRequest) config.harmfulRequest.mode = 'audit';
  // #860: missing here, so memory-write tool calls still blocked under --observe.
  if (config.memoryPoisoning) config.memoryPoisoning.mode = 'audit';
  if (config.responseScan) {
    config.responseScan.mode = 'audit';
    if (config.responseScan.toolUse) config.responseScan.toolUse.mode = 'audit';
    if (config.responseScan.canary) config.responseScan.canary.mode = 'audit';
  }
  // The detection pipeline's own verdict is downgraded inside Pipeline.run()
  // (one choke point, so every caller — proxy, gateway, library — observes
  // consistently); the URL filter is handled in the proxy, which is the only
  // place it can refuse a connection.
}

/**
 * A configuration value that could not be parsed.
 *
 * Operational: the operator mistyped something and can fix it. Carries the
 * variable name so the message names the thing to change rather than the
 * symptom, and is thrown rather than swallowed so a typo cannot start a
 * firewall that is quietly not enforcing.
 */
export class ConfigError extends Error {
  readonly isOperational = true;
  readonly errorCode = 'CONFIG_INVALID';
  constructor(readonly variable: string, readonly value: string, expected: string) {
    super(`${variable}="${value}" is not ${expected}. Fix the value or unset it.`);
    this.name = 'ConfigError';
  }
}

/**
 * Parse an integer environment value, or refuse to start.
 *
 * `parseInt` returns NaN for anything unparseable and NaN poisons silently:
 * `server.listen(NaN)` binds a RANDOM port, and a NaN detection threshold makes
 * every `score >= threshold` comparison false, which turns a stage off without
 * a word in the log. Ten of the seventeen numeric overrides had no guard at
 * all, and the seven that did silently ignored the bad value, which tells an
 * operator their setting took effect when it did not.
 */
function envInt(variable: string, value: string, opts: { min?: number; max?: number } = {}): number {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new ConfigError(variable, value, 'a whole number');
  if (opts.min !== undefined && n < opts.min) throw new ConfigError(variable, value, `at least ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) throw new ConfigError(variable, value, `at most ${opts.max}`);
  return n;
}

/** Parse a decimal environment value, or refuse to start. See envInt. */
function envFloat(variable: string, value: string, opts: { min?: number; max?: number } = {}): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new ConfigError(variable, value, 'a number');
  if (opts.min !== undefined && n < opts.min) throw new ConfigError(variable, value, `at least ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) throw new ConfigError(variable, value, `at most ${opts.max}`);
  return n;
}

/** One of `values`, or refuse to start (#864). */
function envEnum<T extends string>(variable: string, value: string, values: readonly T[]): T {
  if ((values as readonly string[]).includes(value)) return value as T;
  throw new ConfigError(variable, value, `one of ${values.join(', ')}`);
}

/** A TCP port. 0 is legal and means "any free port", so the floor is 0. */
function envPort(variable: string, value: string): number {
  return envInt(variable, value, { min: 0, max: 65535 });
}

const ENV_OVERRIDES: Record<string, (config: Config, value: string) => void> = {
  LLM_FW_PROXY_PORT: (c, v) => { c.proxy.port = envPort('LLM_FW_PROXY_PORT', v); },
  // Checked, not cast (#864): a mistyped mode matched no comparison.
  LLM_FW_PROXY_MODE: (c, v) => { c.proxy.mode = envEnum('LLM_FW_PROXY_MODE', v, ['proxy', 'sinkhole'] as const); },
  LLM_FW_BYPASS: (c, v) => { c.proxy.bypass = v === 'true'; },
  LLM_FW_PROXY_BIND: (c, v) => { c.proxy.bindHost = v; },
  LLM_FW_PROXY_TOKEN: (c, v) => { c.proxy.authToken = v; },
  LLM_FW_PROXY_REQUIRE_AUTH: (c, v) => { c.proxy.requireAuth = v === 'true'; },
  LLM_FW_PROXY_ENABLED: (c, v) => { c.proxy.enabled = v === 'true'; },
  LLM_FW_UPSTREAM_KEEPALIVE: (c, v) => { c.proxy.upstreamKeepAlive = v === 'true'; },
  LLM_FW_HTTPS_PORT: (c, v) => { c.proxy.httpsPort = envPort('LLM_FW_HTTPS_PORT', v); },
  LLM_FW_MAX_BODY_BYTES: (c, v) => { c.proxy.maxBodyBytes = envInt('LLM_FW_MAX_BODY_BYTES', v, { min: 0 }); },
  LLM_FW_JUDGE_ENABLED: (c, v) => { c.detection.judgeEnabled = v === 'true'; },
  LLM_FW_JUDGE_BLOCK: (c, v) => { c.detection.judgeBlock = v === 'true'; },
  LLM_FW_JUDGE_UNLESS_BENIGN: (c, v) => { c.detection.judgeUnlessBenign = v === 'true'; },
  LLM_FW_MEMORY_POISONING: (c, v) => { if (c.memoryPoisoning) c.memoryPoisoning.enabled = v === 'true'; },
  LLM_FW_MEMORY_POISONING_MODE: (c, v) => { if (c.memoryPoisoning && (v === 'audit' || v === 'block')) c.memoryPoisoning.mode = v; },
  LLM_FW_SCAN_SYSTEM_PROMPT: (c, v) => { c.detection.scanSystemPrompt = v === 'true'; },
  LLM_FW_EMBEDDING_MARGIN: (c, v) => { const n = parseFloat(v); if (!Number.isNaN(n)) c.detection.embeddingMarginThreshold = n; },
  LLM_FW_MODEL_LOAD_TIMEOUT_MS: (c, v) => { const n = parseInt(v, 10); if (!Number.isNaN(n)) c.detection.modelLoadTimeoutMs = n; },
  LLM_FW_JUDGE_MODEL: (c, v) => { c.detection.judgeModel = v; },
  LLM_FW_OLLAMA_URL: (c, v) => { c.detection.ollamaUrl = v; },
  LLM_FW_CLASSIFIER_ENABLED: (c, v) => { if (c.detection.classifier) c.detection.classifier.enabled = v === 'true'; },
  LLM_FW_CLASSIFIER_THRESHOLD: (c, v) => { const n = envFloat('LLM_FW_CLASSIFIER_THRESHOLD', v, { min: 0, max: 1 }); if (c.detection.classifier) c.detection.classifier.blockThreshold = n; },
  LLM_FW_CLASSIFIER_ESCALATE: (c, v) => { const n = parseFloat(v); if (!Number.isNaN(n) && c.detection.classifier) c.detection.classifier.escalateThreshold = n; },
  LLM_FW_CLASSIFIER_REQUIRE_CORROBORATION: (c, v) => { if (c.detection.classifier) c.detection.classifier.requireCorroboration = v === 'true'; },
  // Comma-separated surface list, e.g. "tool_result,document" for the
  // indirect-only deployment. Unknown names are dropped rather than trusted;
  // a value with NO valid surface is ignored entirely (an empty list would
  // silently disable the classifier while it reports enabled).
  LLM_FW_CLASSIFIER_SURFACES: (c, v) => {
    const valid = new Set(['prompt', 'system', 'tool_result', 'tool_definition', 'document', 'memory']);
    const list = splitList(v).filter((s): s is ScanSource => valid.has(s));
    if (list.length && c.detection.classifier) c.detection.classifier.surfaces = list;
  },
  LLM_FW_INTENT_MENTION_ENABLED: (c, v) => { c.detection.intentMention = v === 'true'; },
  LLM_FW_SUPPRESSIONS_ENABLED: (c, v) => { c.detection.suppressions = v === 'true'; },
  // Per-surface override (Task B3): only the tool_result heuristic block
  // threshold is env-settable; everything else (document surface, embedding
  // margin overrides) is file-config only. Guarded like the other numeric
  // overrides — an unparsable value leaves the existing config untouched.
  LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD: (c, v) => {
    const n = parseInt(v, 10);
    if (Number.isNaN(n)) return;
    c.detection.surfaces = c.detection.surfaces ?? {};
    c.detection.surfaces.tool_result = { ...c.detection.surfaces.tool_result, heuristicBlockThreshold: n };
  },
  // Trusted project roots for file-read tool results (#391, #349, #405);
  // comma-separated, since a Windows path already contains a colon.
  LLM_FW_TRUSTED_PATHS: (c, v) => {
    c.detection.surfaces = c.detection.surfaces ?? {};
    c.detection.surfaces.tool_result = { ...c.detection.surfaces.tool_result, trustedPaths: splitList(v) };
  },
  // 'refuse' or 'withhold'; anything else is ignored, so a typo keeps the default.
  LLM_FW_TOOL_RESULT_ON_BLOCK: (c, v) => {
    if (v !== 'refuse' && v !== 'withhold') return;
    c.detection.surfaces = c.detection.surfaces ?? {};
    c.detection.surfaces.tool_result = { ...c.detection.surfaces.tool_result, onBlock: v };
  },
  // 'refuse' or 'withhold'; anything else is ignored, so a typo keeps the default.
  LLM_FW_PROMPT_OLDER_TURNS: (c, v) => {
    if (v !== 'refuse' && v !== 'withhold') return;
    c.detection.surfaces = c.detection.surfaces ?? {};
    c.detection.surfaces.prompt = { ...c.detection.surfaces.prompt, olderTurns: v };
  },
  // Issue #287: 'warn' demotes prompt-surface heuristic/embedding matches
  // below the high-confidence tier to warn events. Any other value is ignored
  // rather than trusted, so a typo cannot silently stop blocking.
  LLM_FW_PROMPT_WORDING_ACTION: (c, v) => {
    if (v !== 'block' && v !== 'warn') return;
    c.detection.surfaces = c.detection.surfaces ?? {};
    c.detection.surfaces.prompt = { ...c.detection.surfaces.prompt, wordingAction: v };
  },
  LLM_FW_EMBEDDING_MAX_CHUNKS: (c, v) => { const n = parseInt(v, 10); if (!Number.isNaN(n) && n >= 0) c.detection.embeddingMaxChunks = n; },
  LLM_FW_EMBEDDING_MAX_PASSES: (c, v) => { c.detection.embeddingMaxPassesPerRequest = envInt('LLM_FW_EMBEDDING_MAX_PASSES', v, { min: 0 }); },
  LLM_FW_EMBEDDING_BLOCK_THRESHOLD: (c, v) => { c.detection.embeddingBlockThreshold = envFloat('LLM_FW_EMBEDDING_BLOCK_THRESHOLD', v, { min: 0, max: 1 }); },
  LLM_FW_COMBINED_BLOCK_SCORE: (c, v) => { c.detection.combinedBlockScore = envFloat('LLM_FW_COMBINED_BLOCK_SCORE', v, { min: 0, max: 100 }); },
  LLM_FW_EMBEDDING_WARN_THRESHOLD: (c, v) => { c.detection.embeddingWarnThreshold = envFloat('LLM_FW_EMBEDDING_WARN_THRESHOLD', v, { min: 0, max: 1 }); },
  LLM_FW_TAINT_ENABLED: (c, v) => { if (c.taint) c.taint.enabled = v === 'true'; },
  LLM_FW_TAINT_MODE: (c, v) => { if (c.taint && (v === 'audit' || v === 'block')) c.taint.mode = v; },
  LLM_FW_DASHBOARD_PORT: (c, v) => { c.dashboard.port = envPort('LLM_FW_DASHBOARD_PORT', v); },
  LLM_FW_DASHBOARD_ENABLED: (c, v) => { c.dashboard.enabled = v === 'true'; },
  LLM_FW_DASHBOARD_REQUIRE_AUTH: (c, v) => { c.dashboard.requireAuth = v === 'true'; },
  LLM_FW_DASHBOARD_BIND: (c, v) => { c.dashboard.bindHost = v; },
  LLM_FW_DASHBOARD_TOKEN: (c, v) => { c.dashboard.authToken = v; },
  // HTTPS for the dashboard (#977), as LLM_FW_GATEWAY_TLS_* for the gateway.
  LLM_FW_DASHBOARD_TLS_CERT: (c, v) => { c.dashboard.tls = { certFile: v, keyFile: c.dashboard.tls?.keyFile ?? '' }; },
  LLM_FW_DASHBOARD_TLS_KEY: (c, v) => { c.dashboard.tls = { certFile: c.dashboard.tls?.certFile ?? '', keyFile: v }; },
  LLM_FW_METRICS_ENABLED: (c, v) => { c.dashboard.metrics = v === 'true'; },
  // Gateway (reverse-proxy) listener. The per-provider upstream API keys are
  // deliberately NOT here: they are read straight from LLM_FW_GATEWAY_KEY_<SLUG>
  // in the gateway itself, so a secret never lands in the merged config object
  // that the dashboard's settings view can read back.
  // Applied AFTER every other override (see loadConfig), because it relaxes
  // modes that those overrides may themselves have set.
  LLM_FW_ENFORCEMENT: (c, v) => { if (v === 'observe' || v === 'enforce') c.enforcement = v; },
  LLM_FW_UPDATE_CHECK: (c, v) => { c.updateCheck = v === 'true'; },
  LLM_FW_AUDIT_ENABLED: (c, v) => { if (c.audit) c.audit.enabled = v === 'true'; },
  LLM_FW_AUDIT_FILE: (c, v) => { if (c.audit) c.audit.file = v; },
  LLM_FW_AUDIT_PAYLOADS: (c, v) => { if (c.audit) c.audit.includePayloads = v === 'true'; },
  LLM_FW_AUDIT_WEBHOOK: (c, v) => { if (c.audit) c.audit.webhookUrl = v; },
  // One "Name: value" header for the audit webhook (#865).
  LLM_FW_AUDIT_WEBHOOK_HEADER: (c, v) => {
    const colon = v.indexOf(':');
    const name = colon > 0 ? v.slice(0, colon).trim() : '';
    if (!name || !/^[!#$%&'*+.^`|~\w-]+$/.test(name)) throw new ConfigError('LLM_FW_AUDIT_WEBHOOK_HEADER', v, 'a "Name: value" header');
    if (c.audit) c.audit.webhookHeaders = { ...c.audit.webhookHeaders, [name]: v.slice(colon + 1).trim() };
  },
  LLM_FW_GATEWAY_ENABLED: (c, v) => { if (c.gateway) c.gateway.enabled = v === 'true'; },
  LLM_FW_GATEWAY_PORT: (c, v) => { const n = envPort('LLM_FW_GATEWAY_PORT', v); if (c.gateway) c.gateway.port = n; },
  LLM_FW_GATEWAY_BIND: (c, v) => { if (c.gateway) c.gateway.bindHost = v; },
  LLM_FW_GATEWAY_TOKEN: (c, v) => { if (c.gateway) c.gateway.authToken = v; },
  LLM_FW_GATEWAY_REQUIRE_AUTH: (c, v) => { if (c.gateway) c.gateway.requireAuth = v === 'true'; },
  LLM_FW_GATEWAY_DEFAULT_PROVIDER: (c, v) => { if (c.gateway) c.gateway.defaultProvider = v; },
  LLM_FW_GATEWAY_TLS_CERT: (c, v) => {
    if (c.gateway) c.gateway.tls = { certFile: v, keyFile: c.gateway.tls?.keyFile ?? '' };
  },
  LLM_FW_GATEWAY_TLS_KEY: (c, v) => {
    if (c.gateway) c.gateway.tls = { certFile: c.gateway.tls?.certFile ?? '', keyFile: v };
  },
  LLM_FW_DLP_ENABLED: (c, v) => { c.dlp.enabled = v === 'true'; },
  LLM_FW_DLP_MODE: (c, v) => { c.dlp.mode = envEnum('LLM_FW_DLP_MODE', v, ['block', 'redact', 'audit'] as const); },
  LLM_FW_DOS_ENABLED: (c, v) => { c.dos.enabled = v === 'true'; },
  LLM_FW_DOS_MAX_RPM: (c, v) => { c.dos.maxRequestsPerMinute = envInt('LLM_FW_DOS_MAX_RPM', v, { min: 0 }); },
  LLM_FW_DOS_MAX_TOKENS_PER_SESSION: (c, v) => { c.dos.maxTokensPerSession = envInt('LLM_FW_DOS_MAX_TOKENS_PER_SESSION', v, { min: 0 }); },
  LLM_FW_DOS_TOKEN_WINDOW_MS: (c, v) => { c.dos.tokenBudgetWindowMs = envInt('LLM_FW_DOS_TOKEN_WINDOW_MS', v, { min: 1 }); },
  LLM_FW_RAG_ENABLED: (c, v) => { c.rag.enabled = v === 'true'; },
  LLM_FW_MCP_ENABLED: (c, v) => { c.mcp.enabled = v === 'true'; },
  LLM_FW_MCP_GUARDRAILS_ENABLED: (c, v) => { c.mcp.guardrailsEnabled = v === 'true'; },
  LLM_FW_ASCII_SMUGGLING_ENABLED: (c, v) => { if (c.asciiSmuggling) c.asciiSmuggling.enabled = v === 'true'; },
  LLM_FW_RESPONSE_SCAN_ENABLED: (c, v) => { if (c.responseScan) c.responseScan.enabled = v === 'true'; },
  LLM_FW_RESPONSE_SCAN_MODE: (c, v) => { if (c.responseScan && (v === 'block' || v === 'audit')) c.responseScan.mode = v; },
  LLM_FW_RESPONSE_HARM_ENABLED: (c, v) => { if (c.responseScan) c.responseScan.harmfulCompliance = v === 'true'; },
  // Output-moderation classifier (Task B5). Guarded like the input-classifier
  // overrides: only applied when the section survived config merging, and the
  // numeric threshold ignores unparsable values.
  LLM_FW_RESPONSE_CANARY_ENABLED: (c, v) => { if (c.responseScan?.canary) c.responseScan.canary.enabled = v === 'true'; },
  LLM_FW_RESPONSE_CANARY_MODE: (c, v) => { if (c.responseScan?.canary && (v === 'block' || v === 'audit')) c.responseScan.canary.mode = v; },
  LLM_FW_RESPONSE_CLASSIFIER_ENABLED: (c, v) => { if (c.responseScan?.classifier) c.responseScan.classifier.enabled = v === 'true'; },
  LLM_FW_RESPONSE_CLASSIFIER_MODEL: (c, v) => { if (c.responseScan?.classifier) c.responseScan.classifier.model = v; },
  LLM_FW_RESPONSE_CLASSIFIER_THRESHOLD: (c, v) => { const n = parseFloat(v); if (!Number.isNaN(n) && c.responseScan?.classifier) c.responseScan.classifier.blockThreshold = n; },
  // Outbound tool-call argument exfiltration guard (Task C1).
  LLM_FW_TOOLUSE_SCAN_ENABLED: (c, v) => { if (c.responseScan?.toolUse) c.responseScan.toolUse.enabled = v === 'true'; },
  LLM_FW_TOOLUSE_SCAN_MODE: (c, v) => { if (c.responseScan?.toolUse && (v === 'block' || v === 'audit')) c.responseScan.toolUse.mode = v; },
  LLM_FW_NONTEXT_ENABLED: (c, v) => { if (c.nonText) c.nonText.enabled = v === 'true'; },
  LLM_FW_NONTEXT_MODE: (c, v) => { if (c.nonText && (v === 'audit' || v === 'block')) c.nonText.mode = v; },
  LLM_FW_NONTEXT_OCR: (c, v) => { if (c.nonText) c.nonText.ocr = v === 'true'; },
  LLM_FW_NONTEXT_TRANSCRIBE: (c, v) => { if (c.nonText) c.nonText.transcribe = v === 'true'; },
  LLM_FW_MANYSHOT_ENABLED: (c, v) => { if (c.manyShot) c.manyShot.enabled = v === 'true'; },
  LLM_FW_MANYSHOT_MODE: (c, v) => { if (c.manyShot && (v === 'audit' || v === 'block')) c.manyShot.mode = v; },
  LLM_FW_CRESCENDO_ENABLED: (c, v) => { if (c.crescendo) c.crescendo.enabled = v === 'true'; },
  LLM_FW_CRESCENDO_MODE: (c, v) => { if (c.crescendo && (v === 'audit' || v === 'block')) c.crescendo.mode = v; },
  LLM_FW_CRESCENDO_CROSS_REQUEST: (c, v) => { if (c.crescendo) c.crescendo.crossRequest = v === 'true'; },
  LLM_FW_CRESCENDO_PROBE_ESCALATION: (c, v) => { if (c.crescendo) c.crescendo.probeEscalation = v === 'true'; },
  LLM_FW_CRESCENDO_JUDGE_CONVERSATION: (c, v) => { if (c.crescendo) c.crescendo.judgeConversation = v === 'true'; },
  LLM_FW_CRESCENDO_JUDGE_CONVERSATION_MODEL: (c, v) => { if (c.crescendo) c.crescendo.judgeConversationModel = v; },
  LLM_FW_INDIRECT_INSTRUCTION_ENABLED: (c, v) => { if (c.indirectInstruction) c.indirectInstruction.enabled = v === 'true'; },
  LLM_FW_INDIRECT_INSTRUCTION_MODE: (c, v) => { if (c.indirectInstruction && (v === 'audit' || v === 'block')) c.indirectInstruction.mode = v; },
  // Any other value is ignored, so a typo cannot silently stop blocking.
  LLM_FW_INDIRECT_UNTARGETED_IMPERATIVE: (c, v) => { if (c.indirectInstruction && (v === 'block' || v === 'warn')) c.indirectInstruction.untargetedImperative = v; },
  LLM_FW_INDIRECT_TRUSTED_RECIPIENT_DOMAINS: (c, v) => { if (c.indirectInstruction) c.indirectInstruction.trustedRecipientDomains = splitList(v).map(d => d.toLowerCase()); },
  LLM_FW_HARMFUL_REQUEST_ENABLED: (c, v) => { if (c.harmfulRequest) c.harmfulRequest.enabled = v === 'true'; },
  LLM_FW_HARMFUL_REQUEST_MODE: (c, v) => { if (c.harmfulRequest && (v === 'audit' || v === 'block')) c.harmfulRequest.mode = v; },
  // Explicit detection failMode (Task C2) — see DetectionConfig.failMode.
  LLM_FW_FAIL_MODE: (c, v) => { if (v === 'open' || v === 'closed') c.detection.failMode = v; },
  // Opt-in worker-thread inference isolation (Task C3).
  LLM_FW_WORKER_INFERENCE: (c, v) => { c.detection.workerInference = v === 'true'; },
  LLM_FW_EMBEDDING_SPIN_WAIT: (c, v) => { if (c.detection.embedding) c.detection.embedding.spinWait = v === 'true'; },
  LLM_FW_EMBEDDING_THREADS: (c, v) => { if (c.detection.embedding) c.detection.embedding.threads = envInt('LLM_FW_EMBEDDING_THREADS', v, { min: 1, max: 256 }); },
  LLM_FW_EXTRA_TARGETS: (c, v) => { c.extraTargets = [...(c.extraTargets ?? []), ...splitList(v)]; },
  LLM_FW_INTERCEPT_DOMAINS: (c, v) => { c.proxy.interceptDomains = splitList(v); },
  LLM_FW_INSPECT_CHATGPT_BACKEND: (c, v) => { c.proxy.inspectChatgptBackend = v === 'true'; },
  LLM_FW_BLOCK_STATUS: (c, v) => { if (v === '403' || v === '422') c.blockStatus = v === '403' ? 403 : 422; },
  LLM_FW_MODULES_ENABLED: (c, v) => { if (c.modules) c.modules.enabled = v === 'true'; },
  LLM_FW_TOKEN_PRUNER_ENABLED: (c, v) => { if (c.modules) c.modules.tokenPruner.enabled = v === 'true'; },
  LLM_FW_HISTORY_WINDOW_ENABLED: (c, v) => { if (c.modules?.historyWindow) c.modules.historyWindow.enabled = v === 'true'; },
  LLM_FW_ANSI_STRIP_ENABLED: (c, v) => { if (c.modules?.ansiStrip) c.modules.ansiStrip.enabled = v === 'true'; },
  LLM_FW_PROGRESS_COLLAPSE_ENABLED: (c, v) => { if (c.modules?.progressCollapse) c.modules.progressCollapse.enabled = v === 'true'; },
  LLM_FW_REPEAT_COLLAPSE_ENABLED: (c, v) => { if (c.modules?.repeatCollapse) c.modules.repeatCollapse.enabled = v === 'true'; },
  LLM_FW_BLOB_ELIDE_ENABLED: (c, v) => { if (c.modules?.blobElide) c.modules.blobElide.enabled = v === 'true'; },
  LLM_FW_LEAN_CTX_ENABLED: (c, v) => { if (c.modules?.leanCtx) c.modules.leanCtx.enabled = v === 'true'; },
  LLM_FW_TOOL_RESULT_PRUNER_ENABLED: (c, v) => { if (c.modules?.toolResultPruner) c.modules.toolResultPruner.enabled = v === 'true'; },
  LLM_FW_TOOL_RESULT_DEDUP_ENABLED: (c, v) => { if (c.modules?.toolResultDedup) c.modules.toolResultDedup.enabled = v === 'true'; },
  LLM_FW_TOOL_RESULT_TRUNCATE_ENABLED: (c, v) => { if (c.modules?.toolResultTruncate) c.modules.toolResultTruncate.enabled = v === 'true'; },
  LLM_FW_CODE_SKELETON_ENABLED: (c, v) => { if (c.modules?.codeSkeleton) c.modules.codeSkeleton.enabled = v === 'true'; },
  LLM_FW_TOOL_FILTER_ENABLED: (c, v) => { if (c.modules?.toolFilter) c.modules.toolFilter.enabled = v === 'true'; },
  LLM_FW_TOOL_DEFINITION_PRUNER_ENABLED: (c, v) => { if (c.modules?.toolDefinitionPruner) c.modules.toolDefinitionPruner.enabled = v === 'true'; },
  LLM_FW_TOOL_USAGE_ENABLED: (c, v) => { if (c.modules?.toolUsage) c.modules.toolUsage.enabled = v === 'true'; },
  LLM_FW_STREAM_USAGE_ENABLED: (c, v) => { if (c.modules?.streamUsage) c.modules.streamUsage.enabled = v === 'true'; },
  LLM_FW_CACHE_CONTROL_ENABLED: (c, v) => { if (c.modules?.cacheControl) c.modules.cacheControl.enabled = v === 'true'; },
  LLM_FW_RESPONSE_CACHE_ENABLED: (c, v) => { if (c.modules?.responseCache) c.modules.responseCache.enabled = v === 'true'; },
  LLM_FW_USAGE_METER_ENABLED: (c, v) => { if (c.modules?.usageMeter) c.modules.usageMeter.enabled = v === 'true'; },
  LLM_FW_PROVIDER_COSTS_ENABLED: (c, v) => { if (c.modules?.providerCosts) c.modules.providerCosts.enabled = v === 'true'; },
  LLM_FW_PROMPT_MONITOR_ENABLED: (c, v) => { if (c.modules?.promptMonitor) c.modules.promptMonitor.enabled = v === 'true'; },
  // Task C5 — config.json hot-reload toggle (see src/config/hotReload.ts).
  LLM_FW_HOT_RELOAD: (c, v) => { c.hotReload = v === 'true'; },
};

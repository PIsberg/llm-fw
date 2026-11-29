// Settings: the flat view the dashboard's Settings tab reads and writes, how a
// patch is applied to the live Config, and how a change is persisted to
// <LLM_FW_DIR>/config.json. Split out of server.ts (#876).
import { join } from 'node:path'
import { getLlmFwDir } from '../config/paths.js'
import type { Config } from '../types.js'
import { deepMerge, effectiveClassifierBlockThreshold, readUserConfigFile, writeUserConfigFile } from '../config/config.js'
import { trustedRootProblem } from '../detection/trustedPaths.js'

// ── Settings (live defense toggles) ───────────────────────────────────────────
// A flat, UI-friendly view of every defense/attack-type toggle. The dashboard
// reads this with GET /api/settings and writes a partial back with POST. Because
// the proxy and dashboard share ONE Config object in this process and every
// proxy defense now reads its `enabled` flag per-request, mutating `config` here
// takes effect on the proxy's next request — no restart.
interface SettingsView {
  asciiSmuggling: boolean
  classifier: boolean
  classifierThreshold: number
  manyShot: boolean
  manyShotMode: 'audit' | 'block'
  crescendo: boolean
  crescendoMode: 'audit' | 'block'
  promptInjectionJudge: boolean
  judgeBlock: boolean
  judgeUnlessBenign: boolean
  suppressions: boolean
  rag: boolean
  dlp: boolean
  dlpMode: 'block' | 'redact' | 'audit'
  dos: boolean
  dosLoopDetection: boolean
  mcp: boolean
  mcpGuardrails: boolean
  mcpCatA: boolean
  mcpCatB: boolean
  mcpCatC: boolean
  mcpCatD: boolean
  taint: boolean
  taintMode: 'audit' | 'block'
  indirectInstruction: boolean
  indirectInstructionMode: 'audit' | 'block'
  memoryPoisoning: boolean
  memoryPoisoningMode: 'audit' | 'block'
  urlFilter: boolean
  responseScan: boolean
  responseScanMode: 'block' | 'audit'
  responseHarm: boolean
  nonText: boolean
  nonTextMode: 'audit' | 'block'
  nonTextOcr: boolean
  nonTextTranscribe: boolean
  tokenPruner: boolean
  // Advanced — numeric/text tuning (all live, no restart).
  heuristicBlockThreshold: number
  embeddingBlockThreshold: number
  embeddingWarnThreshold: number
  dosMaxRpm: number
  dosMaxTokens: number
  judgeModel: string
  // Per-surface detection (#543), each the EFFECTIVE value: a threshold the
  // surface does not override shows the global one it falls back to.
  toolResultOnBlock: 'withhold' | 'refuse'
  // Project roots whose file reads warn instead of block (#703).
  trustedPaths: string[]
  promptOlderTurns: 'withhold' | 'refuse'
  promptWordingAction: 'block' | 'warn'
  toolResultHeuristicThreshold: number
  documentHeuristicThreshold: number
  toolResultClassifierThreshold: number
  documentClassifierThreshold: number
}

// Defensive `?.`/defaults throughout: production config is always fully merged
// from DEFAULT_CONFIG, but a partial config (e.g. an embedder, or the screenshot
// launcher) must never make this endpoint throw a 500.
export function readSettings(config: Config): SettingsView {
  return {
    tokenPruner: config.modules?.tokenPruner?.enabled ?? false,
    asciiSmuggling: config.asciiSmuggling?.enabled ?? true,
    classifier: config.detection?.classifier?.enabled ?? false,
    classifierThreshold: config.detection?.classifier?.blockThreshold ?? 0.9,
    manyShot: config.manyShot?.enabled ?? true,
    manyShotMode: config.manyShot?.mode ?? 'block',
    crescendo: config.crescendo?.enabled ?? true,
    crescendoMode: config.crescendo?.mode ?? 'block',
    promptInjectionJudge: config.detection?.judgeEnabled ?? false,
    judgeBlock: config.detection?.judgeBlock ?? false,
    judgeUnlessBenign: config.detection?.judgeUnlessBenign ?? false,
    suppressions: config.detection?.suppressions ?? true,
    rag: config.rag?.enabled ?? true,
    dlp: config.dlp?.enabled ?? true,
    dlpMode: config.dlp?.mode ?? 'redact',
    dos: config.dos?.enabled ?? true,
    dosLoopDetection: config.dos?.loopDetectionEnabled ?? true,
    mcp: config.mcp?.enabled ?? true,
    mcpGuardrails: config.mcp?.guardrailsEnabled ?? true,
    mcpCatA: config.mcp?.guardrailsCategories?.a ?? true,
    mcpCatB: config.mcp?.guardrailsCategories?.b ?? true,
    mcpCatC: config.mcp?.guardrailsCategories?.c ?? true,
    mcpCatD: config.mcp?.guardrailsCategories?.d ?? true,
    taint: config.taint?.enabled ?? false,
    taintMode: config.taint?.mode ?? 'audit',
    indirectInstruction: config.indirectInstruction?.enabled ?? true,
    indirectInstructionMode: config.indirectInstruction?.mode ?? 'block',
    memoryPoisoning: config.memoryPoisoning?.enabled ?? true,
    memoryPoisoningMode: config.memoryPoisoning?.mode ?? 'block',
    urlFilter: config.proxy?.urlFilter?.enabled ?? true,
    responseScan: config.responseScan?.enabled ?? true,
    responseScanMode: config.responseScan?.mode ?? 'audit',
    responseHarm: config.responseScan?.harmfulCompliance ?? true,
    nonText: config.nonText?.enabled ?? true,
    nonTextMode: config.nonText?.mode ?? 'audit',
    nonTextOcr: config.nonText?.ocr ?? false,
    nonTextTranscribe: config.nonText?.transcribe ?? false,
    heuristicBlockThreshold: config.detection?.heuristicBlockThreshold ?? 50,
    embeddingBlockThreshold: config.detection?.embeddingBlockThreshold ?? 0.86,
    embeddingWarnThreshold: config.detection?.embeddingWarnThreshold ?? 0.80,
    dosMaxRpm: config.dos?.maxRequestsPerMinute ?? 60,
    dosMaxTokens: config.dos?.maxTokensPerSession ?? 50_000_000,
    judgeModel: config.detection?.judgeModel ?? 'qwen2.5:3b',
    toolResultOnBlock: config.detection?.surfaces?.tool_result?.onBlock ?? 'withhold',
    trustedPaths: [...(config.detection?.surfaces?.tool_result?.trustedPaths ?? [])],
    promptOlderTurns: config.detection?.surfaces?.prompt?.olderTurns ?? 'withhold',
    promptWordingAction: config.detection?.surfaces?.prompt?.wordingAction ?? 'block',
    toolResultHeuristicThreshold: config.detection?.surfaces?.tool_result?.heuristicBlockThreshold ?? config.detection?.heuristicBlockThreshold ?? 50,
    documentHeuristicThreshold: config.detection?.surfaces?.document?.heuristicBlockThreshold ?? config.detection?.heuristicBlockThreshold ?? 50,
    // The same resolution the pipeline uses, so the page shows what applies (#587).
    toolResultClassifierThreshold: effectiveClassifierBlockThreshold(config, 'tool_result'),
    documentClassifierThreshold: effectiveClassifierBlockThreshold(config, 'document'),
  }
}

// A surface's own object in detection.surfaces, created on first write.
function surfacesOf(c: Config): NonNullable<Config['detection']['surfaces']> {
  c.detection.surfaces ??= {}
  return c.detection.surfaces
}
const toolResultSurface = (c: Config) => (surfacesOf(c).tool_result ??= {})
const documentSurface = (c: Config) => (surfacesOf(c).document ??= {})
const promptSurface = (c: Config) => (surfacesOf(c).prompt ??= {})

// Per-key appliers — the all-list of what POST /api/settings may change. Any key
// not present here is rejected, so the endpoint can never mutate arbitrary config.
const BOOL_SETTERS: Record<string, (c: Config, v: boolean) => void> = {
  asciiSmuggling: (c, v) => { c.asciiSmuggling ??= { enabled: true }; c.asciiSmuggling.enabled = v },
  classifier: (c, v) => { c.detection.classifier ??= { enabled: false, blockThreshold: 0.9 }; c.detection.classifier.enabled = v },
  manyShot: (c, v) => { c.manyShot ??= { enabled: true, minTurns: 8, harmfulComplianceThreshold: 2, mode: 'block' }; c.manyShot.enabled = v },
  crescendo: (c, v) => { c.crescendo ??= { enabled: true, minUserTurns: 3, mode: 'block' }; c.crescendo.enabled = v },
  responseHarm: (c, v) => { c.responseScan ??= { enabled: true, mode: 'audit' }; c.responseScan.harmfulCompliance = v },
  suppressions: (c, v) => { c.detection.suppressions = v },
  promptInjectionJudge: (c, v) => { c.detection.judgeEnabled = v },
  judgeBlock: (c, v) => { c.detection.judgeBlock = v },
  judgeUnlessBenign: (c, v) => { c.detection.judgeUnlessBenign = v },
  rag: (c, v) => { c.rag.enabled = v },
  dlp: (c, v) => { c.dlp.enabled = v },
  dos: (c, v) => { c.dos.enabled = v },
  dosLoopDetection: (c, v) => { c.dos.loopDetectionEnabled = v },
  mcp: (c, v) => { c.mcp.enabled = v },
  mcpGuardrails: (c, v) => { c.mcp.guardrailsEnabled = v },
  mcpCatA: (c, v) => { c.mcp.guardrailsCategories.a = v },
  mcpCatB: (c, v) => { c.mcp.guardrailsCategories.b = v },
  mcpCatC: (c, v) => { c.mcp.guardrailsCategories.c = v },
  mcpCatD: (c, v) => { c.mcp.guardrailsCategories.d = v },
  taint: (c, v) => { c.taint ??= { enabled: true, mode: 'audit' }; c.taint.enabled = v },
  indirectInstruction: (c, v) => { c.indirectInstruction ??= { enabled: true, mode: 'block' }; c.indirectInstruction.enabled = v },
  memoryPoisoning: (c, v) => { c.memoryPoisoning ??= { enabled: true, mode: 'block' }; c.memoryPoisoning.enabled = v },
  urlFilter: (c, v) => { c.proxy.urlFilter.enabled = v },
  responseScan: (c, v) => { c.responseScan ??= { enabled: true, mode: 'audit' }; c.responseScan.enabled = v },
  nonText: (c, v) => { c.nonText ??= { enabled: true, mode: 'audit' }; c.nonText.enabled = v },
  nonTextOcr: (c, v) => { c.nonText ??= { enabled: true, mode: 'audit' }; c.nonText.ocr = v },
  nonTextTranscribe: (c, v) => { c.nonText ??= { enabled: true, mode: 'audit' }; c.nonText.transcribe = v },
  // Writes the config object the running TokenPrunerModule reads, so the
  // toggle is live without telling the ModuleManager.
  tokenPruner: (c, v) => { c.modules ??= { enabled: true, tokenPruner: { enabled: false } }; c.modules.tokenPruner ??= { enabled: false }; c.modules.tokenPruner.enabled = v },
}

// Numeric tuning setters with an inclusive valid range (the POST allowlist for
// numbers). Out-of-range or non-finite values are rejected.
const NUMBER_SETTERS: Record<string, { min: number; max: number; apply: (c: Config, v: number) => void }> = {
  classifierThreshold: { min: 0, max: 1, apply: (c, v) => { c.detection.classifier ??= { enabled: false, blockThreshold: 0.9 }; c.detection.classifier.blockThreshold = v } },
  heuristicBlockThreshold: { min: 1, max: 200, apply: (c, v) => { c.detection.heuristicBlockThreshold = v } },
  embeddingBlockThreshold: { min: 0, max: 1, apply: (c, v) => { c.detection.embeddingBlockThreshold = v } },
  embeddingWarnThreshold: { min: 0, max: 1, apply: (c, v) => { c.detection.embeddingWarnThreshold = v } },
  dosMaxRpm: { min: 1, max: 1_000_000, apply: (c, v) => { c.dos.maxRequestsPerMinute = Math.round(v) } },
  dosMaxTokens: { min: 1, max: 1_000_000_000, apply: (c, v) => { c.dos.maxTokensPerSession = Math.round(v) } },
  toolResultHeuristicThreshold: { min: 1, max: 200, apply: (c, v) => { toolResultSurface(c).heuristicBlockThreshold = v } },
  documentHeuristicThreshold: { min: 1, max: 200, apply: (c, v) => { documentSurface(c).heuristicBlockThreshold = v } },
  toolResultClassifierThreshold: { min: 0, max: 1, apply: (c, v) => { toolResultSurface(c).classifierBlockThreshold = v } },
  documentClassifierThreshold: { min: 0, max: 1, apply: (c, v) => { documentSurface(c).classifierBlockThreshold = v } },
}

// Free-text setters (the POST allowlist for strings). Trimmed, non-empty, capped.
const STRING_SETTERS: Record<string, { apply: (c: Config, v: string) => void }> = {
  judgeModel: { apply: (c, v) => { c.detection.judgeModel = v } },
}

// List setters (the POST allowlist for string lists). The whole list is
// replaced: each entry trimmed, duplicates dropped, every entry checked by
// `check`, and nothing applied when one fails.
const LIST_SETTERS: Record<string, { maxItems: number; maxLength: number; check: (v: string) => string | null; apply: (c: Config, v: string[]) => void }> = {
  // #703: the same rules the matcher applies, so a root that shows here is one
  // it can match.
  trustedPaths: { maxItems: 64, maxLength: 1024, check: trustedRootProblem, apply: (c, v) => { toolResultSurface(c).trustedPaths = v } },
}

const ENUM_SETTERS: Record<string, { values: readonly string[]; apply: (c: Config, v: string) => void }> = {
  dlpMode: { values: ['block', 'redact', 'audit'], apply: (c, v) => { c.dlp.mode = v as Config['dlp']['mode'] } },
  toolResultOnBlock: { values: ['withhold', 'refuse'], apply: (c, v) => { toolResultSurface(c).onBlock = v as 'withhold' | 'refuse' } },
  promptOlderTurns: { values: ['withhold', 'refuse'], apply: (c, v) => { promptSurface(c).olderTurns = v as 'withhold' | 'refuse' } },
  promptWordingAction: { values: ['block', 'warn'], apply: (c, v) => { promptSurface(c).wordingAction = v as 'block' | 'warn' } },
  manyShotMode: { values: ['audit', 'block'], apply: (c, v) => { c.manyShot ??= { enabled: true, minTurns: 8, harmfulComplianceThreshold: 2, mode: 'block' }; c.manyShot.mode = v as 'audit' | 'block' } },
  crescendoMode: { values: ['audit', 'block'], apply: (c, v) => { c.crescendo ??= { enabled: true, minUserTurns: 3, mode: 'block' }; c.crescendo.mode = v as 'audit' | 'block' } },
  taintMode: { values: ['audit', 'block'], apply: (c, v) => { c.taint ??= { enabled: true, mode: 'audit' }; c.taint.mode = v as 'audit' | 'block' } },
  indirectInstructionMode: { values: ['audit', 'block'], apply: (c, v) => { c.indirectInstruction ??= { enabled: true, mode: 'block' }; c.indirectInstruction.mode = v as 'audit' | 'block' } },
  memoryPoisoningMode: { values: ['audit', 'block'], apply: (c, v) => { c.memoryPoisoning ??= { enabled: true, mode: 'block' }; c.memoryPoisoning.mode = v as 'audit' | 'block' } },
  responseScanMode: { values: ['block', 'audit'], apply: (c, v) => { c.responseScan ??= { enabled: true, mode: 'audit' }; c.responseScan.mode = v as 'block' | 'audit' } },
  nonTextMode: { values: ['audit', 'block'], apply: (c, v) => { c.nonText ??= { enabled: true, mode: 'audit' }; c.nonText.mode = v as 'audit' | 'block' } },
}

// Reconstruct the toggle-relevant subset of config as a nested partial for
// persistence. Written as a plain object (not full sub-configs) and deep-merged
// into the existing ~/.llm-fw/config.json so unrelated keys (e.g. proxy.mode)
// survive — same approach as src/cli/setup.ts.
export function toPersistedPartial(config: Config): Record<string, unknown> {
  return {
    detection: {
      judgeEnabled: config.detection.judgeEnabled,
      judgeBlock: config.detection.judgeBlock,
      judgeUnlessBenign: config.detection.judgeUnlessBenign ?? false,
      suppressions: config.detection.suppressions ?? true,
      judgeModel: config.detection.judgeModel,
      heuristicBlockThreshold: config.detection.heuristicBlockThreshold,
      embeddingBlockThreshold: config.detection.embeddingBlockThreshold,
      embeddingWarnThreshold: config.detection.embeddingWarnThreshold,
      classifier: {
        enabled: config.detection.classifier?.enabled ?? false,
        blockThreshold: config.detection.classifier?.blockThreshold ?? 0.9,
      },
      // Whole, like modules below: persistSettings writes only the leaves that
      // changed, so trustedPaths and the rest stay as the file had them.
      surfaces: structuredClone(config.detection.surfaces ?? {}),
    },
    rag: { enabled: config.rag.enabled },
    dlp: { enabled: config.dlp.enabled, mode: config.dlp.mode },
    dos: {
      enabled: config.dos.enabled,
      loopDetectionEnabled: config.dos.loopDetectionEnabled,
      maxRequestsPerMinute: config.dos.maxRequestsPerMinute,
      maxTokensPerSession: config.dos.maxTokensPerSession,
    },
    mcp: {
      enabled: config.mcp.enabled,
      guardrailsEnabled: config.mcp.guardrailsEnabled,
      guardrailsCategories: { ...config.mcp.guardrailsCategories },
    },
    taint: { enabled: config.taint?.enabled ?? false, mode: config.taint?.mode ?? 'audit' },
    indirectInstruction: { enabled: config.indirectInstruction?.enabled ?? true, mode: config.indirectInstruction?.mode ?? 'block' },
    memoryPoisoning: { enabled: config.memoryPoisoning?.enabled ?? true, mode: config.memoryPoisoning?.mode ?? 'block' },
    nonText: {
      enabled: config.nonText?.enabled ?? true,
      mode: config.nonText?.mode ?? 'audit',
      ocr: config.nonText?.ocr ?? false,
      transcribe: config.nonText?.transcribe ?? false,
    },
    proxy: { urlFilter: { enabled: config.proxy.urlFilter.enabled } },
    asciiSmuggling: { enabled: config.asciiSmuggling?.enabled ?? true },
    manyShot: { enabled: config.manyShot?.enabled ?? true, mode: config.manyShot?.mode ?? 'block' },
    crescendo: { enabled: config.crescendo?.enabled ?? true, mode: config.crescendo?.mode ?? 'block' },
    responseScan: {
      enabled: config.responseScan?.enabled ?? true,
      mode: config.responseScan?.mode ?? 'audit',
      harmfulCompliance: config.responseScan?.harmfulCompliance ?? true,
    },
    // Every module's switch and options. persistSettings writes only the
    // leaves that changed, so a module added later persists without an edit
    // here.
    modules: structuredClone(config.modules ?? { enabled: true, tokenPruner: { enabled: false } }),
  }
}

/**
 * Validate and apply a partial settings object to the live config.
 * Returns which keys were applied and any validation errors. Does NOT persist —
 * the caller writes to disk after a successful apply.
 */
export function applySettings(config: Config, patch: Record<string, unknown>): { applied: string[]; errors: string[] } {
  const applied: string[] = []
  const errors: string[] = []
  for (const [key, value] of Object.entries(patch)) {
    // Bind the setter, then test it. `key in TABLE` tells a reader the entry
    // exists but tells the compiler nothing about TABLE[key], and the tables
    // are constants with no undefined values, so the two forms select exactly
    // the same entries. Validation order is unchanged: type first, apply after.
    const boolSetter = BOOL_SETTERS[key]
    const enumSpec = ENUM_SETTERS[key]
    const numberSpec = NUMBER_SETTERS[key]
    const stringSpec = STRING_SETTERS[key]
    const listSpec = LIST_SETTERS[key]
    if (listSpec) {
      if (!Array.isArray(value) || value.length > listSpec.maxItems || !value.every((v): v is string => typeof v === 'string')) {
        errors.push(`${key}: expected a list of at most ${listSpec.maxItems} strings`); continue
      }
      const items = [...new Set(value.map(v => v.trim()))]
      const problems = items.flatMap(v => {
        if (v.length === 0 || v.length > listSpec.maxLength) return [`${key}: an entry must be 1 to ${listSpec.maxLength} characters`]
        const problem = listSpec.check(v)
        return problem ? [`${key}: ${JSON.stringify(v)} ${problem}`] : []
      })
      if (problems.length) { errors.push(...problems); continue }
      listSpec.apply(config, items)
      applied.push(key)
    } else if (boolSetter) {
      if (typeof value !== 'boolean') { errors.push(`${key}: expected boolean`); continue }
      boolSetter(config, value)
      applied.push(key)
    } else if (enumSpec) {
      const spec = enumSpec
      if (typeof value !== 'string' || !spec.values.includes(value)) {
        errors.push(`${key}: expected one of ${spec.values.join(', ')}`); continue
      }
      spec.apply(config, value)
      applied.push(key)
    } else if (numberSpec) {
      const spec = numberSpec
      if (typeof value !== 'number' || !Number.isFinite(value) || value < spec.min || value > spec.max) {
        errors.push(`${key}: expected a number in [${spec.min}, ${spec.max}]`); continue
      }
      spec.apply(config, value)
      applied.push(key)
    } else if (stringSpec) {
      if (typeof value !== 'string' || value.trim().length === 0 || value.length > 100) {
        errors.push(`${key}: expected a non-empty string (≤ 100 chars)`); continue
      }
      stringSpec.apply(config, value.trim())
      applied.push(key)
    } else {
      errors.push(`${key}: unknown setting`)
    }
  }
  return { applied, errors }
}

// The leaves of `after` that differ from `before`, as a nested partial. Both
// come from toPersistedPartial, so the keys are that function's static ones.
function changedLeaves(before: Record<string, unknown>, after: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(after)) {
    const prior = before[key]
    const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
    if (isObj(value) && isObj(prior)) {
      const sub = changedLeaves(prior, value)
      if (Object.keys(sub).length) out[key] = sub
    } else if (JSON.stringify(prior) !== JSON.stringify(value)) {
      out[key] = value
    }
  }
  return out
}

// Persists to <LLM_FW_DIR>/config.json, deep-merging so unrelated keys are
// preserved, and writes only the settings this request changed: `before` is
// toPersistedPartial(config) taken before the change was applied. Writing the
// whole live snapshot persisted values that are not file config: under
// `start --observe` stage modes are relaxed in memory, so one toggle wrote
// dlp.mode "audit" (and up to four more) to disk and the firewall stayed relaxed
// after a restart without --observe; LLM_FW_* overrides were copied into the
// file the same way.
export function persistSettings(config: Config, before: Record<string, unknown>): void {
  const changed = changedLeaves(before, toPersistedPartial(config))
  if (!Object.keys(changed).length) return
  const dir = getLlmFwDir()
  const file = join(dir, 'config.json')
  // Throws on a file it cannot read, so a toggle never writes a one-key
  // file over a configuration it could not parse (#853).
  const existing = readUserConfigFile(file)
  const merged = deepMerge<Record<string, unknown>>(existing, changed)
  // Atomic, 0600 (#864): the hot-reload watcher reads this file.
  writeUserConfigFile(file, merged)
}

import type { ServerResponse } from 'node:http'
import type { GatewayModule, GatewayModuleContext, ModuleResponse, ModuleStats } from './types.js'
import type { ModuleEvent, Config, ModulesConfig, ModuleSwitchConfig, HistoryWindowConfig, RepeatCollapseConfig, BlobElideConfig, LeanCtxConfig, ToolResultPrunerConfig, ToolResultDedupConfig, ToolResultTruncateConfig, CodeSkeletonConfig, ToolFilterConfig, CacheControlConfig, ResponseCacheConfig, ProviderCostsConfig, PromptMonitorConfig } from '../types.js'
import { afterSent, type CapturedResponse } from './responseTap.js'
import type { UnmeasuredReason } from './usage.js'
import { priceRefusal } from './prices.js'
import { HistoryWindowModule } from './builtin/historyWindow.js'
import { AnsiStripModule } from './builtin/ansiStrip.js'
import { ProgressCollapseModule } from './builtin/progressCollapse.js'
import { RepeatCollapseModule } from './builtin/repeatCollapse.js'
import { BlobElideModule } from './builtin/blobElide.js'
import { LeanCtxModule } from './builtin/leanCtx.js'
import { TokenPrunerModule } from './builtin/tokenPruner.js'
import { ToolResultPrunerModule } from './builtin/toolResultPruner.js'
import { ToolResultDedupModule } from './builtin/toolResultDedup.js'
import { ToolResultTruncateModule } from './builtin/toolResultTruncate.js'
import { CodeSkeletonModule } from './builtin/codeSkeleton.js'
import { ToolFilterModule } from './builtin/toolFilter.js'
import { ToolDefinitionPrunerModule } from './builtin/toolDefinitionPruner.js'
import { ToolUsageModule } from './builtin/toolUsage.js'
import { StreamUsageModule } from './builtin/streamUsage.js'
import { CacheControlModule } from './builtin/cacheControl.js'
import { ResponseCacheModule } from './builtin/responseCache.js'
import { UsageMeterModule } from './builtin/usageMeter.js'
import { ProviderCostsModule } from './builtin/providerCosts.js'
import { PromptMonitorModule } from './builtin/promptMonitor.js'
import { DEFAULT_CONFIG } from '../config/config.js'
import { PayloadModule, parsePayload } from './base.js'
import { createLogger } from '../logger.js'

const log = createLogger('modules')

type BuiltinKey = Exclude<keyof ModulesConfig, 'enabled'>

// Built-in modules in pipeline order, each keyed by the `modules.<key>`
// object that holds its switch and options. The history window runs first,
// so the rest only work on turns that are kept (and dedup never points at a
// dropped one); content cleaners run before the whitespace pruners, so those
// see text without escape codes.
// `create` gets the module's own config object and the whole live modules
// config, for the one module that reads another's (Tool Usage names the
// tools the Tool Filter does not drop yet).
export const BUILTINS: Array<{ key: BuiltinKey; create: (cfg: ModuleSwitchConfig, modules: ModulesConfig) => GatewayModule }> = [
  { key: 'historyWindow', create: cfg => new HistoryWindowModule(cfg as HistoryWindowConfig) },
  { key: 'ansiStrip', create: cfg => new AnsiStripModule(cfg) },
  { key: 'progressCollapse', create: cfg => new ProgressCollapseModule(cfg) },
  { key: 'repeatCollapse', create: cfg => new RepeatCollapseModule(cfg as RepeatCollapseConfig) },
  { key: 'blobElide', create: cfg => new BlobElideModule(cfg as BlobElideConfig) },
  { key: 'leanCtx', create: cfg => new LeanCtxModule(cfg as LeanCtxConfig) },
  { key: 'codeSkeleton', create: cfg => new CodeSkeletonModule(cfg as CodeSkeletonConfig) },
  { key: 'tokenPruner', create: cfg => new TokenPrunerModule(cfg) },
  { key: 'toolResultPruner', create: cfg => new ToolResultPrunerModule(cfg as ToolResultPrunerConfig) },
  { key: 'toolResultDedup', create: cfg => new ToolResultDedupModule(cfg as ToolResultDedupConfig) },
  { key: 'toolResultTruncate', create: cfg => new ToolResultTruncateModule(cfg as ToolResultTruncateConfig) },
  { key: 'toolFilter', create: cfg => new ToolFilterModule(cfg as ToolFilterConfig) },
  { key: 'toolDefinitionPruner', create: cfg => new ToolDefinitionPrunerModule(cfg) },
  { key: 'toolUsage', create: (cfg, modules) => new ToolUsageModule(cfg, () => modules.toolFilter) },
  { key: 'streamUsage', create: cfg => new StreamUsageModule(cfg) },
  { key: 'cacheControl', create: cfg => new CacheControlModule(cfg as CacheControlConfig) },
  { key: 'responseCache', create: cfg => new ResponseCacheModule(cfg as ResponseCacheConfig) },
  { key: 'usageMeter', create: (cfg, modules) => new UsageMeterModule(cfg, () => modules.cacheControl) },
  { key: 'providerCosts', create: cfg => new ProviderCostsModule(cfg as ProviderCostsConfig) },
  { key: 'promptMonitor', create: cfg => new PromptMonitorModule(cfg as PromptMonitorConfig) },
]

/** One editable option of a built-in module, as the dashboard renders it. */
export interface ModuleOption {
  key: string
  type: 'boolean' | 'number' | 'string' | 'enum' | 'list'
  /** The live value. */
  value: unknown
  min?: number
  max?: number
  values?: string[]
}

// Bounds a dashboard edit must respect where the option's type alone is not
// enough: the module's own floor (a window of one message is no window), a
// ceiling that keeps a typo from pinning the process, and the enums. Keyed
// `<config key>.<option>`; an option without an entry takes its type's
// defaults (numbers: 0 to 1e9, integers).
const OPTION_RULES: Record<string, Pick<ModuleOption, 'min' | 'max' | 'values'>> = {
  'historyWindow.maxMessages': { min: 2, max: 100_000 },
  'historyWindow.step': { min: 1, max: 100_000 },
  'repeatCollapse.minRun': { min: 2, max: 1_000_000 },
  'blobElide.minLength': { min: 64, max: 100_000_000 },
  'toolResultDedup.minLength': { min: 1, max: 100_000_000 },
  'toolFilter.shortenTo': { min: 20, max: 100_000 },
  'codeSkeleton.minLines': { min: 1, max: 1_000_000 },
  'codeSkeleton.minBodyLines': { min: 1, max: 100_000 },
  'leanCtx.timeoutMs': { min: 1, max: 60_000 },
  'responseCache.ttlSeconds': { min: 1, max: 31_536_000 },
  'responseCache.maxEntries': { min: 1, max: 1_000_000 },
  'responseCache.maxEntryBytes': { min: 1, max: 1_073_741_824 },
  'cacheControl.ttl': { values: ['5m', '1h'] },
  'cacheControl.shortTtlScope': { values: ['messages', 'all'] },
  'promptMonitor.maxEntries': { min: 1, max: 100_000 },
  'promptMonitor.maxChars': { min: 20, max: 1_000_000 },
}
// What else a list must hold to, by `key.option`: null when it does, else
// what is wrong. Kept apart from OPTION_RULES, which the dashboard is sent.
const LIST_CHECKS: Record<string, (value: string[]) => string | null> = {
  'providerCosts.prices': priceRefusal,
}

const NUMBER_MAX = 1_000_000_000
const STRING_MAX = 200
const LIST_MAX = 500

// Null when `value` is a valid `option`, else what is wrong with it.
function optionError(option: ModuleOption, value: unknown): string | null {
  const { key, type } = option
  switch (type) {
    case 'boolean':
      return typeof value === 'boolean' ? null : `${key} must be true or false`
    case 'number': {
      const min = option.min ?? 0
      const max = option.max ?? NUMBER_MAX
      if (typeof value !== 'number' || !Number.isInteger(value)) return `${key} must be a whole number`
      return value >= min && value <= max ? null : `${key} must be between ${min} and ${max}`
    }
    case 'enum':
      return typeof value === 'string' && option.values!.includes(value) ? null : `${key} must be one of ${option.values!.join(', ')}`
    case 'string':
      return typeof value === 'string' && value.length <= STRING_MAX ? null : `${key} must be a string of at most ${STRING_MAX} characters`
    case 'list':
      if (!Array.isArray(value) || value.length > LIST_MAX) return `${key} must be a list of at most ${LIST_MAX} names`
      return value.every(v => typeof v === 'string' && v.trim() !== '' && v.length <= STRING_MAX) ? null : `${key} must hold non-empty names of at most ${STRING_MAX} characters`
  }
}

export interface ModulesSummaryStats {
  totalTokensOriginal: number
  totalTokensPruned: number
  totalTokensSaved: number
  overallPercentSaved: number
  // The newest event's flag: false when it was an observe-mode dry run, so
  // the totals are what would have been saved. Absent before any event.
  applied?: boolean
}

/**
 * Token Economy is the parent of every module. Its switch is
 * `modules.enabled`, which the proxy and the gateway already check before
 * running any module; the modules' own switches are left alone, so turning it
 * back on restores exactly the set that ran before.
 */
export const TOKEN_ECONOMY_ID = 'token-economy'

// Preserved thinking (Claude 5 models) binds each thinking block to every turn
// before it, and a module switched on or off mid-conversation changes an
// earlier turn: an account the check is enforced for then gets a 400 ("The
// block is bound to a different conversation") for the rest of that
// conversation (#353). Asking for "drop_block" turns that into the affected
// blocks being dropped. Probed with a captured Claude Code request on
// 2026-10-19: edited with "error", 400; edited with "drop_block", 200 with
// the blocks dropped; unedited with "drop_block", nothing dropped and the
// prompt cache read as before. The field needs the beta below.
const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01'
const PRESERVED_THINKING_MODEL_RE = /^claude-(?:fable|mythos|opus|sonnet|haiku)-5(?:\b|-)/

function bindThinking(body: string, ctx: GatewayModuleContext): { body: string; headers?: Record<string, string> } | null {
  if (ctx.target !== 'api.anthropic.com' || ctx.path.split('?')[0] !== '/v1/messages' || !body.includes('"signature"')) return null
  let payload: unknown
  try { payload = JSON.parse(body) } catch { return null }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const p = payload as Record<string, unknown>
  if (typeof p.model !== 'string' || !PRESERVED_THINKING_MODEL_RE.test(p.model) || !Array.isArray(p.messages)) return null
  const signed = p.messages.some(m => typeof m === 'object' && m !== null && Array.isArray((m as { content?: unknown }).content) &&
    ((m as { content: unknown[] }).content).some(c => typeof c === 'object' && c !== null && ((c as { type?: unknown }).type === 'thinking' || (c as { type?: unknown }).type === 'redacted_thinking')))
  if (!signed) return null
  const thinking = typeof p.thinking === 'object' && p.thinking !== null && !Array.isArray(p.thinking) ? p.thinking as Record<string, unknown> : {}
  if (thinking.block_binding !== undefined) return null
  p.thinking = { ...(p.thinking === undefined ? { type: 'adaptive' } : thinking), block_binding: { prefix_mismatch_behavior: 'drop_block' } }
  const beta = ctx.headers?.['anthropic-beta']
  const list = Array.isArray(beta) ? beta.join(',') : beta ?? ''
  const has = list.split(',').some(b => b.trim() === THINKING_BINDING_BETA)
  return { body: JSON.stringify(p), ...(has ? {} : { headers: { 'anthropic-beta': list.trim() ? `${list},${THINKING_BINDING_BETA}` : THINKING_BINDING_BETA } }) }
}

export interface TokenEconomyStatus {
  id: typeof TOKEN_ECONOMY_ID
  name: 'Token Economy'
  enabled: boolean
}

export class ModuleManager {
  private modules = new Map<string, GatewayModule>()
  // The live modules config, so the parent switch writes where the proxy and
  // gateway read it. Absent for a manager built without a config.
  private economy: ModulesConfig | undefined
  // Module id to its `modules.<key>` config object, for the option editor.
  private readonly keys = new Map<string, BuiltinKey>()

  constructor(config?: Config, registerBuiltins = true) {
    this.economy = config?.modules
    if (registerBuiltins) {
      // Hand each module the live config sub-object, creating it from the
      // defaults if a caller's config predates it, so hot reload and the
      // dashboard toggle reach the running module (see PayloadModule.cfg).
      // Without a config, each module gets a private copy of its defaults.
      const defaults = DEFAULT_CONFIG.modules!
      let modules: ModulesConfig
      if (config) {
        config.modules ??= structuredClone(defaults)
        modules = config.modules
      } else {
        modules = structuredClone(defaults)
      }
      this.economy = modules
      const slots = modules as unknown as Record<BuiltinKey, ModuleSwitchConfig | undefined>
      for (const { key, create } of BUILTINS) {
        slots[key] ??= structuredClone(defaults[key]) ?? { enabled: false }
        const cfg = slots[key]
        const mod = create(cfg, modules)
        this.keys.set(mod.id, key)
        this.register(mod)
      }
    }
  }

  /**
   * A response an enabled module serves in place of the provider's, or
   * undefined to forward. The first module that answers wins; one that
   * throws is logged and skipped, so the request is forwarded as usual.
   */
  respond(requestBody: string, ctx: GatewayModuleContext): ModuleResponse | undefined {
    for (const mod of this.modules.values()) {
      if (!mod.enabled || !mod.respond) continue
      try {
        const answer = mod.respond(requestBody, ctx)
        if (answer) return answer
      } catch (err) {
        log.error('module failed to answer a request; forwarding it', { module: mod.id, err })
      }
    }
    return undefined
  }

  /** True when an enabled module wants to see responses, so callers capture them. */
  wantsResponses(): boolean {
    for (const mod of this.modules.values()) {
      if (mod.enabled && mod.observeResponse) return true
    }
    return false
  }

  // Fails open like transformRequest: a module that throws is logged and the
  // others still see the response.
  observeResponse(requestBody: string, ctx: GatewayModuleContext, response: CapturedResponse): void {
    for (const mod of this.modules.values()) {
      if (!mod.enabled || !mod.observeResponse) continue
      try {
        mod.observeResponse(requestBody, ctx, response)
      } catch (err) {
        log.error('module failed on a response; ignored', { module: mod.id, err })
      }
    }
  }

  /**
   * Tell the modules of an answer the tap could not hand over: it ended but
   * was too large to keep, or it did not end. Only an answer that began and
   * was a success is one a module could have measured. Fails open too.
   */
  observeUnread(ctx: GatewayModuleContext, res: { headersSent: boolean; statusCode: number; writableEnded: boolean }): void {
    if (!res.headersSent || res.statusCode < 200 || res.statusCode >= 300) return
    const reason: UnmeasuredReason = res.writableEnded ? 'not readable' : 'cut off'
    for (const mod of this.modules.values()) {
      if (!mod.enabled || !mod.observeUnread) continue
      try {
        mod.observeUnread(ctx, reason)
      } catch (err) {
        log.error('module failed on an unread response; ignored', { module: mod.id, err })
      }
    }
  }

  /**
   * Give the modules the answer to a forwarded request, once the client has
   * it: reading a large one takes a while, and on TLS the end of a stream
   * waits for the event loop. `captured` is what tapResponse returned for
   * `res`. When the forward failed nothing more will be sent, so the caller
   * passes `failed` and the modules are told at once.
   */
  observeAnswer(requestBody: string, ctx: GatewayModuleContext, res: ServerResponse, captured: () => CapturedResponse | null, failed = false): void {
    const observe = (): void => {
      const response = captured()
      if (response) this.observeResponse(requestBody, ctx, response)
      else this.observeUnread(ctx, res)
    }
    if (failed) observe()
    else afterSent(res, observe)
  }

  /**
   * The body with what enabled modules restored after detection withheld a
   * tool result, or undefined when none restored anything; the caller scans
   * a returned body again. A module that throws is logged and skipped, which
   * leaves its rewrite as it was.
   */
  restoreWithheld(body: string, ctx: GatewayModuleContext): string | undefined {
    let current = body
    let changed = false
    for (const mod of this.modules.values()) {
      if (!mod.enabled || !mod.restoreWithheld) continue
      try {
        const next = mod.restoreWithheld(current, ctx)
        if (next !== undefined) { current = next; changed = true }
      } catch (err) {
        log.error('module failed to restore a withheld reference; left as it was', { module: mod.id, err })
      }
    }
    return changed ? current : undefined
  }

  register(module: GatewayModule): void {
    this.modules.set(module.id, module)
  }

  /**
   * Release what modules hold outside a request: lean-ctx's sidecar process
   * and its idle timer outlived a graceful stop (#863). One that throws does
   * not keep the rest from closing.
   */
  close(): void {
    for (const mod of this.modules.values()) {
      try { mod.close?.() } catch { /* closing anyway */ }
    }
  }

  getModule(id: string): GatewayModule | undefined {
    return this.modules.get(id)
  }

  listModules(): GatewayModule[] {
    return Array.from(this.modules.values())
  }

  getTokenEconomy(): TokenEconomyStatus {
    return { id: TOKEN_ECONOMY_ID, name: 'Token Economy', enabled: this.economy?.enabled ?? false }
  }

  /**
   * Returns false when no module with that id is registered. The id
   * `token-economy` sets the parent switch.
   */
  setModuleEnabled(id: string, enabled: boolean): boolean {
    if (id === TOKEN_ECONOMY_ID) {
      if (!this.economy) return false
      this.economy.enabled = enabled
      return true
    }
    const mod = this.modules.get(id)
    if (!mod) return false
    mod.enabled = enabled
    return true
  }

  /**
   * The editable options of a module with their live values, derived from
   * the module's defaults in DEFAULT_CONFIG (every key but `enabled`) and
   * OPTION_RULES. Empty for a module without options or registered by hand;
   * undefined for an id that is not registered.
   */
  getModuleOptions(id: string): ModuleOption[] | undefined {
    const key = this.keys.get(id)
    if (!key || !this.economy) return this.modules.has(id) ? [] : undefined
    const defaults = (DEFAULT_CONFIG.modules![key] ?? {}) as Record<string, unknown>
    const live = ((this.economy as unknown as Record<string, unknown>)[key] ?? {}) as Record<string, unknown>
    return Object.entries(defaults).filter(([name]) => name !== 'enabled').map(([name, d]) => {
      const rule = OPTION_RULES[`${key}.${name}`] ?? {}
      const type: ModuleOption['type'] = rule.values ? 'enum' : Array.isArray(d) ? 'list' : typeof d === 'boolean' ? 'boolean' : typeof d === 'number' ? 'number' : 'string'
      return { key: name, type, value: live[name] ?? d, ...rule }
    })
  }

  /**
   * Validates every entry of `patch` against the module's options and, only
   * if all pass, writes them onto the live config object the module reads
   * (the same object hot reload writes), so the change applies to the next
   * request. Returns null, or what is wrong. The switch is not an option:
   * use setModuleEnabled.
   */
  setModuleOptions(id: string, patch: Record<string, unknown>): string | null {
    const options = this.getModuleOptions(id)
    if (!options) return `unknown module ${id}`
    const key = this.keys.get(id)
    const checked: Array<[string, unknown]> = []
    for (const [name, value] of Object.entries(patch)) {
      const option = options.find(o => o.key === name)
      if (!option) return name === 'enabled' ? 'enabled is the switch, not an option' : `unknown option ${name}`
      const error = optionError(option, value)
      if (error) return error
      if (option.type !== 'list') {
        checked.push([name, value])
        continue
      }
      const list = (value as string[]).map(v => v.trim())
      const refused = LIST_CHECKS[`${key}.${name}`]?.(list)
      if (refused) return `${name}: ${refused}`
      checked.push([name, list])
    }
    if (!key || !this.economy) return checked.length === 0 ? null : `module ${id} has no options`
    const live = (this.economy as unknown as Record<string, Record<string, unknown>>)[key]!
    for (const [name, value] of checked) live[name] = value
    return null
  }

  // Fails open, like the judge: a module that throws or rejects is logged and
  // skipped, and the request continues with the body as the previous module
  // left it. A transformation is an optimisation, never a reason to drop a
  // request.
  //
  // Consecutive built-in payload modules share one parsed payload and one
  // serialisation (see PayloadModule.transformParsed). One of them that
  // throws may leave the slots it already rewrote rewritten: each rewrite is
  // a whole, valid replacement of one text field, so the body stays valid.
  async transformRequest(
    body: string,
    ctx: GatewayModuleContext
  ): Promise<{ body: string; modified: boolean; events: ModuleEvent[]; headers: Record<string, string> }> {
    let currentBody = body
    let anyModified = false
    const allEvents: ModuleEvent[] = []
    // Request headers the modules ask for upstream, the last word per name.
    // ctx.headers is replaced, never written to, so the modules after (and
    // respond) see the request as it will be sent while the caller's own
    // header object stays as the client sent it.
    const headers: Record<string, string> = {}
    // undefined: not parsed since the body last changed as a string; null:
    // not a JSON object, which payload modules pass through unchanged.
    let parsed: Record<string, unknown> | null | undefined
    let dirty = false
    const estimates = new Map<string, number>()
    const flush = (): void => {
      if (dirty && parsed) currentBody = JSON.stringify(parsed)
      dirty = false
    }

    for (const mod of this.modules.values()) {
      if (!mod.enabled) continue

      let result: { modified: boolean; body?: string; events?: ModuleEvent[] | undefined; headers?: Record<string, string> | undefined }
      try {
        if (mod instanceof PayloadModule) {
          if (parsed === undefined) parsed = parsePayload(currentBody)
          if (parsed === null) continue
          if (mod.prepare) await mod.prepare(parsed, ctx)
          result = mod.transformParsed(parsed, ctx, estimates)
          if (result.modified) dirty = true
        } else {
          flush()
          result = await mod.transformRequest(currentBody, ctx)
          if (result.modified && result.body !== undefined) {
            currentBody = result.body
            parsed = undefined
          }
        }
      } catch (err) {
        log.error('module failed; request continues without it', { module: mod.id, err })
        continue
      }
      if (result.modified) anyModified = true
      if (result.events && result.events.length > 0) {
        allEvents.push(...result.events)
      }
      if (result.headers && Object.keys(result.headers).length > 0) {
        Object.assign(headers, result.headers)
        ctx.headers = { ...ctx.headers, ...result.headers }
        anyModified = true
      }
    }
    flush()

    const bound = bindThinking(currentBody, ctx)
    if (bound) {
      currentBody = bound.body
      anyModified = true
      if (bound.headers) Object.assign(headers, bound.headers)
    }

    return {
      body: currentBody,
      modified: anyModified,
      events: allEvents,
      headers,
    }
  }

  getSummaryStats(): ModulesSummaryStats {
    // Every module counts each request it reads, so these totals overlap and
    // summing them counts one request once per module: 4 more modules that saved
    // nothing took 67.7 points off a 3,000-line build log. In pipeline order, a module
    // saw the text after the ones before it had cut theirs, so its count plus
    // those savings is the size before any module ran. The module reading the
    // most text gives the total. Savings do add: each is its own cut.
    let totalTokensOriginal = 0
    let totalTokensSaved = 0
    let latest: ModuleEvent | undefined

    for (const mod of this.modules.values()) {
      const stats: ModuleStats = mod.getStats()
      totalTokensOriginal = Math.max(totalTokensOriginal, stats.tokensOriginal + totalTokensSaved)
      totalTokensSaved += stats.tokensSaved
      // recentEvents is newest first
      const newest = stats.recentEvents[0]
      if (newest && (!latest || newest.timestamp > latest.timestamp)) latest = newest
    }

    totalTokensOriginal = Math.max(totalTokensOriginal, totalTokensSaved)
    const overallPercentSaved = totalTokensOriginal > 0
      ? Math.round(((totalTokensSaved / totalTokensOriginal) * 100) * 10) / 10
      : 0

    return {
      totalTokensOriginal,
      totalTokensPruned: totalTokensOriginal - totalTokensSaved,
      totalTokensSaved,
      overallPercentSaved,
      ...(latest?.applied === undefined ? {} : { applied: latest.applied }),
    }
  }
}

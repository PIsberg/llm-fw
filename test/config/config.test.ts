import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { deepMerge, loadConfig, DEFAULT_CONFIG, effectiveClassifierBlockThreshold } from '../../src/config/config.js'

describe('deepMerge', () => {
  it('overrides primitive values from the source', () => {
    expect(deepMerge({ a: 1, b: 2 }, { b: 9 })).toEqual({ a: 1, b: 9 })
  })

  it('merges nested objects recursively', () => {
    const out = deepMerge(
      { proxy: { port: 8080, httpsPort: 8443 } },
      { proxy: { httpsPort: 9000 } },
    )
    expect(out).toEqual({ proxy: { port: 8080, httpsPort: 9000 } })
  })

  it('replaces arrays wholesale rather than merging them', () => {
    const out = deepMerge({ targets: ['a', 'b', 'c'] }, { targets: ['x'] })
    expect(out).toEqual({ targets: ['x'] })
  })

  it('ignores undefined source values, keeping the target value', () => {
    const out = deepMerge({ a: 1, b: 2 }, { b: undefined } as Partial<{ a: number; b: number }>)
    expect(out).toEqual({ a: 1, b: 2 })
  })

  it('lets an explicit null in the source override the target', () => {
    const out = deepMerge({ a: 1 as number | null }, { a: null })
    expect(out).toEqual({ a: null })
  })

  it('does not mutate the target object', () => {
    const target = { proxy: { port: 8080 } }
    deepMerge(target, { proxy: { port: 1 } })
    expect(target.proxy.port).toBe(8080)
  })
})

describe('loadConfig env overrides', () => {
  const ENV_KEYS = [
    'LLM_FW_PROXY_PORT', 'LLM_FW_PROXY_MODE', 'LLM_FW_HTTPS_PORT',
    'LLM_FW_JUDGE_ENABLED', 'LLM_FW_DOS_MAX_RPM', 'LLM_FW_DLP_MODE',
    'LLM_FW_DASHBOARD_PORT', 'LLM_FW_PROXY_BIND', 'LLM_FW_DASHBOARD_BIND',
    'LLM_FW_EXTRA_TARGETS', 'LLM_FW_INTERCEPT_DOMAINS', 'LLM_FW_SUPPRESSIONS_ENABLED',
    'LLM_FW_INDIRECT_TRUSTED_RECIPIENT_DOMAINS', 'LLM_FW_DASHBOARD_TLS_CERT', 'LLM_FW_DASHBOARD_TLS_KEY',
  ]
  afterEach(() => { for (const k of ENV_KEYS) delete process.env[k] })

  // loadConfig() also reads <LLM_FW_DIR>/config.json, ~/.llm-fw by default:
  // without an empty directory of its own, these cases measured the
  // developer's own settings (a trustedPaths entry made two of them fail).
  let savedDir: string | undefined
  let emptyDir: string
  beforeAll(() => {
    savedDir = process.env.LLM_FW_DIR
    emptyDir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-config-test-'))
    process.env.LLM_FW_DIR = emptyDir
  })
  afterAll(() => {
    if (savedDir === undefined) delete process.env.LLM_FW_DIR
    else process.env.LLM_FW_DIR = savedDir
    fs.rmSync(emptyDir, { recursive: true, force: true })
  })

  it('applies numeric env overrides', async () => {
    process.env.LLM_FW_PROXY_PORT = '9090'
    process.env.LLM_FW_HTTPS_PORT = '9443'
    process.env.LLM_FW_DASHBOARD_PORT = '7000'
    process.env.LLM_FW_DOS_MAX_RPM = '12'
    const cfg = await loadConfig()
    expect(cfg.proxy.port).toBe(9090)
    expect(cfg.proxy.httpsPort).toBe(9443)
    expect(cfg.dashboard.port).toBe(7000)
    expect(cfg.dos.maxRequestsPerMinute).toBe(12)
  })

  it('parses boolean env overrides from the string "true"', async () => {
    process.env.LLM_FW_JUDGE_ENABLED = 'true'
    expect((await loadConfig()).detection.judgeEnabled).toBe(true)
    process.env.LLM_FW_JUDGE_ENABLED = 'false'
    expect((await loadConfig()).detection.judgeEnabled).toBe(false)
  })

  it('defaults detection.suppressions to true and honours LLM_FW_SUPPRESSIONS_ENABLED', async () => {
    expect(DEFAULT_CONFIG.detection.suppressions).toBe(true)
    process.env.LLM_FW_SUPPRESSIONS_ENABLED = 'false'
    expect((await loadConfig()).detection.suppressions).toBe(false)
    process.env.LLM_FW_SUPPRESSIONS_ENABLED = 'true'
    expect((await loadConfig()).detection.suppressions).toBe(true)
  })

  it('applies string/enum env overrides', async () => {
    process.env.LLM_FW_PROXY_MODE = 'sinkhole'
    process.env.LLM_FW_DLP_MODE = 'block'
    const cfg = await loadConfig()
    expect(cfg.proxy.mode).toBe('sinkhole')
    expect(cfg.dlp.mode).toBe('block')
  })

  it('returns documented defaults for fields with no env/file override', async () => {
    const cfg = await loadConfig()
    expect(cfg.proxy.maxBodyBytes).toBe(DEFAULT_CONFIG.proxy.maxBodyBytes)
    expect(cfg.detection.chunkSize).toBe(DEFAULT_CONFIG.detection.chunkSize)
  })

  it('defaults the proxy and dashboard bind hosts to local-only', async () => {
    const cfg = await loadConfig()
    expect(cfg.proxy.bindHost).toBe('127.0.0.1')
    expect(cfg.dashboard.bindHost).toBe('127.0.0.1')
  })

  it('defaults proxy.interceptDomains to the registry suffixes, replaced by env', async () => {
    expect(DEFAULT_CONFIG.proxy.interceptDomains).toContain('openai.azure.com')
    process.env.LLM_FW_INTERCEPT_DOMAINS = 'llm.corp.internal'
    const cfg = await loadConfig()
    expect(cfg.proxy.interceptDomains).toEqual(['llm.corp.internal'])
  })

  it('reads trusted recipient domains from a comma-separated env list (#282)', async () => {
    expect(DEFAULT_CONFIG.indirectInstruction?.trustedRecipientDomains).toEqual([])
    process.env.LLM_FW_INDIRECT_TRUSTED_RECIPIENT_DOMAINS = ' acme.com, Corp.Example ,'
    const cfg = await loadConfig()
    expect(cfg.indirectInstruction?.trustedRecipientDomains).toEqual(['acme.com', 'corp.example'])
  })

  it('appends LLM_FW_EXTRA_TARGETS to the existing targets without replacing them', async () => {
    // Compare against a baseline load (the machine may have file configs that
    // already override targets) — extras must append, never replace.
    const base = await loadConfig()
    process.env.LLM_FW_EXTRA_TARGETS = ' my-vllm.internal , llm.lab.local ,'
    const cfg = await loadConfig()
    expect(cfg.targets).toContain('my-vllm.internal')
    expect(cfg.targets).toContain('llm.lab.local')
    for (const host of base.targets) expect(cfg.targets).toContain(host)
    // Appending is deduplicated.
    expect(new Set(cfg.targets).size).toBe(cfg.targets.length)
  })

  it('reads LLM_FW_DASHBOARD_TLS_CERT and LLM_FW_DASHBOARD_TLS_KEY into dashboard.tls (#977)', async () => {
    expect((await loadConfig()).dashboard.tls).toBeUndefined()
    process.env.LLM_FW_DASHBOARD_TLS_CERT = '/etc/llm-fw/dash.crt'
    process.env.LLM_FW_DASHBOARD_TLS_KEY = '/etc/llm-fw/dash.key'
    expect((await loadConfig()).dashboard.tls).toEqual({ certFile: '/etc/llm-fw/dash.crt', keyFile: '/etc/llm-fw/dash.key' })
  })

  it('applies bind-host env overrides (standalone exposure)', async () => {
    process.env.LLM_FW_PROXY_BIND = '0.0.0.0'
    process.env.LLM_FW_DASHBOARD_BIND = '10.0.0.5'
    const cfg = await loadConfig()
    expect(cfg.proxy.bindHost).toBe('0.0.0.0')
    expect(cfg.dashboard.bindHost).toBe('10.0.0.5')
  })

  it('defaults surfaces to withholding a blocked tool result and an older blocked prompt, and nothing else', async () => {
    expect(DEFAULT_CONFIG.detection.surfaces).toEqual({ tool_result: { onBlock: 'withhold' }, prompt: { olderTurns: 'withhold' } })
    const cfg = await loadConfig()
    expect(cfg.detection.surfaces?.tool_result?.heuristicBlockThreshold).toBeUndefined()
  })

  it('LLM_FW_PROMPT_OLDER_TURNS=refuse restores refusing an older blocked prompt, and an unknown value is ignored', async () => {
    process.env.LLM_FW_PROMPT_OLDER_TURNS = 'refuse'
    expect((await loadConfig()).detection.surfaces?.prompt?.olderTurns).toBe('refuse')
    process.env.LLM_FW_PROMPT_OLDER_TURNS = 'drop'
    expect((await loadConfig()).detection.surfaces?.prompt?.olderTurns).toBe('withhold')
    delete process.env.LLM_FW_PROMPT_OLDER_TURNS
  })

  it('LLM_FW_TOOL_RESULT_ON_BLOCK=refuse restores refusing the request, and an unknown value is ignored', async () => {
    process.env.LLM_FW_TOOL_RESULT_ON_BLOCK = 'refuse'
    expect((await loadConfig()).detection.surfaces?.tool_result?.onBlock).toBe('refuse')
    process.env.LLM_FW_TOOL_RESULT_ON_BLOCK = 'drop'
    expect((await loadConfig()).detection.surfaces?.tool_result?.onBlock).toBe('withhold')
    delete process.env.LLM_FW_TOOL_RESULT_ON_BLOCK
  })

  it('LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD sets only the tool_result heuristic override', async () => {
    process.env.LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD = '30'
    const cfg = await loadConfig()
    expect(cfg.detection.surfaces?.tool_result?.heuristicBlockThreshold).toBe(30)
    // The global default and the document surface are untouched.
    expect(cfg.detection.heuristicBlockThreshold).toBe(DEFAULT_CONFIG.detection.heuristicBlockThreshold)
    expect(cfg.detection.surfaces?.document).toBeUndefined()
    delete process.env.LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD
  })

  it('ignores an unparsable LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD value', async () => {
    process.env.LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD = 'not-a-number'
    const cfg = await loadConfig()
    expect(cfg.detection.surfaces?.tool_result?.heuristicBlockThreshold).toBeUndefined()
    delete process.env.LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD
  })

  it('LLM_FW_PROMPT_WORDING_ACTION=warn sets only the prompt wording action', async () => {
    process.env.LLM_FW_PROMPT_WORDING_ACTION = 'warn'
    const cfg = await loadConfig()
    expect(cfg.detection.surfaces?.prompt?.wordingAction).toBe('warn')
    // The tier stays unset, so the pipeline's measured defaults apply.
    expect(cfg.detection.surfaces?.prompt?.highConfidenceHeuristic).toBeUndefined()
    expect(cfg.detection.surfaces?.tool_result).toEqual({ onBlock: 'withhold' })
    delete process.env.LLM_FW_PROMPT_WORDING_ACTION
  })

  it('ignores an LLM_FW_PROMPT_WORDING_ACTION value other than block or warn', async () => {
    process.env.LLM_FW_PROMPT_WORDING_ACTION = 'off'
    const cfg = await loadConfig()
    expect(cfg.detection.surfaces?.prompt?.wordingAction).toBeUndefined()
    delete process.env.LLM_FW_PROMPT_WORDING_ACTION
  })

  it('LLM_FW_TRUSTED_PATHS sets the trusted roots for file reads, keeping other tool_result overrides', async () => {
    process.env.LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD = '70'
    process.env.LLM_FW_TRUSTED_PATHS = 'C:\\dev\\private, /home/dev/projects ,'
    const cfg = await loadConfig()
    expect(cfg.detection.surfaces?.tool_result).toEqual({ onBlock: 'withhold', heuristicBlockThreshold: 70, trustedPaths: ['C:\\dev\\private', '/home/dev/projects'] })
    delete process.env.LLM_FW_TRUSTED_PATHS
    delete process.env.LLM_FW_TOOL_RESULT_HEURISTIC_THRESHOLD
  })

  it('trusts no path by default', async () => {
    const cfg = await loadConfig()
    expect(cfg.detection.surfaces?.tool_result?.trustedPaths ?? []).toEqual([])
  })

  it('defaults classifier.surfaces to everything except the trusted system/tool_definition surfaces', async () => {
    const cfg = await loadConfig()
    expect(cfg.detection.classifier?.surfaces).toEqual(['prompt', 'memory', 'tool_result', 'document'])
  })

  it('LLM_FW_CLASSIFIER_SURFACES replaces the surface list, dropping unknown names', async () => {
    process.env.LLM_FW_CLASSIFIER_SURFACES = 'tool_result, document, not-a-surface'
    const cfg = await loadConfig()
    expect(cfg.detection.classifier?.surfaces).toEqual(['tool_result', 'document'])
    delete process.env.LLM_FW_CLASSIFIER_SURFACES
  })

  it('requires corroboration for a classifier block by default, and LLM_FW_CLASSIFIER_REQUIRE_CORROBORATION=false turns it off', async () => {
    expect((await loadConfig()).detection.classifier?.requireCorroboration).toBe(true)
    process.env.LLM_FW_CLASSIFIER_REQUIRE_CORROBORATION = 'false'
    try {
      expect((await loadConfig()).detection.classifier?.requireCorroboration).toBe(false)
    } finally {
      delete process.env.LLM_FW_CLASSIFIER_REQUIRE_CORROBORATION
    }
  })

  it('LLM_FW_CLASSIFIER_SURFACES with no valid surface is ignored (never yields an empty list)', async () => {
    process.env.LLM_FW_CLASSIFIER_SURFACES = 'bogus,also-bogus'
    const cfg = await loadConfig()
    expect(cfg.detection.classifier?.surfaces).toEqual(['prompt', 'memory', 'tool_result', 'document'])
    delete process.env.LLM_FW_CLASSIFIER_SURFACES
  })

  it('defaults detection.failMode to closed (matches the pre-C2 implicit deny-on-error)', async () => {
    expect(DEFAULT_CONFIG.detection.failMode).toBe('closed')
    const cfg = await loadConfig()
    expect(cfg.detection.failMode).toBe('closed')
  })

  it('LLM_FW_FAIL_MODE accepts only open/closed and ignores anything else', async () => {
    process.env.LLM_FW_FAIL_MODE = 'open'
    expect((await loadConfig()).detection.failMode).toBe('open')
    process.env.LLM_FW_FAIL_MODE = 'closed'
    expect((await loadConfig()).detection.failMode).toBe('closed')
    process.env.LLM_FW_FAIL_MODE = 'wide-open'
    expect((await loadConfig()).detection.failMode).toBe('closed')
    delete process.env.LLM_FW_FAIL_MODE
  })

  it('defaults detection.workerInference to true', async () => {
    expect(DEFAULT_CONFIG.detection.workerInference).toBe(true)
    const cfg = await loadConfig()
    expect(cfg.detection.workerInference).toBe(true)
  })

  it('detection.embedding.spinWait is off by default, and LLM_FW_EMBEDDING_SPIN_WAIT turns it on (#631)', async () => {
    expect(DEFAULT_CONFIG.detection.embedding?.spinWait).toBe(false)
    expect((await loadConfig()).detection.embedding?.spinWait).toBe(false)
    process.env.LLM_FW_EMBEDDING_SPIN_WAIT = 'true'
    expect((await loadConfig()).detection.embedding?.spinWait).toBe(true)
    process.env.LLM_FW_EMBEDDING_SPIN_WAIT = '1'
    expect((await loadConfig()).detection.embedding?.spinWait).toBe(false)
    delete process.env.LLM_FW_EMBEDDING_SPIN_WAIT
  })

  it('detection.embedding.threads is unset by default, and LLM_FW_EMBEDDING_THREADS sets it (#669)', async () => {
    expect(DEFAULT_CONFIG.detection.embedding?.threads).toBeUndefined()
    process.env.LLM_FW_EMBEDDING_THREADS = '2'
    expect((await loadConfig()).detection.embedding?.threads).toBe(2)
    process.env.LLM_FW_EMBEDDING_THREADS = '0'
    await expect(loadConfig()).rejects.toThrow(/LLM_FW_EMBEDDING_THREADS/)
    process.env.LLM_FW_EMBEDDING_THREADS = 'two'
    await expect(loadConfig()).rejects.toThrow(/LLM_FW_EMBEDDING_THREADS/)
    delete process.env.LLM_FW_EMBEDDING_THREADS
  })

  it('LLM_FW_WORKER_INFERENCE toggles detection.workerInference', async () => {
    process.env.LLM_FW_WORKER_INFERENCE = 'true'
    expect((await loadConfig()).detection.workerInference).toBe(true)
    process.env.LLM_FW_WORKER_INFERENCE = 'false'
    expect((await loadConfig()).detection.workerInference).toBe(false)
    delete process.env.LLM_FW_WORKER_INFERENCE
  })
})

// #587 and its review: tool results get a stricter classifier bar by default,
// but never at the expense of a threshold the operator set.
describe('effectiveClassifierBlockThreshold', () => {
  const withDetection = (detection: Record<string, unknown>) =>
    ({ ...DEFAULT_CONFIG, detection: { ...DEFAULT_CONFIG.detection, ...detection } }) as typeof DEFAULT_CONFIG

  it('gives tool results 0.999 and every other surface the global 0.9 by default', () => {
    expect(effectiveClassifierBlockThreshold(DEFAULT_CONFIG, 'tool_result')).toBe(0.999)
    expect(effectiveClassifierBlockThreshold(DEFAULT_CONFIG, 'prompt')).toBe(0.9)
    expect(effectiveClassifierBlockThreshold(DEFAULT_CONFIG, 'document')).toBe(0.9)
  })

  it('keeps an operator\'s own global threshold on tool results, stricter or looser', () => {
    for (const t of [0.7, 0.95]) {
      const c = withDetection({ classifier: { ...DEFAULT_CONFIG.detection.classifier, blockThreshold: t } })
      expect(effectiveClassifierBlockThreshold(c, 'tool_result')).toBe(t)
    }
  })

  it('lets an explicit surface value win over both defaults', () => {
    const c = withDetection({ surfaces: { tool_result: { classifierBlockThreshold: 0.9 }, document: { classifierBlockThreshold: 0.97 } } })
    expect(effectiveClassifierBlockThreshold(c, 'tool_result')).toBe(0.9)
    expect(effectiveClassifierBlockThreshold(c, 'document')).toBe(0.97)
  })
})

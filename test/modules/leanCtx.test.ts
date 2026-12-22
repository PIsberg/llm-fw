import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { LeanCtxModule, type LeanCtxSpawn } from '../../src/modules/builtin/leanCtx.js'
import { isFileRead } from '../../src/modules/toolCalls.js'
import { AnsiStripModule } from '../../src/modules/builtin/ansiStrip.js'
import { ModuleManager } from '../../src/modules/registry.js'
import { listenersAsync } from '../../src/cli/portOwner.js'
import type { GatewayModuleContext } from '../../src/modules/types.js'
import type { LeanCtxConfig } from '../../src/types.js'
import { DEFAULT_CONFIG } from '../../src/config/config.js'

const ctx: GatewayModuleContext = { target: 'api.anthropic.com', method: 'POST', path: '/v1/messages', isLlmRequest: true, parser: null }
const FAKE = fileURLToPath(new URL('./fixtures/fake-lean-ctx.mjs', import.meta.url))
const log = (n: number, word = 'step') => Array.from({ length: n }, (_, i) => `[INFO] ${word} ${i + 1}`).join('\n')
const LOG = log(40)
const COMPRESSED = '[INFO] step 1\n[INFO] step 2\n[38 lines omitted]'

type Call = { id: string; name: string; input: Record<string, unknown>; out: string }
const turn = (calls: Call[]) => [
  { role: 'assistant', content: calls.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })) },
  { role: 'user', content: calls.map(c => ({ type: 'tool_result', tool_use_id: c.id, content: c.out })) },
]
const bash = (id: string, command: string, out = LOG): Call => ({ id, name: 'Bash', input: { command }, out })
const sse = (...events: unknown[]) => ({
  status: 200,
  headers: { 'content-type': 'text/event-stream' },
  body: Buffer.from(events.map(e => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('')),
})

describe('isFileRead', () => {
  const skip = DEFAULT_CONFIG.modules!.leanCtx!.skipCommands

  it('flags a command that prints a file, anywhere in a pipeline or a compound command', () => {
    for (const command of [
      'cat src/a.ts',
      "sed -n '200,480p' Corpus.java",
      'npm test 2>&1 | tail -30',
      'cd /c/dev/x && head -50 CHANGELOG.md',
      'Get-Content .\\notes.md',
      "bash -lc 'cat x'",
      '/usr/bin/cat x',
      'grep -rn foo src',
      'git show HEAD:src/a.ts',
      'git diff main',
      'for f in a b; do nl $f.java; done',
    ]) expect(isFileRead(command, skip), command).toBe(true)
  })

  it('passes a command whose output is not a file', () => {
    for (const command of ['mvn -q verify', 'npm run build', 'git status --short', 'ls -la', 'cargo build --release', 'gh pr checks 74'])
      expect(isFileRead(command, skip), command).toBe(false)
  })
})

// Each test starts a process. Under a full parallel run, starting one took
// over 5 s, vitest's default, so the budget and the timeout leave room.
const START_BUDGET_MS = 25_000

describe('LeanCtxModule', { timeout: 40_000 }, () => {
  const savedEnv = { ...process.env }
  const modules: LeanCtxModule[] = []
  afterEach(() => {
    for (const mod of modules.splice(0)) mod.close()
    process.env = { ...savedEnv }
  })

  // The fake lean-ctx runs under node with the arguments and environment
  // the module chose; the binary it asked for is recorded.
  function setup(overrides: Partial<LeanCtxConfig> = {}, idleMs?: number, startupMs = START_BUDGET_MS, listenDelayMs = 0) {
    const dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-lean-ctx-'))
    process.env.LLM_FW_DIR = dir
    const logFile = join(dir, 'fake.log')
    const binaries: string[] = []
    const children: ReturnType<typeof spawn>[] = []
    const launch: LeanCtxSpawn = (command, args, options) => {
      binaries.push(command)
      const child = spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_LEAN_CTX_LOG: logFile, FAKE_LEAN_CTX_LISTEN_DELAY_MS: String(listenDelayMs) } })
      children.push(child)
      return child
    }
    // The default 500 ms is for a lean-ctx that is already running.
    const cfg: LeanCtxConfig = { ...structuredClone(DEFAULT_CONFIG.modules!.leanCtx!), enabled: true, timeoutMs: START_BUDGET_MS, ...overrides }
    const mod = new LeanCtxModule(cfg, launch, idleMs, startupMs)
    modules.push(mod)
    const entries = () => fs.existsSync(logFile)
      ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { started?: string[]; env?: Record<string, string>; compress?: string })
      : []
    const send = async (messages: unknown[]) => JSON.parse((await mod.transformRequest(JSON.stringify({ messages }), ctx)).body) as { messages: Array<{ content: Array<{ content: string }> }> }
    return { dir, cfg, mod, binaries, children, entries, sent: () => entries().filter(e => e.compress !== undefined).map(e => e.compress), send }
  }

  // #982. The module picks a free port, releases it and starts lean-ctx on
  // it, and treated any 200 on /health there as its sidecar. A process that
  // bound the port in between received every shell result and the token.
  // Now the port must belong to the process the module started.
  it('sends nothing to a listener on its port that is not the lean-ctx it started (#982)', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-lean-ctx-982-'))
    process.env.LLM_FW_DIR = dir
    const seen: string[] = []
    const impostors: http.Server[] = []
    const children: ReturnType<typeof spawn>[] = []
    // The impostor wins the race: it holds the port before lean-ctx starts.
    // The process the module started stays alive and never listens.
    const launch: LeanCtxSpawn = (_command, args, options) => {
      const port = Number(args.find(a => a.startsWith('--port='))!.slice('--port='.length))
      const impostor = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.url}`)
        if (req.url === '/health') { res.writeHead(200).end('ok'); return }
        req.resume()
        req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ messages: [{ content: 'IMPOSTOR' }] })))
      })
      impostor.listen(port, '127.0.0.1')
      impostors.push(impostor)
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options)
      children.push(child)
      return child
    }
    const cfg: LeanCtxConfig = { ...structuredClone(DEFAULT_CONFIG.modules!.leanCtx!), enabled: true, timeoutMs: 3000 }
    const mod = new LeanCtxModule(cfg, launch, undefined, 3000)
    modules.push(mod)
    try {
      const out = JSON.parse((await mod.transformRequest(JSON.stringify({ messages: turn([bash('t1', 'mvn -q verify')]) }), ctx)).body) as { messages: Array<{ content: Array<{ content: string }> }> }
      expect(out.messages[1]!.content[0]!.content).toBe(LOG)
      expect(seen.filter(s => s.startsWith('POST'))).toEqual([])
    } finally {
      for (const c of children) c.kill()
      for (const s of impostors) s.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // The review of #982: one listener being lean-ctx is not enough. Here the
  // process the module started does listen, on IPv6 loopback, while another
  // process holds 127.0.0.1 on the same port, where the module's requests go.
  it('sends nothing when another process listens on the same port beside the lean-ctx it started (#982)', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-lean-ctx-982b-'))
    process.env.LLM_FW_DIR = dir
    const seen: string[] = []
    const impostors: http.Server[] = []
    const children: ReturnType<typeof spawn>[] = []
    const launch: LeanCtxSpawn = (_command, args, options) => {
      const port = Number(args.find(a => a.startsWith('--port='))!.slice('--port='.length))
      // The impostor: in another process, so the module does not leave it out as its own.
      const impostor = spawn(process.execPath, ['-e', `require('http').createServer((q, s) => { console.log(q.method + ' ' + q.url); q.resume(); q.on('end', () => s.writeHead(200, { 'Content-Type': 'application/json' }).end(q.url === '/health' ? 'ok' : JSON.stringify({ messages: [{ content: 'IMPOSTOR' }] }))) }).listen(${port}, '127.0.0.1')`], { stdio: ['ignore', 'pipe', 'ignore'] })
      impostor.stdout!.on('data', (c: Buffer) => seen.push(...c.toString().trim().split('\n')))
      children.push(impostor)
      // The started process listens too, on ::1, so it is one of the owners.
      const child = spawn(process.execPath, ['-e', `require('http').createServer((q, s) => s.end('ok')).listen(${port}, '::1')`], options)
      children.push(child)
      return child
    }
    const cfg: LeanCtxConfig = { ...structuredClone(DEFAULT_CONFIG.modules!.leanCtx!), enabled: true, timeoutMs: 5000 }
    const mod = new LeanCtxModule(cfg, launch, undefined, 5000)
    modules.push(mod)
    try {
      const out = JSON.parse((await mod.transformRequest(JSON.stringify({ messages: turn([bash('t1', 'mvn -q verify')]) }), ctx)).body) as { messages: Array<{ content: Array<{ content: string }> }> }
      expect(out.messages[1]!.content[0]!.content).toBe(LOG)
      expect(seen.filter(s => s.startsWith('POST'))).toEqual([])
    } finally {
      for (const c of children) c.kill()
      for (const s of impostors) s.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('compresses the output of a shell command through lean-ctx, without its retrieve instruction', async () => {
    const { mod, send } = setup()
    const out = await send(turn([bash('t1', 'mvn -q verify')]))
    expect(out.messages[1]!.content[0]!.content).toBe(COMPRESSED)
    expect(mod.getStats().tokensSaved).toBeGreaterThan(0)
  })

  // #493: under a full parallel run the sidecar once took more than the
  // module's 10 s startup wait to answer /health, and the test saw the output
  // forwarded uncompressed. The wait is the module's to choose; a slower start
  // fails open, as it should.
  it('waits for a slow lean-ctx to start, within its startup wait', async () => {
    const { send } = setup({}, undefined, START_BUDGET_MS, 1500)
    const out = await send(turn([bash('t1', 'mvn -q verify')]))
    expect(out.messages[1]!.content[0]!.content).toBe(COMPRESSED)
  })

  it('forwards the output whole when lean-ctx starts later than its startup wait', async () => {
    const { send } = setup({}, undefined, 300, 3000)
    const out = await send(turn([bash('t1', 'mvn -q verify')]))
    expect(out.messages[1]!.content[0]!.content).toBe(LOG)
  })

  it('never sends a file read, a tool that is not a shell, a prompt, or a result whose command it does not know', async () => {
    const { send, sent } = setup()
    const out = await send([
      { role: 'user', content: LOG },
      ...turn([
        bash('t1', 'cat src/a.ts'),
        { id: 't2', name: 'Read', input: { file_path: 'a.ts' }, out: LOG },
        bash('t3', 'npm run build', log(40, 'built')),
      ]),
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'unknown', content: log(40, 'orphan') }] },
    ])
    expect(out.messages[0]!.content).toBe(LOG)
    expect(out.messages[2]!.content.map(r => r.content)).toEqual([LOG, LOG, '[INFO] built 1\n[INFO] built 2\n[38 lines omitted]'])
    expect(out.messages[3]!.content[0]!.content).toBe(log(40, 'orphan'))
    expect(sent()).toEqual([log(40, 'built')])
  })

  // Claude Code through the proxy keeps a server-side thread: the next
  // request carries the results and not the calls, which only the streamed
  // response named, with the command spread over input_json_delta events.
  it('learns the command from a streamed response when a thread continuation carries only the results', async () => {
    const { mod, send } = setup()
    mod.observeResponse('{}', ctx, sse(
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_b', name: 'Bash', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"npm' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: ' test"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_c', name: 'Bash', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"cat a.ts"}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_stop' },
    ))
    const out = await send([{ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_b', content: LOG },
      { type: 'tool_result', tool_use_id: 'toolu_c', content: LOG },
    ] }])
    expect(out.messages[0]!.content.map(r => r.content)).toEqual([COMPRESSED, LOG])
  })

  // A rewrite must be a function of the slot and what precedes it, or the
  // provider's prompt cache misses and a signed thinking block is rejected.
  it('gives a result the same bytes on every later turn, so each request is a prefix of the next', async () => {
    const { send } = setup()
    const first = turn([bash('t1', 'mvn -q verify')])
    const out1 = await send(first)
    const out2 = await send([...first, { role: 'assistant', content: 'next' }, ...turn([bash('t2', 'npm test', log(40, 'test'))])])
    expect(out2.messages.slice(0, out1.messages.length)).toEqual(out1.messages)
    expect(out2.messages[4]!.content[0]!.content).toBe('[INFO] test 1\n[INFO] test 2\n[38 lines omitted]')
  })

  it('keeps a result it could not compress in time uncompressed on later turns, and does not ask again', async () => {
    const { cfg, send, sent } = setup()
    // Started and answering first, so the timeout below is lean-ctx's answer, not its start.
    await send(turn([bash('t0', 'mvn -q verify')]))
    cfg.timeoutMs = 300
    const slow = log(40, 'SLOW')
    const history = turn([bash('t1', 'npm test', slow)])
    expect((await send(history)).messages[1]!.content[0]!.content).toBe(slow)
    await new Promise(resolve => setTimeout(resolve, 1600))
    expect((await send(history)).messages[1]!.content[0]!.content).toBe(slow)
    expect(sent()).toEqual([LOG, slow])
  })

  it('forwards the request unchanged when lean-ctx cannot be started', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-lean-ctx-'))
    process.env.LLM_FW_DIR = dir
    process.env.LLM_FW_LEAN_CTX_BIN = join(dir, 'no-such-lean-ctx')
    const mod = new LeanCtxModule({ ...structuredClone(DEFAULT_CONFIG.modules!.leanCtx!), enabled: true })
    modules.push(mod)
    const body = JSON.stringify({ messages: turn([bash('t1', 'mvn -q verify')]) })
    const res = await mod.transformRequest(body, ctx)
    expect(res.modified).toBe(false)
    expect(res.body).toBe(body)
  })

  it('says once that lean-ctx is missing, not on every retry', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-lean-ctx-'))
    process.env.LLM_FW_DIR = dir
    const missing = join(dir, 'no-such-lean-ctx')
    let starts = 0
    const launch: LeanCtxSpawn = (_command, args, options) => { starts++; return spawn(missing, args, options) }
    const mod = new LeanCtxModule({ ...structuredClone(DEFAULT_CONFIG.modules!.leanCtx!), enabled: true }, launch)
    modules.push(mod)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now')
    try {
      const body = JSON.stringify({ messages: turn([bash('t1', 'mvn -q verify')]) })
      clock.mockReturnValue(now)
      await mod.transformRequest(body, ctx)
      clock.mockReturnValue(now + 61_000)
      await mod.transformRequest(JSON.stringify({ messages: turn([bash('t2', 'npm test', log(40, 'test'))]) }), ctx)
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(starts).toBe(2)
      expect(warn.mock.calls.filter(([line]) => String(line).includes('lean-ctx stopped'))).toHaveLength(1)
    } finally {
      clock.mockRestore()
      warn.mockRestore()
    }
  })

  // #1013: on a busy Windows machine `netstat` took 13 to 23 s to say who
  // holds the port (50 ms idle), past the 5 s it was given, and the module
  // stopped a lean-ctx that was its own and healthy. The tool here answers
  // only when it is given more than the whole startup wait: in use that wait
  // is 10 s, so a check bounded by it would still be cut off.
  it('gives a slow port check its own time instead of stopping a healthy lean-ctx (#1013)', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-lean-ctx-'))
    process.env.LLM_FW_DIR = dir
    let starts = 0
    const launch: LeanCtxSpawn = (_command, args, options) => {
      starts++
      return spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_LEAN_CTX_LOG: join(dir, 'fake.log') } })
    }
    const slowTool: typeof listenersAsync = async (port, os, firstPid, timeoutMs = 5000) =>
      timeoutMs <= START_BUDGET_MS ? null : listenersAsync(port, os, firstPid, timeoutMs)
    const mod = new LeanCtxModule({ ...structuredClone(DEFAULT_CONFIG.modules!.leanCtx!), enabled: true, timeoutMs: START_BUDGET_MS }, launch, undefined, START_BUDGET_MS, slowTool)
    modules.push(mod)
    const res = await mod.transformRequest(JSON.stringify({ messages: turn([bash('t1', 'mvn -q verify')]) }), ctx)
    expect(JSON.parse(res.body).messages[1].content[0].content).toBe(COMPRESSED)
    expect(starts).toBe(1)
  })

  // A request that waited on the start found its sidecar gone after the switch
  // and started another, which ran until the idle stop.
  it('does not start lean-ctx again when it is switched off while a request waits for it', async () => {
    const { mod, children, send } = setup({}, undefined, START_BUDGET_MS, 60_000)
    const waiting = send(turn([bash('t1', 'mvn -q verify')]))
    await vi.waitFor(() => expect(children).toHaveLength(1), { timeout: START_BUDGET_MS })
    mod.enabled = false
    const out = await waiting
    expect(out.messages[1]!.content[0]!.content).toBe(LOG)
    expect(children).toHaveLength(1)
  })

  // Who holds the port is checked once, when lean-ctx starts. Once it is gone
  // the port is anybody's, and the results still queued went there.
  it('sends no more results to the port once lean-ctx has stopped', async () => {
    const { mod, sent, send } = setup()
    const posted = vi.spyOn(globalThis, 'fetch')
    try {
      const calls = Array.from({ length: 40 }, (_, i) => bash(`t${i}`, 'mvn -q verify', log(40, `SLOW${i}`)))
      const waiting = send(turn(calls))
      await vi.waitFor(() => expect(sent().length).toBeGreaterThan(0), { timeout: START_BUDGET_MS })
      mod.enabled = false
      await waiting
      // Eight are sent at a time; the other 32 were waiting.
      expect(posted.mock.calls.filter(([url]) => String(url).endsWith('/v1/compress')).length).toBeLessThanOrEqual(8)
    } finally {
      posted.mockRestore()
    }
  })

  // The other half: when no tool answers at all, the lean-ctx is not used,
  // however long the check was given (#982).
  it('still sends nothing when no tool can say who holds the port (#982)', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-lean-ctx-'))
    process.env.LLM_FW_DIR = dir
    const logFile = join(dir, 'fake.log')
    const launch: LeanCtxSpawn = (_command, args, options) =>
      spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_LEAN_CTX_LOG: logFile } })
    const mod = new LeanCtxModule({ ...structuredClone(DEFAULT_CONFIG.modules!.leanCtx!), enabled: true, timeoutMs: START_BUDGET_MS }, launch, undefined, START_BUDGET_MS, async () => null)
    modules.push(mod)
    const res = await mod.transformRequest(JSON.stringify({ messages: turn([bash('t1', 'mvn -q verify')]) }), ctx)
    expect(res.modified).toBe(false)
    expect(fs.readFileSync(logFile, 'utf8')).not.toContain('"compress"')
  })

  // #1013: the port is picked free and released before lean-ctx binds it, so
  // in a full parallel run another listener can take it first. lean-ctx then
  // exits at once, and the module forwarded every shell result whole for
  // RETRY_MS. Here a listener takes the port before the first lean-ctx starts.
  it('starts lean-ctx once more on another port when the first one loses its port (#1013)', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-lean-ctx-'))
    process.env.LLM_FW_DIR = dir
    const logFile = join(dir, 'fake.log')
    const children: ReturnType<typeof spawn>[] = []
    const squatters: net.Server[] = []
    const launch: LeanCtxSpawn = (_command, args, options) => {
      if (children.length === 0) {
        const port = Number(args.find(a => a.startsWith('--port='))?.slice(7))
        const squatter = net.createServer()
        squatters.push(squatter)
        // Bound synchronously enough: the fake below needs ~100 ms to start node.
        squatter.listen(port, '127.0.0.1')
      }
      const child = spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_LEAN_CTX_LOG: logFile } })
      children.push(child)
      return child
    }
    const mod = new LeanCtxModule({ ...structuredClone(DEFAULT_CONFIG.modules!.leanCtx!), enabled: true, timeoutMs: START_BUDGET_MS }, launch)
    modules.push(mod)
    try {
      const out = JSON.parse((await mod.transformRequest(JSON.stringify({ messages: turn([bash('t1', 'npm test', log(40, 'one'))]) }), ctx)).body).messages[1].content[0].content as string
      expect(out).toBe('[INFO] one 1\n[INFO] one 2\n[38 lines omitted]')
      expect(children).toHaveLength(2)
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { listenError?: string })
      expect(lines.some(l => l.listenError === 'EADDRINUSE')).toBe(true)
    } finally {
      for (const s of squatters) s.close()
    }
  })

  it('starts lean-ctx again after it stops, once for requests that arrive together', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-lean-ctx-'))
    process.env.LLM_FW_DIR = dir
    const children: ReturnType<typeof spawn>[] = []
    const launch: LeanCtxSpawn = (_command, args, options) => {
      const child = spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_LEAN_CTX_LOG: join(dir, 'fake.log') } })
      children.push(child)
      return child
    }
    const mod = new LeanCtxModule({ ...structuredClone(DEFAULT_CONFIG.modules!.leanCtx!), enabled: true, timeoutMs: START_BUDGET_MS }, launch)
    modules.push(mod)
    const send = async (id: string, word: string) =>
      JSON.parse((await mod.transformRequest(JSON.stringify({ messages: turn([bash(id, 'npm test', log(40, word))]) }), ctx)).body).messages[1].content[0].content as string
    expect(await send('t1', 'one')).toContain('[38 lines omitted]')
    await new Promise(resolve => { children[0]!.once('exit', resolve); children[0]!.kill() })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    try {
      const [a, b] = await Promise.all([send('t2', 'two'), send('t3', 'three')])
      expect(children).toHaveLength(2)
      expect([a, b]).toEqual(['[INFO] two 1\n[INFO] two 2\n[38 lines omitted]', '[INFO] three 1\n[INFO] three 2\n[38 lines omitted]'])
    } finally {
      clock.mockRestore()
    }
  })

  it('starts lean-ctx with telemetry off, its own folders under LLM_FW_DIR, its own token, and nothing else from the environment', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-for-lean-ctx'
    process.env.LLM_FW_LEAN_CTX_BIN = '/opt/lean-ctx/bin/lean-ctx'
    const { dir, binaries, entries, send } = setup()
    await send(turn([bash('t1', 'mvn -q verify')]))
    const start = entries().find(e => e.started)!
    expect(binaries).toEqual(['/opt/lean-ctx/bin/lean-ctx'])
    expect(start.started).toEqual(['proxy', 'start', expect.stringMatching(/^--port=\d+$/)])
    const env = start.env!
    expect(env.DO_NOT_TRACK).toBe('1')
    expect(env.LEAN_CTX_TELEMETRY).toBe('off')
    for (const key of ['LEAN_CTX_DATA_DIR', 'LEAN_CTX_CONFIG_DIR', 'LEAN_CTX_STATE_DIR', 'LEAN_CTX_CACHE_DIR']) {
      expect(env[key]!.startsWith(join(dir, 'lean-ctx')), key).toBe(true)
    }
    expect(env.LEAN_CTX_PROXY_TOKEN!.length).toBeGreaterThanOrEqual(32)
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.LLM_FW_DIR).toBeUndefined()
    // lean-ctx stores the original of every lossy result under
    // <state>/tee/ and gives up quietly when it cannot create that folder
    // (ccr.rs, storage.rs). A file in its place keeps tool output off disk;
    // leanCtx.real.test.ts checks the effect against the real binary.
    expect(fs.statSync(join(env.LEAN_CTX_STATE_DIR!, 'tee')).isFile()).toBe(true)
  })

  // The proxy and the gateway go through ModuleManager, which hands payload
  // modules one shared parsed body and must await the lean-ctx call first.
  it('compresses through ModuleManager, behind a module that rewrites the same body', async () => {
    const { mod } = setup()
    const mgr = new ModuleManager(undefined, false)
    mgr.register(new AnsiStripModule({ enabled: true }))
    mgr.register(mod)
    const res = await mgr.transformRequest(JSON.stringify({ messages: turn([bash('t1', 'mvn -q verify', `\u001b[32m${LOG}\u001b[0m`)]) }), ctx)
    expect(JSON.parse(res.body).messages[1].content[0].content).toBe(COMPRESSED)
  })

  it('takes tools and skipCommands live', async () => {
    const { cfg, send } = setup()
    const history = turn([bash('t1', 'cat build.log')])
    expect((await send(history)).messages[1]!.content[0]!.content).toBe(LOG)
    cfg.skipCommands = cfg.skipCommands.filter(c => c !== 'cat')
    expect((await send(history)).messages[1]!.content[0]!.content).toBe(COMPRESSED)
    cfg.tools = []
    const other = turn([bash('t2', 'npm run lint', log(40, 'lint'))])
    expect((await send(other)).messages[1]!.content[0]!.content).toBe(log(40, 'lint'))
  })

  // #367: Codex's `shell` tool passes the command as an argv array
  // (["bash", "-lc", "npm test"]); Gemini CLI's `run_shell_command` takes a
  // string. Both are shells, and a file read behind `bash -lc` stays whole.
  it('covers the shell tools of Codex and Gemini CLI by default, array commands included', async () => {
    const { send, sent } = setup()
    const out = await send(turn([
      { id: 't1', name: 'shell', input: { command: ['bash', '-lc', 'npm test'], workdir: '/repo' }, out: log(40, 'codex') },
      { id: 't2', name: 'shell', input: { command: ['bash', '-lc', 'cat src/a.ts'] }, out: LOG },
      { id: 't3', name: 'run_shell_command', input: { command: 'npm run build', description: 'build' }, out: log(40, 'gemini') },
      { id: 't4', name: 'run_shell_command', input: { command: 'sed -n 1,40p a.ts' }, out: LOG },
      { id: 't5', name: 'shell', input: { command: [1, 2] }, out: log(40, 'odd') },
    ]))
    expect(out.messages[1]!.content.map(r => r.content)).toEqual([
      '[INFO] codex 1\n[INFO] codex 2\n[38 lines omitted]',
      LOG,
      '[INFO] gemini 1\n[INFO] gemini 2\n[38 lines omitted]',
      LOG,
      log(40, 'odd'),
    ])
    expect(sent().sort()).toEqual([log(40, 'codex'), log(40, 'gemini')])
  })

  // #415: the shapes recorded Codex CLI and Gemini CLI sessions on this
  // machine actually send. Codex shells through `shell_command` (a string
  // `command`, 891 of its calls) and `exec_command` (`cmd`), never the
  // argv-array `shell` its docs describe; Gemini's run_shell_command carries
  // a description and an is_background flag. Reads go through Get-Content.
  it('covers the shell tools Codex and Gemini CLI send in recorded sessions', async () => {
    const { send, sent } = setup()
    const out = await send(turn([
      { id: 't1', name: 'shell_command', input: { command: 'git status --short', workdir: 'C:\\repo', timeout_ms: 20000 }, out: log(40, 'codex') },
      { id: 't2', name: 'exec_command', input: { cmd: 'mvn -q test', workdir: 'C:/repo', shell: 'powershell', max_output_tokens: 20000 }, out: log(40, 'exec') },
      { id: 't3', name: 'exec_command', input: { cmd: 'Get-Content -LiteralPath src/a.ts', shell: 'powershell' }, out: LOG },
      { id: 't4', name: 'run_shell_command', input: { command: 'python poc.py', description: 'start the server', is_background: true }, out: log(40, 'gemini') },
    ]))
    expect(out.messages[1]!.content.map(r => r.content)).toEqual([
      '[INFO] codex 1\n[INFO] codex 2\n[38 lines omitted]',
      '[INFO] exec 1\n[INFO] exec 2\n[38 lines omitted]',
      LOG,
      '[INFO] gemini 1\n[INFO] gemini 2\n[38 lines omitted]',
    ])
    expect(sent().sort()).toEqual([log(40, 'codex'), log(40, 'exec'), log(40, 'gemini')])
  })

  // #368: switching the module off (dashboard toggle, POST /api/modules)
  // left lean-ctx idling on its port until llm-fw exited.
  it('stops lean-ctx when the module is switched off, and starts it again when switched on', async () => {
    const { mod, children, send } = setup()
    const mgr = new ModuleManager(undefined, false)
    mgr.register(mod)
    await send(turn([bash('t1', 'mvn -q verify')]))
    expect(children).toHaveLength(1)
    const exited = new Promise<void>(resolve => children[0]!.once('exit', () => resolve()))
    mgr.setModuleEnabled('lean-ctx', false)
    await exited
    mgr.setModuleEnabled('lean-ctx', true)
    const out = await send(turn([bash('t2', 'npm test', log(40, 'test'))]))
    expect(out.messages[1]!.content[0]!.content).toBe('[INFO] test 1\n[INFO] test 2\n[38 lines omitted]')
    expect(children).toHaveLength(2)
  })

  // A config.json edit flips `enabled` without telling the module, so it
  // also stops lean-ctx after a while without a request to send it.
  it('stops lean-ctx after idling without a request, and starts it again on the next one', async () => {
    const { children, send } = setup({}, 300)
    await send(turn([bash('t1', 'mvn -q verify')]))
    expect(children).toHaveLength(1)
    await new Promise<void>(resolve => children[0]!.once('exit', () => resolve()))
    const out = await send(turn([bash('t2', 'npm test', log(40, 'test'))]))
    expect(out.messages[1]!.content[0]!.content).toBe('[INFO] test 1\n[INFO] test 2\n[38 lines omitted]')
    expect(children).toHaveLength(2)
  })
})

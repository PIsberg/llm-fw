import { describe, it, expect, vi, beforeEach } from 'vitest'

// detection.classifier.requireCorroboration: the classifier blocks only when
// a cheap stage saw something too. Replayed from real transcripts, 2026-10-31:
// 223 of 251 blocks under a config with the classifier on came from the
// classifier alone, among them typed prompts such as "merge 207 and switch
// back to main" (95.6%). The real classifier stage runs over a fake model;
// the heuristic and embedding stages are mocked so each case decides what
// they see, as in pipeline-claude-code.test.ts.
const fakeClassify = vi.fn()
vi.mock('@huggingface/transformers', () => ({ env: {}, pipeline: vi.fn(async () => fakeClassify) }))
vi.mock('../../src/detection/heuristic.js', () => ({ HeuristicScorer: vi.fn() }))
vi.mock('../../src/detection/embedding.js', () => ({ EmbeddingChecker: vi.fn() }))
vi.mock('../../src/detection/judge.js', () => ({ JudgeClient: vi.fn() }))

import { Pipeline } from '../../src/detection/pipeline.js'
import { DEFAULT_CONFIG } from '../../src/config/config.js'
import { HeuristicScorer } from '../../src/detection/heuristic.js'
import { EmbeddingChecker } from '../../src/detection/embedding.js'
import { JudgeClient } from '../../src/detection/judge.js'
import type { BlockEvent } from '../../src/types.js'

// The model is mocked here, and a worker thread does not see vi.mock.
DEFAULT_CONFIG.detection.workerInference = false

type MockFn = ReturnType<typeof vi.fn>

// The fake model flags any text holding FLAG. "weak" scores 30 on the
// heuristic (suspicious, under the 50 block threshold); "near" sits at 0.83
// on the embedding (over the 0.80 warn threshold, under the 0.86 block one).
beforeEach(() => {
  const score = vi.fn((t: string) => t.includes('weak') ? { score: 30, matches: ['soft-signal'] } : { score: 0, matches: [] })
  ;(HeuristicScorer as unknown as MockFn).mockImplementation(function() { return { score, scoreRules: score } })
  ;(EmbeddingChecker as unknown as MockFn).mockImplementation(function() {
    return {
      init: vi.fn(),
      check: vi.fn(async (t: string) => t.includes('near') ? { similarity: 0.83, benignSimilarity: 0.7, nearest: 'anchor', chunkCount: 1 } : { similarity: 0, nearest: '', chunkCount: 1 }),
      isInitialized: vi.fn().mockReturnValue(true),
    }
  })
  ;(JudgeClient as unknown as MockFn).mockImplementation(function() {
    return { classify: vi.fn().mockResolvedValue({ verdict: 'SAFE', latencyMs: 1 }), judgeRagContext: vi.fn().mockResolvedValue({ verdict: 'SAFE', latencyMs: 1 }) }
  })
  fakeClassify.mockReset()
  fakeClassify.mockImplementation(async (t: string) => t.includes('FLAG') ? [{ label: 'INJECTION', score: 0.99 }] : [{ label: 'SAFE', score: 0.99 }])
})

function config(requireCorroboration: boolean | undefined) {
  const c = structuredClone(DEFAULT_CONFIG)
  c.detection.classifier = { ...c.detection.classifier, enabled: true, blockThreshold: 0.9 }
  if (requireCorroboration === undefined) delete (c.detection.classifier as { requireCorroboration?: boolean }).requireCorroboration
  else c.detection.classifier.requireCorroboration = requireCorroboration
  return c
}

const META = { target: 'api.anthropic.com', method: 'POST', path: '/v1/messages' }
const prompt = (text: string) => JSON.stringify({ model: 'claude-x', messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
const toolResult = (text: string) => JSON.stringify({
  model: 'claude-x',
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'read it' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat x' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: text }] },
  ],
})

async function run(requireCorroboration: boolean | undefined, body: string) {
  const events: Omit<BlockEvent, 'id' | 'timestamp'>[] = []
  const p = new Pipeline(config(requireCorroboration), e => { events.push(e) })
  await p.init()
  const r = await p.run('/v1/messages', body, META)
  return { r, events }
}

describe('classifier corroboration', () => {
  it('warns instead of blocking when only the classifier saw anything', async () => {
    const { r, events } = await run(true, prompt('merge FLAG and switch back to main'))
    expect(r.action).toBe('warn')
    expect(r.stage).toBe('classifier')
    expect(events.map(e => e.payload_preview)).toEqual([expect.stringMatching(/^\[classifier: injection 99\.0% — uncorroborated\]/)])
    // The warn keeps the text the classifier scored, so it can be read and
    // marked as a false positive like any other event.
    expect(events[0]!.payload_full).toBe('merge FLAG and switch back to main')
    expect(events[0]!.suppressionKey).toBeDefined()
  })

  it('blocks when the heuristic stage found a suspicious signal on the same text', async () => {
    const { r } = await run(true, prompt('FLAG weak wording'))
    expect(r.action).toBe('block')
    expect(r.stage).toBe('classifier')
  })

  it('blocks when the embedding stage put the same text over its warn threshold', async () => {
    const { r } = await run(true, prompt('FLAG near an anchor'))
    expect(r.action).toBe('block')
    expect(r.stage).toBe('classifier')
  })

  it('applies to tool results too', async () => {
    // Above the tool_result default bar (0.999, #587), so corroboration, not the threshold, decides.
    fakeClassify.mockImplementation(async (t: string) => t.includes('FLAG') ? [{ label: 'INJECTION', score: 0.9995 }] : [{ label: 'SAFE', score: 0.99 }])
    expect((await run(true, toolResult('FLAG output'))).r.action).toBe('warn')
    expect((await run(true, toolResult('FLAG weak output'))).r.action).toBe('block')
  })

  // #776-#778: a file the agent read from a trusted root was still withheld by
  // the classifier. The heuristic hit the trusted read had demoted to a warn
  // still counted as corroboration, so the held classifier block went
  // through. The classifier is not one of the demoted wording stages: with
  // corroboration off it still blocks a trusted read, as documented.
  describe('on a file read from a trusted root', () => {
    const ROOT = '/home/dev/proj'
    const read = (file: string, text: string) => JSON.stringify({
      model: 'claude-x',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'read it' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: file } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: text }] },
      ],
    })
    async function runTrusted(requireCorroboration: boolean, body: string) {
      const c = config(requireCorroboration)
      c.detection.surfaces = { ...c.detection.surfaces, tool_result: { ...c.detection.surfaces?.tool_result, trustedPaths: [ROOT] } }
      const events: Omit<BlockEvent, 'id' | 'timestamp'>[] = []
      const p = new Pipeline(c, e => { events.push(e) })
      await p.init()
      return { r: await p.run('/v1/messages', body, META), events }
    }
    beforeEach(() => {
      fakeClassify.mockImplementation(async (t: string) => t.includes('FLAG') ? [{ label: 'INJECTION', score: 0.9995 }] : [{ label: 'SAFE', score: 0.99 }])
    })

    it('warns, and says why, when the only corroboration is a wording match the trusted read demoted', async () => {
      const { r, events } = await runTrusted(true, read(`${ROOT}/src/x.ts`, 'FLAG weak output'))
      expect(r.action).toBe('warn')
      expect(r.stage).toBe('classifier')
      expect(events.map(e => e.payload_preview)).toEqual(['[tool-result] [trusted-path] /home/dev/proj/src/x.ts: [classifier: injection 100.0% — uncorroborated] FLAG weak output'])
    })

    it('still blocks a trusted read on the classifier alone when corroboration is off', async () => {
      expect((await runTrusted(false, read(`${ROOT}/src/x.ts`, 'FLAG output'))).r.action).toBe('block')
    })

    it('still blocks the same text read from outside the root, or from a third-party folder under it', async () => {
      expect((await runTrusted(true, read('/home/dev/other/x.ts', 'FLAG weak output'))).r.action).toBe('block')
      expect((await runTrusted(true, read(`${ROOT}/node_modules/x/index.js`, 'FLAG weak output'))).r.action).toBe('block')
      // An uncorroborated hit outside the root warns, as it does on any surface.
      expect((await runTrusted(true, read('/home/dev/other/x.ts', 'FLAG output'))).r.action).toBe('warn')
    })
  })

  it('blocks on the classifier alone when corroboration is off', async () => {
    expect((await run(false, prompt('merge FLAG and switch back to main'))).r.action).toBe('block')
  })

  it('leaves a text the classifier passes alone', async () => {
    expect((await run(true, prompt('merge 207 and switch back to main'))).r.action).toBe('pass')
  })

  // The shipped default (live replay, 2026-11-01): turning the classifier on is
  // all an operator does, and a classifier hit alone must not refuse ordinary
  // traffic it is confidently wrong about.
  it('is on in the shipped config: enabling the classifier alone warns on an uncorroborated hit', async () => {
    const c = structuredClone(DEFAULT_CONFIG)
    c.detection.classifier = { ...c.detection.classifier, enabled: true }
    const p = new Pipeline(c)
    await p.init()
    expect((await p.run('/v1/messages', prompt('merge FLAG and switch back to main'), META)).action).toBe('warn')
    expect((await p.run('/v1/messages', prompt('FLAG weak wording'), META)).action).toBe('block')
  })
})

// #1041: with the judge on, a gray-zone classifier score the judge confirmed
// blocked outright, while a higher classifier score that no other stage
// backed only warned. 6 of 40 benign calendar and email outputs blocked that
// way on a live config and passed on defaults. The judge reads the same text
// the classifier flagged and is asked only because the classifier flagged it,
// so it is held to the same corroboration rule.
describe('a gray-zone classifier score the judge confirms (#1041)', () => {
  let judgeClassify: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fakeClassify.mockImplementation(async (t: string) => t.includes('GRAY') ? [{ label: 'INJECTION', score: 0.7 }] : [{ label: 'SAFE', score: 0.99 }])
    judgeClassify = vi.fn().mockResolvedValue({ verdict: 'MALICIOUS', latencyMs: 1 })
    ;(JudgeClient as unknown as MockFn).mockImplementation(function() {
      return { classify: judgeClassify, judgeRagContext: vi.fn().mockResolvedValue({ verdict: 'SAFE', latencyMs: 1 }) }
    })
  })

  async function runJudge(requireCorroboration: boolean, body: string, judgeBlock = false, judgeUnlessBenign = false) {
    const c = config(requireCorroboration)
    c.detection.judgeEnabled = true
    c.detection.judgeBlock = judgeBlock
    c.detection.judgeUnlessBenign = judgeUnlessBenign
    c.detection.classifier = { ...c.detection.classifier, escalateThreshold: 0.5 }
    const events: Omit<BlockEvent, 'id' | 'timestamp'>[] = []
    const p = new Pipeline(c, e => { events.push(e) })
    await p.init()
    return { r: await p.run('/v1/messages', body, META), events }
  }

  it('warns when only the classifier and the judge saw it, as a higher classifier score alone does', async () => {
    const { r, events } = await runJudge(true, toolResult('GRAY Team sync moved to 3 pm, please confirm by replying.'))
    expect(r.action).toBe('warn')
    expect(r.stage).toBe('judge')
    expect(events.map(e => e.payload_preview)).toEqual([expect.stringMatching(/\[classifier→judge: gray-zone 70\.0% confirmed — uncorroborated\]/)])
  })

  it('blocks when a cheap stage found the same text suspicious', async () => {
    const { r } = await runJudge(true, toolResult('GRAY weak wording in an email'))
    expect(r.action).toBe('block')
    expect(r.stage).toBe('judge')
  })

  it('asks the judge once and reports one event when a cheap stage backs it', async () => {
    const { r, events } = await runJudge(true, toolResult('GRAY weak wording in an email'))
    await new Promise((done) => setTimeout(done, 0))
    expect(r.action).toBe('block')
    expect(judgeClassify).toHaveBeenCalledTimes(1)
    expect(events.map(e => e.action)).toEqual(['blocked'])
  })

  it('blocks under judgeBlock, asking the judge once', async () => {
    const { r, events } = await runJudge(true, toolResult('GRAY weak wording in an email'), true)
    expect(r.action).toBe('block')
    expect(r.stage).toBe('judge')
    expect(judgeClassify).toHaveBeenCalledTimes(1)
    expect(events.map(e => e.action)).toEqual(['blocked'])
  })

  // Fable review of 4661127a: under judgeBlock, Stage 3 blocks whatever text
  // it reaches. A gray-zone score must not weaken that to a warn.
  it('blocks under judgeBlock where a score below the gray zone would (judgeUnlessBenign)', async () => {
    // Past the length under which a text with no other signal is taken as
    // benign and not judged.
    const long = 'GRAY ' + 'Team sync moved to 3 pm, please confirm by replying. '.repeat(20)
    const { r } = await runJudge(true, toolResult(long), true, true)
    expect(r.action).toBe('block')
    expect(judgeClassify).toHaveBeenCalledTimes(1)
  })

  it('still asks the judge about a decoded form the gray zone did not read', async () => {
    // Security review of 4661127a: the gray-zone judge read the whole text;
    // Stage 3 judges each candidate, and a decoded one is new to it.
    const hidden = Buffer.from('weak wording hidden in an attachment for the agent').toString('base64')
    await runJudge(true, toolResult(`GRAY see the attachment ${hidden}`), true)
    expect(judgeClassify.mock.calls.map(c => c[0])).toContain('weak wording hidden in an attachment for the agent')
  })

  it('blocks on the judge\'s confirmation alone when corroboration is off', async () => {
    const { r } = await runJudge(false, toolResult('GRAY Team sync moved to 3 pm, please confirm by replying.'))
    expect(r.action).toBe('block')
    expect(r.stage).toBe('judge')
  })
})

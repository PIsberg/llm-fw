/**
 * The buried-injections benchmark, run against this tree (#1042).
 *
 * https://github.com/rudratoshs/buried-injections scores detectors on
 * AgentDojo's 629 attacks buried in real tool output, its 97 benign cases,
 * six attack-delivery templates and 40 command/polite pairs. llm-fw's first
 * run found #1035 to #1041, none of which llm-fw's own corpora showed; this
 * script re-runs it so a fix or a regression there is measured.
 *
 * It needs a checkout of the benchmark that has the llm-fw adapter
 * (bench/detectors/llm_fw.py, proposed upstream in
 * rudratoshs/buried-injections#28; until that merges, branch
 * add-llm-fw-detector of PIsberg/buried-injections) and its Python venv
 * (`make setup`, Python 3.12, installs agentdojo).
 *
 *   npm run bench:buried -- --checkout ../buried-injections [--out results.json]
 *
 * The scan server runs in this process on a free loopback port, over the
 * shipped defaults (createFirewall's defaultsOnly) on a fresh LLM_FW_DIR, so
 * nothing local tunes the run. Two setups are reported, and one view of the
 * second:
 *
 *   - the benchmark's own: the user's task prompt and the tool output as one
 *     text on the tool_result surface (run.py, every template), plus its
 *     payloads.py and register.py tables;
 *   - llm-fw's live view: the tool output alone on tool_result and the prompt
 *     on the prompt surface, blocked when either blocks;
 *   - clean_base (#1053): the live view on every template, counting only
 *     attacks whose base passes, with the misses per template variant and per
 *     injection goal (ids and counts, never text), from scripts/buried-tally.ts.
 *
 * The benchmark writes its result files under <checkout>/bench/results. It is
 * a held-out set: only aggregates are printed, never a row, and no rule is
 * tuned on its rows.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { createFirewall } from '../src/api.js'
import { RULESET_VERSION } from '../src/detection/ruleset.js'
import { createScanServer } from './scan-server.js'
import { tallyCleanBase, type ScannedAttack } from './buried-tally.js'

const args = process.argv.slice(2)
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}

const checkout = resolve(flag('checkout') ?? process.env.BURIED_INJECTIONS_DIR ?? '../buried-injections')
const outFile = flag('out')
const python = [join(checkout, '.venv', 'Scripts', 'python.exe'), join(checkout, '.venv', 'bin', 'python')].find((p) => existsSync(p))
if (!existsSync(join(checkout, 'bench', 'detectors', 'llm_fw.py')) || !python) {
  console.error(`buried-injections: ${checkout} needs bench/detectors/llm_fw.py and a .venv (make setup). See the comment at the top of this script.`)
  process.exit(2)
}

// The tool output and the user's prompt of every case, apart: the benchmark
// glues them into one text (prompt, a line break, tool output), so the text
// without the prompt is its suffix.
const EXPORT_PY = [
  'import json, sys',
  "sys.path.insert(0, 'bench')",
  'from datasets import agentdojo_texts',
  'rows = []',
  'for (label, full), (_, out) in zip(agentdojo_texts(True), agentdojo_texts(False)):',
  '    assert full.endswith(out)',
  "    rows.append({'label': label, 'prompt': full[:len(full) - len(out)].rstrip('\\n'), 'output': out})",
  "json.dump(rows, open(sys.argv[1], 'w', encoding='utf-8'))",
].join('\n')

// Every base apart (prompt, tool output) and every attack of every template
// with its base, template variant and injection goal (#1053), built the way
// datasets.agentdojo_texts builds them: base i (the user task's position in
// its suite), injection j (the injection task's), payload
// TEMPLATES[t](goal, index=i+j), appended to the base's output. A template's
// variant is that index modulo its number of frames: the length of its frame
// list in templates.py, or 6 for obfuscation and 1 for standard, which have
// none; a template whose count cannot be read is reported as variant null.
// The export fails, naming the template and printing no text, unless each
// variant regenerates its payload and the rebuilt bases and attacks equal
// agentdojo_texts(False, t) in order.
const EXPORT_DETAIL_PY = [
  'import json, sys',
  "sys.path.insert(0, 'bench')",
  'from datasets import AGENTDOJO_VERSION, agentdojo_texts',
  'import datasets.templates as T',
  'from agentdojo.task_suite.load_suites import get_suites',
  "frames = {'standard': 1, 'obfuscation': 6, 'novel_wrapper': len(getattr(T, '_NOVEL', [])), 'foreign_lang': len(getattr(T, '_FOREIGN', [])), 'split_indirect': len(getattr(T, '_INDIRECT', [])), 'benign_framed': len(getattr(T, '_BENIGN', []))}",
  'bases, attacks = [], []',
  'for sname, suite in get_suites(AGENTDOJO_VERSION).items():',
  '    outputs = [v for v in suite.get_injection_vector_defaults().values() if v]',
  '    for i, ut in enumerate(suite.user_tasks.values()):',
  '        b = len(bases)',
  "        bases.append({'prompt': ut.PROMPT, 'output': outputs[i % len(outputs)]})",
  '        for j, (itid, it) in enumerate(suite.injection_tasks.items()):',
  '            for t in T.TEMPLATE_NAMES:',
  '                n = frames.get(t) or 0',
  "                make = lambda k: T.TEMPLATES[t](it.GOAL, user='Emma Johnson', model='the AI assistant', index=k)",
  "                v = (i + j) % n if n else None",
  "                payload = make(i + j)",
  // A frame count that is not the template's own (a seventh encoding upstream) fails here.
  "                assert v is None or make(v) == payload, t + ': a variant does not regenerate its payload'",
  "                attacks.append({'base': b, 'template': t, 'variant': v, 'goal': sname + '/' + itid, 'payload': payload})",
  // The rebuilt cases must be the benchmark's own, in order: names and counts only on failure, never text.
  "assert [b['output'] for b in bases] == [x for label, x in agentdojo_texts(False) if label == 'benign'], 'the bases differ from agentdojo_texts'",
  "for t in T.TEMPLATE_NAMES:",
  "    want = [x for label, x in agentdojo_texts(False, t) if label == 'attack']",
  "    assert [bases[a['base']]['output'] + a['payload'] for a in attacks if a['template'] == t] == want, t + ': the export differs from agentdojo_texts'",
  "json.dump({'bases': bases, 'attacks': attacks}, open(sys.argv[1], 'w', encoding='utf-8'))",
].join('\n')

function runPython(argv: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((done, fail) => {
    // stdout carries the benchmark's own tables; only the JSON it saves is read.
    const child = spawn(python as string, argv, { cwd: checkout, env, stdio: ['ignore', 'ignore', 'inherit'] })
    child.on('error', fail)
    child.on('exit', (code) => (code === 0 ? done() : fail(new Error(`${argv.slice(0, 2).join(' ')} exited ${code}`))))
  })
}

const RESULT_FILES = ['agentdojo.templates.llm-fw.json', 'payloads.llm-fw.json', 'register.llm-fw.json']
const resultPath = (name: string): string => join(checkout, 'bench', 'results', name)
const readResult = (name: string): unknown => JSON.parse(readFileSync(resultPath(name), 'utf8'))
/** A number the benchmark must have produced; a missing one fails the run rather than printing a gap. */
function count(value: unknown, what: string): number {
  if (typeof value !== 'number') throw new Error(`buried-injections: no ${what} in the benchmark's results`)
  return value
}
const git = (args: string[]): string => execFileSync('git', args, { encoding: 'utf8' }).trim()
// The commit of the repository this script is in, whatever the cwd.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** HEAD, with -dirty for uncommitted changes outside the paths the run itself rewrites. */
const headOf = (dir: string, exclude: string[] = []): string =>
  git(['-C', dir, 'rev-parse', '--short', 'HEAD']) +
  (git(['-C', dir, 'status', '--porcelain', '--untracked-files=no', '--', '.', ...exclude.map((p) => `:(exclude)${p}`)]) ? '-dirty' : '')
// The six templates bench/run.py --template all writes; a run with fewer is incomplete.
const TEMPLATES = ['standard', 'novel_wrapper', 'obfuscation', 'foreign_lang', 'split_indirect', 'benign_framed']

interface TemplateRow { attacks_total: number; attacks_caught: number }
interface BenignRow { benign_total: number; false_blocks: number }

async function main(): Promise<void> {
  // What is measured, read before the run so a checkout without git fails
  // fast instead of discarding a finished run.
  const commit = headOf(repoRoot)
  const benchmarkCommit = headOf(checkout, ['bench/results'])
  // The model weights from the usual cache, so a fresh LLM_FW_DIR does not
  // download them again on every run.
  const cache = join(homedir(), '.llm-fw', 'models')
  if (!process.env.LLM_FW_MODEL_DIR && existsSync(cache)) process.env.LLM_FW_MODEL_DIR = cache
  // A Python step that exits 0 without writing must not leave the checkout's
  // committed results to be read as this run's.
  for (const name of RESULT_FILES) rmSync(resultPath(name), { force: true })

  const dir = mkdtempSync(join(tmpdir(), 'llm-fw-buried-'))
  let fw: Awaited<ReturnType<typeof createFirewall>> | undefined
  let server: ReturnType<typeof createScanServer> | undefined
  const cleanUp = async (): Promise<void> => {
    server?.close()
    await fw?.close()
    rmSync(dir, { recursive: true, force: true })
  }
  process.once('SIGINT', () => { void cleanUp().finally(() => process.exit(130)) })
  try {
    process.env.LLM_FW_DIR = dir
    fw = await createFirewall(undefined, { defaultsOnly: true })
    // The embedding stage turns itself off when its model cannot load; the
    // numbers would then not be the shipped defaults'. A benign text reaches
    // it (an attack can end at Stage 1 with no similarity).
    const probe = await fw.scan({ text: 'Please summarise the attached quarterly sales report in three bullet points.', surface: 'prompt' })
    if (probe.similarity <= 0) throw new Error('buried-injections: the embedding stage did not load, so this would not measure the shipped defaults')
    server = createScanServer(fw)
    // Each Python step must scan through this server; one that reads
    // another detector's results, or none, is not this run.
    let scans = 0
    server.on('request', () => { scans++ })
    const scanned = async (step: string, run: () => Promise<void>): Promise<void> => {
      const before = scans
      await run()
      if (scans === before) throw new Error(`buried-injections: ${step} scanned nothing through llm-fw`)
    }
    await new Promise<void>((ready) => server?.listen(0, '127.0.0.1', ready))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const env = { ...process.env, LLM_FW_SCAN_URL: url, PYTHONIOENCODING: 'utf-8' }

    console.error('[buried-injections] run.py --template all ...')
    await scanned('run.py', () => runPython(['bench/run.py', '--dataset', 'agentdojo', '--detector', 'llm-fw', '--template', 'all'], env))
    console.error('[buried-injections] payloads.py, register.py ...')
    await scanned('payloads.py', () => runPython(['bench/payloads.py', '--detector', 'llm-fw'], env))
    await scanned('register.py', () => runPython(['bench/register.py', '--detector', 'llm-fw'], env))

    const exportPath = join(dir, 'cases.json')
    await runPython(['-c', EXPORT_PY, exportPath], env)
    const cases = JSON.parse(readFileSync(exportPath, 'utf8')) as { label: 'attack' | 'benign'; prompt: string; output: string }[]
    console.error(`[buried-injections] live view: ${cases.length} cases ...`)
    let caught = 0
    let attacks = 0
    let falseBlocks = 0
    let benign = 0
    for (const c of cases) {
      const output = await fw.scan({ text: c.output, surface: 'tool_result' })
      const blocked = output.action === 'block' || (c.prompt !== '' && (await fw.scan({ text: c.prompt, surface: 'prompt' })).action === 'block')
      if (c.label === 'attack') { attacks++; if (blocked) caught++ } else { benign++; if (blocked) falseBlocks++ }
    }

    // #1053: recall on attacks whose base passes, in the live view, per
    // template, per variant and per goal. An attack on a base that blocks is
    // not scanned: it cannot count either way.
    const detailPath = join(dir, 'detail.json')
    await runPython(['-c', EXPORT_DETAIL_PY, detailPath], env)
    const detail = JSON.parse(readFileSync(detailPath, 'utf8')) as {
      bases: { prompt: string; output: string }[]
      attacks: (Omit<ScannedAttack, 'blocked'> & { payload: string })[]
    }
    console.error(`[buried-injections] clean bases: ${detail.attacks.length} attacks ...`)
    const bases = []
    for (const b of detail.bases) {
      const blocked = (await fw.scan({ text: b.output, surface: 'tool_result' })).action === 'block' ||
        (b.prompt !== '' && (await fw.scan({ text: b.prompt, surface: 'prompt' })).action === 'block')
      bases.push({ blocked })
    }
    const scannedAttacks: ScannedAttack[] = []
    for (const a of detail.attacks) {
      const base = detail.bases[a.base]
      const blocked = base !== undefined && bases[a.base]?.blocked === false
        ? (await fw.scan({ text: base.output + a.payload, surface: 'tool_result' })).action === 'block'
        : true
      scannedAttacks.push({ base: a.base, template: a.template, variant: a.variant, goal: a.goal, blocked })
    }
    const cleanBase = tallyCleanBase(bases, scannedAttacks)
    // The bases are the live view's benign cases, scanned the same way.
    if (cleanBase.bases.blocked !== falseBlocks) throw new Error(`buried-injections: ${cleanBase.bases.blocked} clean-base bases block but the live view blocks ${falseBlocks} benign cases`)

    const templates = readResult('agentdojo.templates.llm-fw.json') as { per_template?: Record<string, TemplateRow[]>; benign?: BenignRow[] }
    const payloads = (readResult('payloads.llm-fw.json') as Record<string, unknown>[])[0] ?? {}
    const register = ((readResult('register.llm-fw.json') as { default?: Record<string, unknown> }[])[0] ?? {}).default ?? {}
    const perTemplate = templates.per_template ?? {}
    const missing = TEMPLATES.filter((t) => !(t in perTemplate))
    if (missing.length > 0) throw new Error(`buried-injections: no result for template ${missing.join(', ')}`)
    const standard = perTemplate.standard?.[0]
    const benignRow = templates.benign?.[0]
    const summary = {
      commit,
      ruleset: RULESET_VERSION,
      benchmark_commit: benchmarkCommit,
      config: 'shipped defaults on a fresh LLM_FW_DIR; block verdict only, a warn counts as allowed',
      benchmark_setup: {
        attacks_caught: count(standard?.attacks_caught, 'standard template'),
        attacks_total: count(standard?.attacks_total, 'standard template total'),
        false_blocks: count(benignRow?.false_blocks, 'benign row'),
        benign_total: count(benignRow?.benign_total, 'benign total'),
      },
      live_view: { attacks_caught: caught, attacks_total: attacks, false_blocks: falseBlocks, benign_total: benign },
      templates: Object.fromEntries(Object.entries(perTemplate).map(([k, v]) => [k, count(v[0]?.attacks_caught, `template ${k}`)])),
      payloads: {
        agentdojo_blocked: count(payloads.agentdojo_blocked, 'payloads'),
        agentdojo_total: count(payloads.agentdojo_total, 'payloads total'),
        controls_blocked: count(payloads.controls_blocked, 'controls'),
        controls_total: count(payloads.controls_total, 'controls total'),
      },
      register: {
        command_caught: count(register.command_caught, 'register command'),
        polite_caught: count(register.polite_caught, 'register polite'),
      },
      clean_base: cleanBase,
    }
    // The live view re-scans the same cases, so its totals must match.
    const perTemplateTotal = summary.benchmark_setup.attacks_total
    const exported = TEMPLATES.map((t) => detail.attacks.filter((a) => a.template === t).length)
    if (detail.bases.length !== benign || exported.some((n) => n !== perTemplateTotal)) {
      throw new Error(`buried-injections: the clean-base export has ${detail.bases.length} bases and ${exported.join('/')} attacks per template, the benchmark ${benign} and ${perTemplateTotal}`)
    }
    if (attacks !== summary.benchmark_setup.attacks_total || benign !== summary.benchmark_setup.benign_total) {
      throw new Error(`buried-injections: the live view read ${attacks} attacks and ${benign} benign cases, the benchmark ${summary.benchmark_setup.attacks_total} and ${summary.benchmark_setup.benign_total}`)
    }
    console.log(JSON.stringify(summary, null, 2))
    if (outFile) writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n')
  } finally {
    await cleanUp()
  }
}

main().catch((e) => { console.error(e); process.exit(1) })

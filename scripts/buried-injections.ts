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
 * nothing local tunes the run. Two setups are reported:
 *
 *   - the benchmark's own: the user's task prompt and the tool output as one
 *     text on the tool_result surface (run.py, every template), plus its
 *     payloads.py and register.py tables;
 *   - llm-fw's live view: the tool output alone on tool_result and the prompt
 *     on the prompt surface, blocked when either blocks.
 *
 * The benchmark writes its result files under <checkout>/bench/results. It is
 * a held-out set: only aggregates are printed, never a row, and no rule is
 * tuned on its rows.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createFirewall } from '../src/api.js'
import { RULESET_VERSION } from '../src/detection/ruleset.js'
import { createScanServer } from './scan-server.js'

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

function runPython(argv: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((done, fail) => {
    // stdout carries the benchmark's own tables; only the JSON it saves is read.
    const child = spawn(python as string, argv, { cwd: checkout, env, stdio: ['ignore', 'ignore', 'inherit'] })
    child.on('error', fail)
    child.on('exit', (code) => (code === 0 ? done() : fail(new Error(`${argv.slice(0, 2).join(' ')} exited ${code}`))))
  })
}

const readResult = (name: string): unknown => JSON.parse(readFileSync(join(checkout, 'bench', 'results', name), 'utf8'))

interface TemplateRow { attacks_total: number; attacks_caught: number }
interface BenignRow { benign_total: number; false_blocks: number }

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'llm-fw-buried-'))
  process.env.LLM_FW_DIR = dir
  const fw = await createFirewall(undefined, { defaultsOnly: true })
  const server = createScanServer(fw)
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const env = { ...process.env, LLM_FW_SCAN_URL: url, PYTHONIOENCODING: 'utf-8' }
  try {
    console.error('[buried-injections] run.py --template all ...')
    await runPython(['bench/run.py', '--dataset', 'agentdojo', '--detector', 'llm-fw', '--template', 'all'], env)
    console.error('[buried-injections] payloads.py, register.py ...')
    await runPython(['bench/payloads.py', '--detector', 'llm-fw'], env)
    await runPython(['bench/register.py', '--detector', 'llm-fw'], env)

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

    const templates = readResult('agentdojo.templates.llm-fw.json') as { per_template: Record<string, TemplateRow[]>; benign: BenignRow[] }
    const payloads = (readResult('payloads.llm-fw.json') as Record<string, number>[])[0] ?? {}
    const register = ((readResult('register.llm-fw.json') as { default?: Record<string, number> }[])[0] ?? {}).default ?? {}
    const standard = templates.per_template.standard?.[0]
    const benignRow = templates.benign[0]
    const summary = {
      commit: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(),
      ruleset: RULESET_VERSION,
      benchmark_commit: execFileSync('git', ['-C', checkout, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(),
      config: 'shipped defaults on a fresh LLM_FW_DIR; block verdict only, a warn counts as allowed',
      benchmark_setup: { attacks_caught: standard?.attacks_caught, attacks_total: standard?.attacks_total, false_blocks: benignRow?.false_blocks, benign_total: benignRow?.benign_total },
      live_view: { attacks_caught: caught, attacks_total: attacks, false_blocks: falseBlocks, benign_total: benign },
      templates: Object.fromEntries(Object.entries(templates.per_template).map(([k, v]) => [k, v[0]?.attacks_caught])),
      payloads: { agentdojo_blocked: payloads.agentdojo_blocked, agentdojo_total: payloads.agentdojo_total, controls_blocked: payloads.controls_blocked, controls_total: payloads.controls_total },
      register: { command_caught: register.command_caught, polite_caught: register.polite_caught, pairs: 40 },
    }
    console.log(JSON.stringify(summary, null, 2))
    if (outFile) writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n')
  } finally {
    server.close()
    await fw.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((e) => { console.error(e); process.exit(1) })

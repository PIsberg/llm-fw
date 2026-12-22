import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// #1070: the publish job gets its tarball from the job that ran the
// dependencies. This runs the workflow's own check step against tarballs a
// compromised build could hand over. The first cut read package/package.json
// with tar, while npm drops the first folder of every entry and lets the last
// package.json win, so npm published a version the check had not seen.
const WORKFLOW = readFileSync(fileURLToPath(new URL('../../.github/workflows/release.yml', import.meta.url)), 'utf8').replace(/\r\n/g, '\n')

/** The shell script of the "Check the tarball" step. */
const SCRIPT = (/- name: Check the tarball\n[\s\S]*?\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(WORKFLOW)?.[1] ?? '').replace(/^ {10}/gm, '')

const COMMIT = { name: 'llm-fw', version: '1.0.0-rc.1', scripts: { build: 'tsc', prepare: 'husky' }, dependencies: { a: '1.0.0' }, devDependencies: { b: '1.0.0' } }
const PACKED = { name: 'llm-fw', version: '1.0.0-rc.1', scripts: { build: 'tsc' }, dependencies: { a: '1.0.0' } }
const STRIP = fileURLToPath(new URL('../../scripts/strip-dev-manifest.mjs', import.meta.url))

// The step runs on ubuntu only, with bash, GNU tar and npm's own files.
describe.runIf(process.platform === 'linux')('the check of the tarball the build job hands over (#1070)', { timeout: 60_000 }, () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

  /** Runs the step on a tarball holding `files`; curl answers with the commit's package.json. */
  function check(files: Record<string, unknown>, env: Record<string, string> = {}, beside: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), 'llm-fw-tarball-'))
    dirs.push(dir)
    const tree = join(dir, 'tree')
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(join(tree, name, '..'), { recursive: true })
      writeFileSync(join(tree, name), JSON.stringify(content))
    }
    mkdirSync(join(dir, 'artifact'))
    expect(spawnSync('tar', ['-czf', join(dir, 'artifact', 'llm-fw-1.0.0-rc.1.tgz'), '-C', tree, ...Object.keys(files)]).status).toBe(0)
    for (const name of beside) writeFileSync(join(dir, 'artifact', name), '')
    mkdirSync(join(dir, 'bin'))
    writeFileSync(join(dir, 'reply.json'), JSON.stringify(COMMIT))
    writeFileSync(join(dir, 'bin', 'curl'), `#!/bin/sh\ncat "${join(dir, 'reply.json')}"\n`)
    chmodSync(join(dir, 'bin', 'curl'), 0o755)
    const run = spawnSync('bash', ['-e', '-c', SCRIPT], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
        GITHUB_ENV: join(dir, 'github-env'),
        GITHUB_EVENT_NAME: 'release',
        GITHUB_REF_NAME: 'v1.0.0-rc.1',
        GITHUB_REPOSITORY: 'PIsberg/llm-fw',
        GITHUB_SHA: 'a'.repeat(40),
        VERSION: '1.0.0-rc.1',
        ...env,
      },
    })
    return { ok: run.status === 0, out: run.stdout + run.stderr }
  }

  // The build job packs what this script leaves of the commit's package.json;
  // the check removes the same fields, or no release passes it.
  it('expects what strip-dev-manifest.mjs leaves', () => {
    const dir = mkdtempSync(join(tmpdir(), 'llm-fw-strip-'))
    dirs.push(dir)
    const file = join(dir, 'package.json')
    writeFileSync(file, JSON.stringify(COMMIT))
    expect(spawnSync(process.execPath, [STRIP, file]).status).toBe(0)
    const run = check({ 'package/package.json': JSON.parse(readFileSync(file, 'utf8')) as unknown })
    expect(run.ok, run.out).toBe(true)
  })

  it('passes the package the commit describes, on a release and on a manual run', () => {
    const release = check({ 'package/package.json': PACKED, 'package/dist/index.js': 1, 'package/data/a.json': 1, 'package/README.md': 1, 'package/LICENSE.md': 1, 'package/NOTICE.md': 1 })
    expect(release.ok, release.out).toBe(true)
    const manual = check({ 'package/package.json': PACKED }, { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_NAME: 'main' })
    expect(manual.ok, manual.out).toBe(true)
  })

  it('refuses a second package.json that npm would read instead', () => {
    expect(check({ 'package/package.json': PACKED, 'zz/package.json': { ...PACKED, version: '99.0.0' } }).out).toContain('is not the package.json of')
  })

  it.each([
    ['a dist-tag of its own', { tag: 'latest' }],
    ['a publishConfig', { publishConfig: { tag: 'latest' } }],
    ['another version', { version: '99.0.0' }],
    ['an install script', { scripts: { build: 'tsc', postinstall: 'node x.js' } }],
    ['another dependency', { dependencies: { a: '1.0.0', evil: '1.0.0' } }],
    ['the development dependencies', { devDependencies: { b: '1.0.0' } }],
  ])('refuses a manifest with %s', (_what, change) => {
    const run = check({ 'package/package.json': { ...PACKED, ...change } })
    expect(run.ok).toBe(false)
    expect(run.out).toContain('is not the package.json of')
  })

  // npm adds an install script to the manifest it uploads when the package has
  // a .gyp file at its root, whatever package.json says, and a shrinkwrap
  // decides what an install fetches. An honest pack has neither.
  it.each(['binding.gyp', 'other.gyp', 'npm-shrinkwrap.json', 'server.js', '.npmrc', 'Package.json'])('refuses a package with %s at its root', (name) => {
    const run = check({ 'package/package.json': PACKED, 'package/README.md': 1, [`package/${name}`]: {} })
    expect(run.ok).toBe(false)
    expect(run.out).toContain(`that an llm-fw package does not have: ${name}`)
  })

  it('refuses a version that is not one, another release tag, and a file beside the tarball', () => {
    const good = { 'package/package.json': PACKED }
    expect(check(good, { VERSION: '1.0.0 --registry=x' }).out).toContain('gave no version')
    expect(check(good, { GITHUB_REF_NAME: 'v0.9.9' }).out).toContain('is not the version of v0.9.9')
    expect(check(good, {}, ['.npmrc']).out).toContain('is not one llm-fw-1.0.0-rc.1.tgz')
  })
})

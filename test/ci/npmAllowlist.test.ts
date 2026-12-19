import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// A lockfile diff of a few thousand lines hides one new package name. The
// allowlist (.github/npm-allowlist.json) makes that name its own reviewed line:
// scripts/npm-allowlist.mjs refuses a lockfile that holds a package nobody
// approved, and CI runs it BEFORE npm ci, so nothing is downloaded either.
const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SCRIPT = join(ROOT, 'scripts', 'npm-allowlist.mjs')
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8').replace(/\r\n/g, '\n')

interface LockEntry {
  version: string
  resolved?: string
  integrity?: string
  license?: string
  name?: string
  dev?: boolean
  link?: boolean
}

const entry = (name: string, extra: Partial<LockEntry> = {}): LockEntry => ({
  version: '1.0.0',
  resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-1.0.0.tgz`,
  integrity: 'sha512-AAAA',
  license: 'MIT',
  ...extra,
})

const LOCK: Record<string, LockEntry> = {
  'node_modules/runs': entry('runs'),
  'node_modules/@scope/builds': entry('@scope/builds', { dev: true, license: 'ISC' }),
}

function run(dir: string, ...args: string[]): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args, dir], { encoding: 'utf8' })
  return { code: r.status, out: r.stdout + r.stderr }
}

/** A project whose allowlist approves LOCK, then whose lockfile becomes `packages`. */
function project(packages: Record<string, LockEntry>): string {
  const dir = mkdtempSync(join(tmpdir(), 'llm-fw-allowlist-'))
  mkdirSync(join(dir, '.github'))
  const lock = (p: Record<string, LockEntry>): void =>
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...p } }))
  lock(LOCK)
  expect(run(dir, '--write').code).toBe(0)
  lock(packages)
  return dir
}

describe('npm allowlist', () => {
  it('approves exactly what this repository has in its lockfile', () => {
    const r = run(ROOT)
    expect(r.out).toContain('approved')
    expect(r.code).toBe(0)
  })

  it('passes a lockfile that only moved a version', () => {
    const moved = entry('runs', { version: '1.0.1', resolved: 'https://registry.npmjs.org/runs/-/runs-1.0.1.tgz' })
    expect(run(project({ ...LOCK, 'node_modules/runs': moved })).code).toBe(0)
  })

  it.each<[string, Record<string, LockEntry>, RegExp]>([
    ['a package nobody approved', { ...LOCK, 'node_modules/runs/node_modules/rnus': entry('rnus') }, /rnus.*not approved/],
    ['a development package that now reaches users', { ...LOCK, 'node_modules/@scope/builds': entry('@scope/builds', { license: 'ISC' }) }, /@scope\/builds.*runtime/],
    ['a tarball from another host', { ...LOCK, 'node_modules/runs': entry('runs', { resolved: 'https://evil.example/runs/-/runs-1.0.0.tgz' }) }, /runs.*evil\.example/],
    ['a tarball of another package under an approved name', { ...LOCK, 'node_modules/runs': entry('runs', { resolved: 'https://registry.npmjs.org/rnus/-/rnus-1.0.0.tgz' }) }, /runs.*rnus/],
    // As a string this is the URL the version asks for; fetched, it is evil's tarball.
    ['a version that climbs to another package', { ...LOCK, 'node_modules/runs': entry('runs', { version: '1.0.0/../../../evil/-/evil-1.0.0', resolved: 'https://registry.npmjs.org/runs/-/runs-1.0.0/../../../evil/-/evil-1.0.0.tgz' }) }, /runs.*version/],
    ['a git dependency', { ...LOCK, 'node_modules/runs': entry('runs', { resolved: 'git+ssh://git@github.com/x/runs.git#abc' }) }, /runs.*git\+ssh/],
    ['an alias to an unapproved package', { ...LOCK, 'node_modules/runs': entry('rnus', { name: 'rnus' }) }, /rnus.*not approved/],
    ['an entry with no integrity hash', { ...LOCK, 'node_modules/runs': entry('runs', { integrity: undefined }) }, /runs.*integrity/],
    ['an entry with only a sha1 hash', { ...LOCK, 'node_modules/runs': entry('runs', { integrity: 'sha1-AAAA' }) }, /runs.*integrity/],
    ['a licence nobody approved', { ...LOCK, 'node_modules/runs': entry('runs', { license: 'AGPL-3.0-only' }) }, /runs.*AGPL-3\.0-only/],
    ['a licence approved only for development, at runtime', { ...LOCK, 'node_modules/runs': entry('runs', { license: 'ISC' }) }, /runs.*ISC/],
    ['an approval whose package is gone', { 'node_modules/runs': LOCK['node_modules/runs']! }, /@scope\/builds.*no longer/],
  ])('refuses %s', (_what, packages, message) => {
    const r = run(project(packages))
    expect(r.out).toMatch(message)
    expect(r.code).toBe(1)
  })
})

describe('the Client Tags check and the release delay', () => {
  it('downloads the newest Claude Code build from outside the repository, where .npmrc does not apply', () => {
    // Inside it, min-release-age picks a build a week old and the check stays
    // green on tags the newest release no longer has.
    const step = read('.github/workflows/client-tags.yml').split(/\n(?=\s*- name:)/).find((s) => s.includes('npm pack @anthropic-ai/'))
    expect(step).toMatch(/cd "\$RUNNER_TEMP"\n\s+npm pack @anthropic-ai\/claude-code-linux-x64@latest/)
  })
})

describe('npm supply-chain settings', () => {
  const workflows = readdirSync(join(ROOT, '.github/workflows')).filter((f) => f.endsWith('.yml'))
  const commands = (text: string): string[] =>
    text.split('\n').filter((l) => !/^\s*#/.test(l) && /\bnpm ci\b/.test(l))

  it('runs no dependency install script in any workflow or image stage', () => {
    // npm 10 (Node 22) does not read allowScripts, so the flag is what stops
    // them there, in the job that can mint a publish token included.
    const installs = [...workflows.map((f) => `.github/workflows/${f}`), 'Dockerfile'].flatMap((f) => commands(read(f)))
    expect(installs.length).toBeGreaterThan(8)
    expect(installs.filter((l) => !l.includes('--ignore-scripts'))).toEqual([])
  })

  it.each(['ci.yml', 'release.yml'])('%s checks the allowlist before it installs anything', (f) => {
    const text = read(`.github/workflows/${f}`)
    const check = text.indexOf('run: node scripts/npm-allowlist.mjs')
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(text.indexOf('run: npm ci'))
  })

  it.each(['ci.yml', 'release.yml'])('%s verifies registry signatures', (f) => {
    expect(read(`.github/workflows/${f}`)).toContain('run: npm audit signatures')
  })

  it('reviews development dependencies for advisories too, not only runtime ones', () => {
    expect(read('.github/workflows/dependency-review.yml')).toMatch(/fail-on-scopes: runtime, development, unknown/)
  })

  it('holds back fresh releases and refuses git and unreviewed-script installs', () => {
    const npmrc = read('.npmrc').split('\n')
    for (const line of ['min-release-age=7', 'allow-git=none', 'strict-allow-scripts=true']) {
      expect(npmrc).toContain(line)
    }
    // npm 11.21.3, which Node 26 bundles, then refuses registry tarballs too in
    // `npm pack <name>` (EALLOWREMOTE, PR #1072). The allowlist refuses a URL
    // dependency, and npm 12 does by default.
    expect(npmrc.some((l) => l.startsWith('allow-remote'))).toBe(false)
    // The same delay Dependabot applies.
    expect(read('.github/dependabot.yml')).toMatch(/default-days: 7/)
  })
})

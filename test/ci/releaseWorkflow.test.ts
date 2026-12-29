import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The v0.7.0 publish failed with `404 Not Found - PUT https://registry.npmjs.org/llm-fw`:
// the workflow authenticated with an NPM_TOKEN secret older than the 90-day cap
// on granular publish tokens. Publishing now uses npm Trusted Publishing (OIDC).
// That only works when the npm CLI is new enough (11.5.1+, and Node 22 bundles
// npm 10, which silently falls back to token auth) and the job may mint an OIDC
// token. These tests pin both, and that no stored token comes back.
//
// Asserted against the workflow text rather than a YAML parse, as in
// nightlyWorkflow.test.ts: the repo has no YAML dependency.
const WORKFLOW = readFileSync(
  fileURLToPath(new URL('../../.github/workflows/release.yml', import.meta.url)),
  'utf8',
).replace(/\r\n/g, '\n')

/** The `- name:` step block that contains `needle`. */
function stepWith(needle: string): string | undefined {
  return WORKFLOW.split(/\n(?=\s*- name:)/).find(s => s.includes(needle))
}

/** The text of one job, from its key to the next top-level job key, without comments. */
function job(name: string): string {
  const start = WORKFLOW.search(new RegExp(`^  ${name}:\\s*$`, 'm'))
  if (start === -1) return ''
  const rest = WORKFLOW.slice(start + 1)
  const next = rest.search(/^ {2}[a-z][\w-]*:\s*$/m)
  const text = next === -1 ? WORKFLOW.slice(start) : WORKFLOW.slice(start, start + 1 + next)
  return text.split(/\r?\n/).filter(line => !line.trim().startsWith('#')).join('\n')
}

/** True when `version` (x.y.z) is at least `min` (x.y.z). */
function atLeast(version: string, min: string): boolean {
  const a = version.split('.').map(Number)
  const b = min.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return true
}

describe('release workflow — npm Trusted Publishing', () => {
  it('lets the publish job mint an OIDC token, and no other job', () => {
    expect(job('publish')).toMatch(/^\s*id-token:\s*write\b/m)
    expect(WORKFLOW.match(/^\s*id-token:\s*write\b/gm)).toHaveLength(1)
  })

  it('installs a pinned npm that supports Trusted Publishing before publishing', () => {
    const install = /npm install -g npm@(\d+\.\d+\.\d+)\b/.exec(WORKFLOW)
    // An exact pin: a floating `npm@latest` would let a new major change the
    // publish path on release day with nobody having reviewed it.
    expect(install).not.toBeNull()
    expect(atLeast(install![1], '11.5.1')).toBe(true)

    const publish = WORKFLOW.indexOf('npm publish')
    expect(publish).toBeGreaterThan(-1)
    expect(install!.index).toBeLessThan(publish)
  })

  it('passes no stored npm token to the publish step', () => {
    // npm prefers OIDC when it can get it, but a token here is a credential
    // that expires and fails the release with a misleading 404.
    expect(stepWith('npm publish')).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN/)
    expect(WORKFLOW).not.toMatch(/secrets\.NPM_TOKEN/)
  })
})

// #1070: one job installed the development dependencies, ran the build and the
// tests, and could mint the npm token, so a compromised one of them could
// publish, or send the token anywhere. The publish job now runs none of this
// repository's code or dependencies, and reaches only the hosts it needs.
describe('release workflow: the job that can publish (#1070)', () => {
  it('runs nothing from this repository or its dependencies', () => {
    const publish = job('publish')
    expect(publish).toMatch(/needs: build/)
    expect(publish).not.toMatch(/actions\/checkout|actions\/cache@|npm ci|npm run|npx |node scripts\//)
    // The only install is npm itself, pinned; no cache another job can write.
    expect(publish.match(/npm (install|i) /g)).toHaveLength(1)
    expect(publish).not.toMatch(/^\s+cache: /m)
    expect(publish).toMatch(/package-manager-cache: false/)
  })

  it('blocks every outbound call that is not to GitHub, npm, Sigstore or a Node download', () => {
    const publish = job('publish')
    expect(publish).toMatch(/egress-policy: block/)
    const list = /allowed-endpoints: >\n((?:\s{12}\S+\n)+)/.exec(publish)?.[1]?.trim().split(/\s+/)
    expect(list?.sort()).toEqual([
      '*.actions.githubusercontent.com:443',
      '*.blob.core.windows.net:443',
      '*.sigstore.dev:443',
      'github.com:443',
      'nodejs.org:443',
      'raw.githubusercontent.com:443',
      'registry.npmjs.org:443',
      'release-assets.githubusercontent.com:443',
    ])
  })

  // The tarball comes from the job that ran the dependencies. An .npmrc beside
  // it would be npm's project config in this one, so it is unpacked in its own
  // folder and must be the one file expected, for the version released.
  it('checks what the build job handed over before anything reads it', () => {
    const publish = job('publish')
    expect(publish).toMatch(/download-artifact@[^\n]*\n\s+with:\n\s+name: npm-tarball\n\s+path: artifact\n/)
    const check = stepWith('name: Check the tarball') ?? ''
    expect(check).toContain('[[ "$VERSION" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]')
    expect(check).toContain('"$GITHUB_REF_NAME" != "v$VERSION"')
    expect(check).toContain('[ "$(ls -A artifact)" = "llm-fw-$VERSION.tgz" ]')
    expect(check).toContain('[ ! -L "$FILE" ]')
    expect(publish.indexOf('name: Check the tarball')).toBeLessThan(publish.indexOf('npm publish "'))
    // It reads the package with the npm that publishes it, so after the pin.
    expect(publish.indexOf('npm install -g npm@')).toBeLessThan(publish.indexOf('name: Check the tarball'))
    // Its name is derived here, not taken from the build job.
    expect(publish).not.toMatch(/outputs\.tarball/)
  })

  it('publishes the tarball the build job packed, on a release or from main only', () => {
    expect(job('build')).toMatch(/npm pack/)
    expect(job('build')).toMatch(/upload-artifact@/)
    expect(job('publish')).toMatch(/download-artifact@/)
    // A run from any other branch is a rehearsal: it proves the host list and
    // stops before npm publish.
    const real = "github.event_name == 'release' || github.ref == 'refs/heads/main'"
    expect(stepWith('npm publish "')).toContain(`if: ${real}\n`)
    expect(stepWith('name: Rehearse')).toContain("if: github.event_name != 'release' && github.ref != 'refs/heads/main'\n")
  })
})

describe('release workflow: what stops a release', () => {
  // The publish job wants v1.2.3. A build that also took 1.2.3 found out after
  // the whole build, with the Release public.
  it('refuses a tag without its v before anything is built', () => {
    const check = stepWith('name: Verify release tag') ?? ''
    expect(check).toContain('[ "$GITHUB_REF_NAME" != "v$PKG_VERSION" ]')
    expect(job('build')).toMatch(/name: Verify release tag[\s\S]*npm ci/)
  })

  // The image job runs beside this one, so a tag npm refuses must not get an
  // image and move its `latest`.
  it('refuses the same tag for the image', () => {
    const image = readFileSync(fileURLToPath(new URL('../../.github/workflows/image.yml', import.meta.url)), 'utf8')
    expect(image).toContain('[ "$GITHUB_REF_NAME" != "v$PKG_VERSION" ]')
    expect(image).not.toContain('GITHUB_REF_NAME#v')
  })

  // The check refuses any other root entry, so a new one in `files` has to be
  // added there, or the release fails after the tag.
  it('lets everything package.json ships through the tarball check', () => {
    const { files } = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')) as { files: string[] }
    const allowed = /grep -vxE '([^']+)'/.exec(stepWith('name: Check the tarball') ?? '')?.[1]?.replaceAll('\\', '').split('|') ?? []
    expect(allowed).toEqual(expect.arrayContaining([...files.map(f => f.split('/')[0]), 'package.json', 'README.md', 'LICENSE.md']))
  })

  // GitHub keeps one waiting run per group and cancels the one before it, so a
  // rehearsal in the release's group could cancel a release that waits.
  it('keeps rehearsals out of the group releases queue in', () => {
    expect(WORKFLOW).toMatch(/group: \$\{\{ \(github\.event_name == 'release' \|\| github\.ref == 'refs\/heads\/main'\) && 'npm-publish' \|\| format\('npm-rehearsal-\{0\}', github\.ref\) \}\}\r?\n/)
  })
})

// npm 11 refuses to publish a prerelease version with no --tag, so a release
// candidate would have failed here with its GitHub Release already public. It
// belongs under `next`: `latest` is what a plain install gets.
describe('release workflow: dist-tag', () => {
  it('publishes a prerelease version under next, and leaves a stable one to npm', () => {
    const step = stepWith('npm publish')
    expect(step).toMatch(/if \[\[ "\$VERSION" == \*-\* \]\]; then\r?\n\s+npm publish "\$FILE" --ignore-scripts --provenance --access public --tag next\r?\n/)
    // No --tag on the stable branch: npm then refuses a version older than the
    // one `latest` names, which an explicit `--tag latest` would switch off.
    expect(step).toMatch(/else\r?\n\s+npm publish "\$FILE" --ignore-scripts --provenance --access public\r?\n\s+fi/)
  })
})

// An SBOM on every release, so a customer can audit what a version ships
// without installing it. Its own job: uploading a release asset needs
// contents: write, and the publish job (which can mint an npm OIDC token)
// must not hold a write token as well.
describe('release workflow: SBOM', () => {
  it('generates a CycloneDX SBOM of the production dependencies from the lockfile', () => {
    expect(job('sbom')).toMatch(/npm sbom --sbom-format cyclonedx --omit dev --package-lock-only/)
  })

  it('attaches it to the release that triggered the run, and only on a release', () => {
    const sbom = job('sbom')
    expect(sbom).toMatch(/gh release upload "\$GITHUB_REF_NAME"/)
    expect(sbom).toMatch(/if: github\.event_name == 'release'/)
    expect(sbom).toMatch(/needs: publish/)
  })

  it('is the only job with write access to the repository', () => {
    expect(job('sbom')).toMatch(/contents: write/)
    expect(job('publish')).not.toMatch(/contents: write/)
    expect(job('publish')).toMatch(/contents: read/)
  })
})

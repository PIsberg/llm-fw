import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The container image is published to GHCR on a release, multi-arch, with
// provenance and an SBOM. Publishing can only happen on a release, so the same
// multi-arch build runs without pushing on every pull request that touches the
// image inputs: a Dockerfile change that breaks arm64 fails there, not on
// release day. Asserted against the workflow text, as the other CI tests are.
//
// Each architecture builds on a runner of that architecture (#1074). arm64 used
// to build under QEMU, whose emulated `npm ci` could die with an illegal
// instruction on Node 26: a release could reach npm while its image did not.
const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const WORKFLOW = '.github/workflows/image.yml'
const read = (path: string): string => readFileSync(`${ROOT}${path}`, 'utf8').replace(/\r\n/g, '\n')

/** One job's text, from its key to the next top-level job key, without comments. */
function job(wf: string, name: string): string {
  const start = wf.search(new RegExp(`^  ${name}:\\s*$`, 'm'))
  if (start === -1) return ''
  const rest = wf.slice(start + 1)
  const next = rest.search(/^ {2}[a-z][\w-]*:\s*$/m)
  const text = next === -1 ? wf.slice(start) : wf.slice(start, start + 1 + next)
  return text.split('\n').filter(line => !line.trim().startsWith('#')).join('\n')
}

/** Each matrix entry's platform and the runner it builds on. */
function runners(jobText: string): Record<string, string> {
  const found = [...jobText.matchAll(/platform: (linux\/\w+)\n\s+(?:arch: \w+\n\s+)?runner: (\S+)/g)]
  return Object.fromEntries(found.map(m => [m[1]!, m[2]!]))
}

const NATIVE = { 'linux/amd64': 'ubuntu-latest', 'linux/arm64': 'ubuntu-24.04-arm' }

describe('container image workflow', () => {
  it('exists', () => {
    expect(existsSync(`${ROOT}${WORKFLOW}`)).toBe(true)
  })

  it('builds both architectures without pushing on pull requests that touch the image', () => {
    const wf = read(WORKFLOW)
    const pr = wf.slice(wf.indexOf('pull_request:'), wf.indexOf('release:'))
    for (const path of ['Dockerfile', 'docker/**', 'package.json', 'package-lock.json']) expect(pr, path).toContain(`'${path}'`)
    const build = job(wf, 'build')
    expect(build).toMatch(/if: github\.event_name == 'pull_request'/)
    expect(runners(build)).toEqual(NATIVE)
    expect(build).toMatch(/push: false/)
  })

  it('builds each architecture on its own hardware, never under emulation (#1074)', () => {
    const wf = read(WORKFLOW)
    expect(wf).not.toMatch(/setup-qemu/)
    for (const name of ['build', 'publish-platform']) {
      const text = job(wf, name)
      expect(runners(text), name).toEqual(NATIVE)
      expect(text, name).toMatch(/runs-on: \$\{\{ matrix\.runner \}\}/)
      // One platform per job: a list here would bring the emulator back.
      expect(text, name).toMatch(/platforms: \$\{\{ matrix\.platform \}\}\n/)
    }
  })

  it('pushes to ghcr.io/pisberg/llm-fw with provenance and an SBOM only on a published release', () => {
    const wf = read(WORKFLOW)
    expect(wf).toMatch(/release:\n\s+types: \[published\]/)
    const platform = job(wf, 'publish-platform')
    expect(platform).toMatch(/if: github\.event_name == 'release'/)
    expect(platform).toMatch(/provenance: mode=max/)
    expect(platform).toMatch(/sbom: true/)
    // Pushed by digest, with no tag: a release whose arm64 half fails must not
    // leave `:latest` naming an amd64-only image.
    expect(platform).toMatch(/outputs: type=image,name=ghcr\.io\/pisberg\/llm-fw,push-by-digest=true,name-canonical=true,push=true/)
    expect(platform).not.toMatch(/^\s+tags:/m)
  })

  it('tags the image only once both architectures are pushed, and checks what it tagged', () => {
    const publish = job(read(WORKFLOW), 'publish')
    expect(publish).toMatch(/needs: publish-platform/)
    expect(publish).toMatch(/if: github\.event_name == 'release'/)
    expect(publish).toMatch(/IMAGE: ghcr\.io\/pisberg\/llm-fw\n/)
    expect(publish).toMatch(/AMD64: \$\{\{ needs\.publish-platform\.outputs\.amd64 \}\}/)
    expect(publish).toMatch(/ARM64: \$\{\{ needs\.publish-platform\.outputs\.arm64 \}\}/)
    // The version is tagged, read back and checked before `latest` moves to it.
    const order = ['create -t "$IMAGE:$VERSION"', 'inspect --raw "$IMAGE:$VERSION"', 'create -t "$IMAGE:latest" "$IMAGE:$VERSION"']
    const at = order.map(step => publish.indexOf(step))
    expect(at.every(i => i > -1), JSON.stringify(at)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    // Nothing else may name `latest`: a second -t in the first command would
    // move it before the check.
    expect(publish.split(':latest').length - 1).toBe(1)
    // What the check asks: both architectures, each with its attestation.
    expect(publish).toContain('.platform.architecture] | sort) == ["amd64", "arm64"]')
    expect(publish).toContain('== "attestation-manifest")] | length) == 2')
  })

  it('hands each platform digest from the build that made it to the join', () => {
    const wf = read(WORKFLOW)
    const platform = job(wf, 'publish-platform')
    for (const arch of ['amd64', 'arm64']) expect(platform).toContain(`\n      ${arch}: \${{ steps.digest.outputs.${arch} }}\n`)
    expect(platform).toMatch(/DIGEST: \$\{\{ steps\.build\.outputs\.digest \}\}/)
    expect(platform).toContain('run: echo "$ARCH=$DIGEST" >> "$GITHUB_OUTPUT"')
    expect(job(wf, 'publish')).toContain('"$IMAGE@$AMD64" "$IMAGE@$ARM64"')
  })

  // `:latest` is what an unpinned pull gets. A release candidate is published
  // to be tried on purpose, on npm under `next` (releaseWorkflow.test.ts).
  it('leaves latest where it is for a prerelease version', () => {
    expect(job(read(WORKFLOW), 'publish')).toMatch(/if \[\[ "\$VERSION" == \*-\* \]\]; then\n[^\n]*\n\s+exit 0\n\s+fi\n\s+docker buildx imagetools create -t "\$IMAGE:latest"/)
  })

  it('gives write access to packages in the publishing jobs only', () => {
    const wf = read(WORKFLOW)
    expect(job(wf, 'publish-platform')).toMatch(/packages: write/)
    expect(job(wf, 'publish')).toMatch(/packages: write/)
    expect(job(wf, 'build')).not.toMatch(/: write/)
    // Nothing above the jobs grants write.
    expect(wf.slice(0, wf.indexOf('jobs:'))).not.toMatch(/: write/)
  })

  it('pins every action to a full commit SHA', () => {
    const uses = [...read(WORKFLOW).matchAll(/uses: ([^\s#]+)/g)].map(m => m[1]!)
    expect(uses.length).toBeGreaterThan(0)
    for (const u of uses) expect(u, u).toMatch(/@[0-9a-f]{40}$/)
  })

  it('is the image the Helm chart installs by default', () => {
    expect(read('deploy/helm/llm-fw/values.yaml')).toMatch(/^\s+repository: ghcr\.io\/pisberg\/llm-fw(\s+#.*)?$/m)
  })
})

import { describe, it, expect, vi } from 'vitest'
import { isNewer, checkForUpdate, shouldCheckForUpdates, startupBanner, UPDATE_COMMAND } from '../../src/cli/updateCheck.js'

// #597: `llm-fw start` says which version runs, and whether a newer one is
// published, with the command to update. The check asks the npm registry and
// must never delay or break startup.
describe('comparing versions', () => {
  it('orders by major, minor and patch numerically', () => {
    expect(isNewer('0.9.3', '0.9.4')).toBe(true)
    expect(isNewer('0.9.3', '0.10.0')).toBe(true)
    expect(isNewer('0.9.3', '1.0.0')).toBe(true)
    expect(isNewer('0.9.3', '0.9.3')).toBe(false)
    expect(isNewer('0.10.0', '0.9.9')).toBe(false)
  })

  it('treats a prerelease as older than its release, and ignores unparseable versions', () => {
    expect(isNewer('1.0.0-rc.1', '1.0.0')).toBe(true)
    expect(isNewer('1.0.0', '1.0.0-rc.1')).toBe(false)
    expect(isNewer('0.9.3', 'latest')).toBe(false)
    expect(isNewer('dev', '0.9.3')).toBe(false)
  })

  // #1077: two candidates of one version compared as equal, so rc.1 never
  // heard of rc.2. The order is semver's: numbers as numbers, a number before
  // a word, a shorter list before a longer one it starts.
  it('orders the prereleases of one version', () => {
    const order = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0-rc.2', '1.0.0-rc.10', '1.0.0']
    for (const [i, a] of order.entries())
      for (const [j, b] of order.entries()) expect(isNewer(a, b), `${a} -> ${b}`).toBe(j > i)
  })
})

describe('checking the registry', () => {
  const ok = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }))

  it('says when a newer version is published, with the command to update', async () => {
    const fetchImpl = ok({ name: 'llm-fw', version: '0.9.4' })
    const msg = await checkForUpdate('0.9.3', fetchImpl as unknown as typeof fetch)
    expect(msg).toContain('0.9.4')
    expect(msg).toContain('0.9.3')
    expect(msg).toContain(UPDATE_COMMAND)
    expect(fetchImpl).toHaveBeenCalledWith('https://registry.npmjs.org/llm-fw/latest', expect.objectContaining({ signal: expect.anything() }))
  })

  it('says nothing when this is the latest, or newer', async () => {
    expect(await checkForUpdate('0.9.3', ok({ version: '0.9.3' }) as unknown as typeof fetch)).toBeNull()
    expect(await checkForUpdate('0.9.4', ok({ version: '0.9.3' }) as unknown as typeof fetch)).toBeNull()
  })

  it('says nothing on any failure: offline, an error status, a body that is not the expected JSON', async () => {
    expect(await checkForUpdate('0.9.3', vi.fn(async () => { throw new Error('ENOTFOUND') }) as unknown as typeof fetch)).toBeNull()
    expect(await checkForUpdate('0.9.3', vi.fn(async () => new Response('nope', { status: 503 })) as unknown as typeof fetch)).toBeNull()
    expect(await checkForUpdate('0.9.3', vi.fn(async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch)).toBeNull()
    expect(await checkForUpdate('0.9.3', ok({ version: 42 }) as unknown as typeof fetch)).toBeNull()
  })

  it('tells a release candidate about a newer candidate, and how to get it (#1077)', async () => {
    const fetchImpl = ok({ latest: '0.9.10', next: '1.0.0-rc.2' })
    const msg = await checkForUpdate('1.0.0-rc.1', fetchImpl as unknown as typeof fetch)
    expect(msg).toContain('llm-fw 1.0.0-rc.2 is available')
    expect(msg).toContain('npm install -g llm-fw@next')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledWith('https://registry.npmjs.org/-/package/llm-fw/dist-tags', expect.objectContaining({ signal: expect.anything() }))
  })

  it('sends a release candidate to the stable release once there is one, whatever next holds', async () => {
    for (const next of ['1.0.0-rc.3', '1.1.0-rc.1']) {
      const msg = await checkForUpdate('1.0.0-rc.2', ok({ latest: '1.0.0', next }) as unknown as typeof fetch)
      expect(msg, next).toContain('llm-fw 1.0.0 is available')
      expect(msg, next).toContain(UPDATE_COMMAND)
    }
  })

  it('says nothing to the newest candidate, and nothing without a usable next tag', async () => {
    expect(await checkForUpdate('1.0.0-rc.2', ok({ latest: '0.9.10', next: '1.0.0-rc.2' }) as unknown as typeof fetch)).toBeNull()
    for (const body of [{ latest: '0.9.10' }, { latest: '0.9.10', next: 42 }, { next: '1.0.0-rc.2 \x1b[31m' }, null])
      expect(await checkForUpdate('1.0.0-rc.1', ok(body) as unknown as typeof fetch), JSON.stringify(body)).toBeNull()
  })

  it('prints the version it compared, not the whitespace around it', async () => {
    const msg = await checkForUpdate('0.9.3', ok({ version: '\r\n0.9.4\n' }) as unknown as typeof fetch)
    expect(msg).toContain('llm-fw 0.9.4 is available (this is 0.9.3)')
  })

  it('gives up after the timeout instead of holding startup', async () => {
    const hang = vi.fn((_url: string, init: { signal: AbortSignal }) => new Promise<Response>((_res, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))))
    const t0 = Date.now()
    expect(await checkForUpdate('0.9.3', hang as unknown as typeof fetch, 50)).toBeNull()
    expect(Date.now() - t0).toBeLessThan(2000)
  })
})

describe('when to check', () => {
  it('checks by default, and not when switched off or under CI', () => {
    expect(shouldCheckForUpdates({ updateCheck: true }, {})).toBe(true)
    expect(shouldCheckForUpdates({}, {})).toBe(true)
    expect(shouldCheckForUpdates({ updateCheck: false }, {})).toBe(false)
    expect(shouldCheckForUpdates({ updateCheck: true }, { CI: 'true' })).toBe(false)
  })
})

describe('the startup line', () => {
  it('names the version and the ruleset', () => {
    expect(startupBanner('0.9.3', '2026.10.118')).toBe('llm-fw 0.9.3 (ruleset 2026.10.118)')
  })
})

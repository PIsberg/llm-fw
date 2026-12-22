/**
 * The version line `llm-fw start` prints, and a check for a newer release on
 * npm (#597).
 *
 * The check runs after every listener is bound, never awaits on the startup
 * path, gives up after a short timeout and says nothing on any failure: a
 * firewall must start the same offline as online. It sends one GET to the
 * public npm registry and nothing else (no identifier, no telemetry). Switch it
 * off with `updateCheck: false` or `LLM_FW_UPDATE_CHECK=false`; it is skipped
 * under CI.
 */

const LATEST_URL = 'https://registry.npmjs.org/llm-fw/latest'
// Both tags in one answer, for a release candidate: those are under `next`.
const TAGS_URL = 'https://registry.npmjs.org/-/package/llm-fw/dist-tags'

const updateCommand = (tag: 'latest' | 'next'): string => `npm install -g llm-fw@${tag}, then llm-fw stop && llm-fw start`
/** What a user runs to move to the newest release. */
export const UPDATE_COMMAND = updateCommand('latest')

/** `pre` is the dot-separated prerelease part, empty for a release. */
type Parsed = { core: [number, number, number]; pre: string[] }

function parse(version: string): Parsed | null {
  const m = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(-[0-9A-Za-z.-]{1,64})?$/.exec(version.trim())
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4]?.slice(1).split('.') ?? [] } : null
}

/** Semver's order of two prerelease parts: positive when `b` is the later one. */
function comparePre(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i]!
    const y = b[i]!
    if (x === y) continue
    const xNumber = /^\d+$/.test(x)
    const yNumber = /^\d+$/.test(y)
    if (xNumber && yNumber) return Number(y) - Number(x)
    if (xNumber !== yNumber) return xNumber ? 1 : -1
    return y > x ? 1 : -1
  }
  return b.length - a.length
}

/** True when `latest` is a newer release than `current`; false when either is unparseable. */
export function isNewer(current: string, latest: string): boolean {
  const a = parse(current)
  const b = parse(latest)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return b.core[i]! > a.core[i]!
  // Same core: a release is newer than its prerelease.
  if (a.pre.length === 0 || b.pre.length === 0) return a.pre.length > b.pre.length
  return comparePre(a.pre, b.pre) > 0
}

/**
 * The line to print when the registry has a newer release, or null when this
 * is the latest or the registry could not be read in `timeoutMs`. A release
 * candidate is sent to the stable release once that is newer, and to a newer
 * candidate until then (#1077).
 */
export async function checkForUpdate(current: string, fetchImpl: typeof fetch = fetch, timeoutMs = 2000): Promise<string | null> {
  try {
    const candidate = (parse(current)?.pre.length ?? 0) > 0
    const res = await fetchImpl(candidate ? TAGS_URL : LATEST_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } })
    if (!res.ok) return null
    const body = (await res.json()) as { version?: unknown; latest?: unknown; next?: unknown }
    const offers = candidate
      ? [{ tag: 'latest' as const, version: body.latest }, { tag: 'next' as const, version: body.next }]
      : [{ tag: 'latest' as const, version: body.version }]
    for (const { tag, version } of offers) {
      if (typeof version === 'string' && isNewer(current, version)) return `llm-fw ${version.trim()} is available (this is ${current}). Update with: ${updateCommand(tag)}`
    }
    return null
  } catch {
    return null
  }
}

/** Whether `llm-fw start` should check: on unless switched off, and never under CI. */
export function shouldCheckForUpdates(config: { updateCheck?: boolean }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CI) return false
  return config.updateCheck !== false
}

/** The first line `llm-fw start` prints. */
export function startupBanner(version: string, ruleset: string): string {
  return `llm-fw ${version} (ruleset ${ruleset})`
}

/**
 * Says when the Node.js this process runs on predates a security release that
 * reaches llm-fw's own code paths.
 *
 * llm-fw runs JSON.parse on every request body, terminates TLS for its clients
 * (with an SNICallback, src/proxy/proxy.ts), and verifies and decompresses
 * every provider response, all on Node's own code. `engines.node >=22` cannot
 * express "26, but at least 26.15.1", and npm only warns about engines anyway,
 * so `llm-fw start` says it on the console and `llm-fw doctor` repeats it as a
 * check.
 *
 * The container image carries its own patched Node (the digest in the
 * Dockerfile); this is for the npm install, where the runtime is the user's.
 *
 * When Node.js ships a security release, move the versions and the reasons
 * together: each reason names a flaw the version before it still has.
 */

/** The first release of each supported line with the fixes llm-fw needs. */
export const PATCHED_NODE: Readonly<Record<number, string>> = Object.freeze({
  22: '22.24.0',
  24: '24.24.0',
  26: '26.15.1',
})

const DECEMBER = 'the December 2026 Node.js security release (CVE-2026-143943, an upstream certificate check fooled by a bracketed IPv6 host, among others)'
const FIXES: Readonly<Record<number, string>> = Object.freeze({
  22: DECEMBER,
  24: DECEMBER,
  26: 'the fix for CVE-2026-143945 (critical: JSON.parse corrupts memory on a malformed document, and llm-fw parses every request body)',
})

function parse(version: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function olderThan(a: [number, number, number], b: [number, number, number]): boolean {
  if (a[0] !== b[0]) return a[0] < b[0]
  if (a[1] !== b[1]) return a[1] < b[1]
  return a[2] < b[2]
}

/**
 * A one-line warning when `version` (default: this process) runs a Node.js
 * that lacks the fixes above, or null when it is patched, newer than
 * any line this table knows, or unparseable.
 */
export function nodeRuntimeAdvisory(version: string = process.version): string | null {
  const running = parse(version)
  if (!running) return null
  const [major] = running
  const newest = Math.max(...Object.keys(PATCHED_NODE).map(Number))
  if (major > newest) return null
  const patched = PATCHED_NODE[major]
  if (!patched) {
    return `Node.js v${running.join('.')} is an end-of-life line and gets no security fixes. Move to Node ${Object.values(PATCHED_NODE).join(', ')} or newer.`
  }
  if (!olderThan(running, parse(patched)!)) return null
  return `Node.js v${running.join('.')} predates ${FIXES[major]}. Upgrade to ${patched} or newer.`
}

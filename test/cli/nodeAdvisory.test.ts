import { describe, it, expect } from 'vitest'
import { nodeRuntimeAdvisory, PATCHED_NODE } from '../../src/cli/nodeAdvisory.js'

/**
 * llm-fw runs JSON.parse on every request body, terminates TLS for its clients
 * and verifies and decompresses every provider response, all on Node's own
 * code, so a Node.js security release is usually reachable through it.
 * `engines.node >=22` cannot say "26, but at least 26.15.1", and npm only
 * warns about engines anyway, so the process says it at startup and
 * `llm-fw doctor` repeats it.
 */
describe('nodeRuntimeAdvisory', () => {
  it('is silent on the patched release of every supported line', () => {
    for (const v of Object.values(PATCHED_NODE)) {
      expect(nodeRuntimeAdvisory(`v${v}`)).toBeNull()
      expect(nodeRuntimeAdvisory(v)).toBeNull()
    }
  })

  it('is silent on later patches and later lines', () => {
    expect(nodeRuntimeAdvisory('v24.24.1')).toBeNull()
    expect(nodeRuntimeAdvisory('v24.25.0')).toBeNull()
    expect(nodeRuntimeAdvisory('v28.0.0')).toBeNull()
  })

  it('names the patched version and the CVE when the line is behind', () => {
    const msg = nodeRuntimeAdvisory('v26.8.2')
    expect(msg).toContain('26.8.2')
    expect(msg).toContain('26.15.1')
    expect(nodeRuntimeAdvisory('v22.23.5')).toContain('22.24.0')
    expect(nodeRuntimeAdvisory('v24.22.3')).toContain('24.24.0')
  })

  it('warns on Node 26.15.0, whose JSON.parse corrupts memory on a malformed body', () => {
    // 26.15.0 is itself a security release; the critical fix came ten days later.
    expect(nodeRuntimeAdvisory('v26.15.0')).toContain('CVE-2026-143945')
  })

  it('does not blame the JSON.parse flaw on lines that never had it', () => {
    expect(nodeRuntimeAdvisory('v24.22.1')).not.toContain('CVE-2026-143945')
    expect(nodeRuntimeAdvisory('v22.23.4')).not.toContain('CVE-2026-143945')
  })

  it('says an end-of-life line gets no fix at all', () => {
    expect(nodeRuntimeAdvisory('v25.9.0')).toMatch(/end-of-life/)
    expect(nodeRuntimeAdvisory('v23.11.0')).toMatch(/end-of-life/)
    expect(nodeRuntimeAdvisory('v20.19.0')).toMatch(/end-of-life/)
  })

  it('ignores a version it cannot parse', () => {
    expect(nodeRuntimeAdvisory('garbage')).toBeNull()
  })
})

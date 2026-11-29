import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { issueLocalToken, readLocalToken, localTokenPath } from '../src/localToken.js'

// #976: loopback carries no user identity, so a token-free loopback listener
// served every account on the machine. The local token is a per-user secret in
// LLM_FW_DIR that only the account owning that directory can read.
describe('local token', () => {
  let dir: string

  beforeEach(() => { dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-local-token-')) })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  it('is written by every start, so a token taken while llm-fw was down dies at the next start (#984)', () => {
    const first = issueLocalToken(dir)
    expect(first).toMatch(/^[0-9a-f]{48}$/)
    expect(fs.readFileSync(localTokenPath(dir), 'utf8').trim()).toBe(first)
    const second = issueLocalToken(dir)
    expect(second).toMatch(/^[0-9a-f]{48}$/)
    expect(second).not.toBe(first)
    expect(readLocalToken(dir)).toBe(second)
  })

  it('differs between two directories', () => {
    const other = fs.mkdtempSync(join(tmpdir(), 'llm-fw-local-token-'))
    try {
      expect(issueLocalToken(dir)).not.toBe(issueLocalToken(other))
    } finally {
      fs.rmSync(other, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('is readable by its owner only', () => {
    issueLocalToken(dir)
    expect(fs.statSync(localTokenPath(dir)).mode & 0o777).toBe(0o600)
  })

  it('replaces whatever the file held, a planted or guessable value included', () => {
    fs.writeFileSync(localTokenPath(dir), 'c'.repeat(48))
    const token = issueLocalToken(dir)
    expect(token).not.toBe('c'.repeat(48))
    expect(readLocalToken(dir)).toBe(token)
  })

  it('reads back what was written, and nothing when there is no token', () => {
    expect(readLocalToken(dir)).toBeNull()
    fs.writeFileSync(localTokenPath(dir), 'short')
    expect(readLocalToken(dir)).toBeNull()
    const token = issueLocalToken(dir)
    expect(readLocalToken(dir)).toBe(token)
  })
})

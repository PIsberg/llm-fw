import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadOrCreateLocalToken, readLocalToken, localTokenPath } from '../src/localToken.js'

// #976: loopback carries no user identity, so a token-free loopback listener
// served every account on the machine. The local token is a per-user secret in
// LLM_FW_DIR that only the account owning that directory can read.
describe('local token', () => {
  let dir: string

  beforeEach(() => { dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-local-token-')) })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  it('is created on first use and the same on every later one', () => {
    const first = loadOrCreateLocalToken(dir)
    expect(first).toMatch(/^[0-9a-f]{48}$/)
    expect(fs.readFileSync(localTokenPath(dir), 'utf8').trim()).toBe(first)
    expect(loadOrCreateLocalToken(dir)).toBe(first)
  })

  it('differs between two directories', () => {
    const other = fs.mkdtempSync(join(tmpdir(), 'llm-fw-local-token-'))
    try {
      expect(loadOrCreateLocalToken(dir)).not.toBe(loadOrCreateLocalToken(other))
    } finally {
      fs.rmSync(other, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('is readable by its owner only', () => {
    loadOrCreateLocalToken(dir)
    expect(fs.statSync(localTokenPath(dir)).mode & 0o777).toBe(0o600)
  })

  it('replaces a file that does not hold a token, rather than trusting it', () => {
    fs.writeFileSync(localTokenPath(dir), '')
    const token = loadOrCreateLocalToken(dir)
    expect(token).toMatch(/^[0-9a-f]{48}$/)
    fs.writeFileSync(localTokenPath(dir), 'guessable')
    expect(loadOrCreateLocalToken(dir)).toMatch(/^[0-9a-f]{48}$/)
    expect(readLocalToken(dir)).not.toBe('guessable')
  })

  it('reads back what was written, and nothing when there is no token', () => {
    expect(readLocalToken(dir)).toBeNull()
    fs.writeFileSync(localTokenPath(dir), 'short')
    expect(readLocalToken(dir)).toBeNull()
    const token = loadOrCreateLocalToken(dir)
    expect(readLocalToken(dir)).toBe(token)
  })
})

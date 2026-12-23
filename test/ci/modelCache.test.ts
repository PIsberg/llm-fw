import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The model caches are keyed on package-lock.json, which every version bump
 * changes, while the model stays the same. Without a fallback key a release
 * branch, and each branch off it, downloaded 746 MB again, and all six test
 * jobs of PR #1088 failed on 2026-12-23 when Hugging Face answered 504.
 */
const dir = join(import.meta.dirname, '../../.github/workflows')
const keys = readdirSync(dir).filter(f => f.endsWith('.yml')).flatMap(f => {
  const lines = readFileSync(join(dir, f), 'utf8').split(/\r?\n/)
  return lines.flatMap((l, i) => {
    const key = /^\s+key: (llm-fw-model-.*)$/.exec(l)?.[1]
    return key ? [{ at: `${f}:${i + 1}`, key, restore: /^\s+restore-keys: (.*)$/.exec(lines[i + 1] ?? '')?.[1] }] : []
  })
})

describe('model caches in CI', () => {
  it('finds them', () => {
    expect(keys.length).toBeGreaterThanOrEqual(9)
  })

  // The job that packs what npm publishes takes no cache by prefix, which any
  // workflow on main can write. main's CI has filled the exact key by then.
  it('the release takes the exact key only', () => {
    expect(keys.filter(k => k.at.startsWith('release.yml')).map(k => k.restore)).toEqual([undefined])
  })

  it.each(keys.filter(k => !k.at.startsWith('release.yml')))('$at falls back to the newest cache of the same model', ({ key, restore }) => {
    expect(restore).toBe(key.slice(0, key.indexOf('${{ hashFiles')))
    expect(restore).toMatch(/runner\.os \}\}-$/)
  })
})

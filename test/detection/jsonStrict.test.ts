import { describe, it, expect } from 'vitest'
import { duplicateKey, nestsDeeperThan, stringsIn } from '../../src/detection/jsonStrict.js'
import { LINEAR_TIME_TIMEOUT, underMs } from '../linearTime.js'

// JSON.parse keeps the LAST value of a repeated key. A provider whose parser
// keeps the first would act on text the pipeline never scanned, so a body
// with a repeated key is refused rather than guessed at.
describe('nestsDeeperThan', () => {
  it.each([
    ['[[1]]', 2, false],
    ['[[1]]', 1, true],
    ['[{"a":[1]},{"a":[2]}]', 3, false],
    ['{"a":"[[[[{{{{"}', 1, false],
    ['{"a\\"[[[":"\\\\","b":[]}', 2, false],
  ])('reads %s against %i as %s', (body, max, deeper) => {
    expect(nestsDeeperThan(body, max)).toBe(deeper)
  })

  it('reads a multi-megabyte body in linear time', { timeout: LINEAR_TIME_TIMEOUT }, () => {
    const body = JSON.stringify(Array.from({ length: 50_000 }, () => ({ a: ['x"y'.repeat(20)] })))
    expect(underMs(1000, () => { expect(nestsDeeperThan(body, 3)).toBe(false) })).toBeLessThan(1000)
  })
})

describe('stringsIn', () => {
  it('reads strings in order, a list under its own key', () => {
    const value = { text: 'a', skip: 'b', list: ['c', { text: ['d', 'e'] }], n: 1, none: null }
    expect(stringsIn(value)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(stringsIn(value, k => k === 'text')).toEqual(['a', 'd', 'e'])
  })

  // Spread into push(), the entries were its arguments, and past about 120,000
  // that throws.
  it('reads an object of 300,000 keys, and a list as long', () => {
    const wide = Object.fromEntries(Array.from({ length: 300_000 }, (_, i) => ['k' + i, 0]))
    expect(stringsIn({ text: 'a', wide, list: Array(300_000).fill(0), last: 'z' })).toEqual(['a', 'z'])
  })
})

describe('duplicateKey', () => {
  it('finds nothing in an ordinary request body', () => {
    const body = JSON.stringify({
      model: 'm',
      messages: [
        { role: 'user', content: 'a "quoted" {brace} and [bracket] in a string' },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      ],
      metadata: { user_id: 'x', nested: { a: 1, b: [1, 2, { a: 3 }] } },
    })
    expect(duplicateKey(body)).toBeNull()
  })

  it('names a repeated top-level key', () => {
    expect(duplicateKey('{"messages":[{"role":"user","content":"hi"}],"messages":[]}')).toBe('messages')
  })

  it('names a repeated key inside an array element', () => {
    expect(duplicateKey('{"messages":[{"role":"user","content":"benign","content":"attack"}]}')).toBe('content')
  })

  it('treats an escaped spelling of a key as the same key', () => {
    expect(duplicateKey('{"content":"benign","\\u0063ontent":"attack"}')).toBe('content')
  })

  it('allows the same key in sibling objects', () => {
    expect(duplicateKey('[{"a":1},{"a":2},{"b":{"a":3}}]')).toBeNull()
  })

  it('is not confused by keys that look alike or by escaped quotes', () => {
    expect(duplicateKey('{"a\\"b":1,"a":2,"b":"\\"a\\":3"}')).toBeNull()
  })

  it('reads a multi-megabyte body in linear time', { timeout: LINEAR_TIME_TIMEOUT }, () => {
    const messages = Array.from({ length: 20_000 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} `.repeat(30) }))
    const body = JSON.stringify({ model: 'm', messages })
    expect(body.length).toBeGreaterThan(5_000_000)
    expect(underMs(1500, () => { expect(duplicateKey(body)).toBeNull() })).toBeLessThan(1500)
  })
})

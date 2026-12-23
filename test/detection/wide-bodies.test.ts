import { describe, it, expect } from 'vitest'
import { getParser } from '../../src/detection/parsers.js'

// A list spread into push() becomes the call's arguments, and past about
// 120,000 of them that throws. The parser's catch then read the whole body as
// empty: 2 MB of empty parts beside a prompt left the prompt unscanned.
const WIDE = 150_000
const many = (item: unknown) => Array(WIDE).fill(item)
const parser = (path: string) => getParser(path)!

describe('a request with a very long list', { timeout: 30_000 }, () => {
  it('still has its Gemini prompt read beside the system parts', () => {
    const body = JSON.stringify({ systemInstruction: { parts: many({ text: 'x' }) }, contents: [{ role: 'user', parts: [{ text: 'the prompt' }] }] })
    expect(parser('/v1beta/models/g:generateContent').extractPrompts(body)[0]).toBe('the prompt')
  })

  it.each([
    ['/v1/messages', { type: 'tool_use', id: 'a', name: 'Bash', input: {} }],
    ['/model/x/converse', { toolUse: { toolUseId: 'a', name: 'Bash', input: {} } }],
  ])('still has its tool calls read on %s', (path, call) => {
    const body = JSON.stringify({ messages: [{ role: 'assistant', content: [call, ...many({ text: 'x' })] }] })
    expect(parser(path).extractToolUses(body)).toEqual([expect.objectContaining({ toolName: 'Bash' })])
  })

  it('still has its tools read on an InvokeModel body', () => {
    const body = JSON.stringify({ tools: [{ name: 'execute_command' }, ...many({ name: 'x' })], messages: [] })
    expect(parser('/model/x/invoke').extractTools(body)).toHaveLength(WIDE + 1)
  })

  it('still has a system entry read whose block holds the list', () => {
    const body = JSON.stringify({ messages: [{ role: 'system', content: [{ type: 'text', text: 'the entry' }, { type: 'search_result', content: many({ type: 'text', text: 'x' }) }] }] })
    expect(parser('/v1/messages').extractTurnSystem!(body)[0]).toBe('the entry')
  })
})

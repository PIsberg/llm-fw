/**
 * The deepest nesting a request body may have. Every reader of a body recurses
 * somewhere, and one that ran out of stack was caught as "nothing to read": at
 * about 5,000 levels one block blanked every tool result of the request.
 */
export const MAX_NESTING = 512

/** Whether `body`, already valid JSON, nests deeper than `max`. One linear pass. */
export function nestsDeeperThan(body: string, max: number): boolean {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i)
    if (inString) {
      if (escaped) escaped = false
      else if (c === 0x5c /* \ */) escaped = true
      else if (c === 0x22 /* " */) inString = false
    } else if (c === 0x22) {
      inString = true
    } else if (c === 0x7b /* { */ || c === 0x5b /* [ */) {
      if (++depth > max) return true
    } else if (c === 0x7d /* } */ || c === 0x5d /* ] */) depth--
  }
  return false
}

/**
 * Every string in `value`, depth-first and in order, under a key `want` accepts
 * (a list's items count under the list's key). A walk with its own stack: a
 * model writes the arguments this reads, and recursion ran out at about 3,000
 * levels, which ended the gateway or hid the text beside them.
 */
export function stringsIn(value: unknown, want: (key: string) => boolean = () => true): string[] {
  const out: string[] = []
  const stack: [key: string, node: unknown][] = [['', value]]
  for (let top = stack.pop(); top; top = stack.pop()) {
    const [key, node] = top
    if (typeof node === 'string') { if (want(key)) out.push(node) }
    else if (Array.isArray(node)) for (let i = node.length - 1; i >= 0; i--) stack.push([key, node[i]])
    else if (node && typeof node === 'object') for (const entry of Object.entries(node).reverse()) stack.push(entry)
  }
  return out
}

/**
 * The first key that appears twice in one JSON object of `body`, or null.
 *
 * `body` must already be valid JSON (the caller has run JSON.parse on it);
 * this only walks the text. JSON.parse keeps the LAST value of a repeated key,
 * so a provider whose parser keeps the first would act on text the pipeline
 * never scanned. Keys compare after unescaping, so `"content"` and
 * `"content"` are the same key. One linear pass over the text.
 */
export function duplicateKey(body: string): string | null {
  // One entry per open container: a Set of keys for an object, null for an array.
  const stack: (Set<string> | null)[] = []
  // True when the next string in the current object is a key, not a value.
  let expectKey = false
  const n = body.length

  for (let i = 0; i < n; i++) {
    const c = body.charCodeAt(i)
    if (c === 0x22 /* " */) {
      const start = i
      let escaped = false
      i++
      while (i < n) {
        const d = body.charCodeAt(i)
        if (d === 0x5c /* \ */) {
          escaped = true
          i += 2
          continue
        }
        if (d === 0x22) break
        i++
      }
      const keys = stack[stack.length - 1]
      if (expectKey && keys) {
        const raw = body.slice(start, i + 1)
        const key = escaped ? (JSON.parse(raw) as string) : raw.slice(1, -1)
        if (keys.has(key)) return key
        keys.add(key)
        expectKey = false
      }
    } else if (c === 0x7b /* { */) {
      stack.push(new Set())
      expectKey = true
    } else if (c === 0x5b /* [ */) {
      stack.push(null)
      expectKey = false
    } else if (c === 0x7d /* } */ || c === 0x5d /* ] */) {
      stack.pop()
      expectKey = false
    } else if (c === 0x2c /* , */) {
      // After a comma inside an object comes the next key.
      expectKey = stack[stack.length - 1] != null
    }
  }
  return null
}

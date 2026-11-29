// Request helpers every dashboard route shares: the CSRF guard, bounded body
// reads, back-pressure and query parsing. Split out of server.ts (#876).
import type http from 'node:http'

// CSRF guard for state-changing POSTs. The dashboard has no auth/cookies, but it
// can bind to 0.0.0.0 (standalone mode) and its endpoints mutate the firewall's
// security posture (e.g. disabling a defense via /api/settings), so a page in the
// operator's browser must not be able to drive it cross-origin. Two checks:
//   1. Content-Type must be application/json — a cross-origin fetch with this
//      type triggers a CORS preflight the (CORS-header-less) dashboard fails, so
//      the browser never sends the actual request. Blocks simple-request CSRF.
//   2. If an Origin/Referer is present it must match this server's own host —
//      blocks anything that does reach us from another origin.
// Non-browser clients (curl, scripts) have no ambient credentials to abuse and
// send no Origin, so they are unaffected beyond the JSON content-type rule.
// #862: every POST route but the playground read its body without a bound.
export const DASHBOARD_BODY_LIMIT = 1024 * 1024
export const PLAYGROUND_BODY_LIMIT = 16 * 1024 * 1024

/**
 * Collect a request body of at most `limit` bytes, then call `onBody` with it.
 * Past the limit the request is answered 413 once and the rest of it is read
 * and dropped, so the client still sees the answer.
 */
export function readBody(req: http.IncomingMessage, res: http.ServerResponse, limit: number, onBody: (body: string) => void): void {
  const chunks: Buffer[] = []
  let size = 0
  let tooLarge = false
  req.on('data', (chunk: Buffer) => {
    if (tooLarge) return
    size += chunk.length
    if (size > limit) {
      tooLarge = true
      chunks.length = 0
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' })
      res.end(JSON.stringify({ error: 'payload too large' }))
      return
    }
    chunks.push(chunk)
  })
  req.on('end', () => { if (!tooLarge) onBody(Buffer.concat(chunks).toString('utf8')) })
}

/** Resolves when `res` can take more, or has closed (a client that left never drains). */
export function writable(res: http.ServerResponse): Promise<void> {
  return new Promise(resolve => {
    const done = (): void => { res.off('drain', done); res.off('close', done); resolve() }
    res.on('drain', done)
    res.on('close', done)
  })
}

/** A `limit` query parameter: `fallback` when absent or unreadable, kept within 1 to `max`. */
export function queryLimit(raw: string | null, fallback: number, max: number): number {
  const n = Number.parseInt(raw ?? '', 10)
  return Math.min(Math.max(Number.isFinite(n) ? n : fallback, 1), max)
}

export function checkSameOrigin(req: http.IncomingMessage): { ok: true } | { ok: false; status: number; error: string } {
  const ct = ((req.headers['content-type'] ?? '').split(';')[0] ?? '').trim().toLowerCase()
  if (ct !== 'application/json') {
    return { ok: false, status: 415, error: 'Content-Type must be application/json' }
  }
  const host = req.headers.host ?? ''
  const origin = req.headers.origin ?? req.headers.referer ?? ''
  if (origin && host) {
    try {
      if (new URL(origin).host !== host) return { ok: false, status: 403, error: 'cross-origin request blocked' }
    } catch {
      return { ok: false, status: 403, error: 'bad origin' }
    }
  }
  return { ok: true }
}

/**
 * Run a persist, or answer 500 naming why it could not save. The change is
 * already live; the reply says it was not written, so a restart would lose
 * it, and the file the firewall could not parse is left as it was (#853).
 */
export function persistOrRefuse(res: http.ServerResponse, persist: () => void): boolean {
  try {
    persist()
    return true
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: `applied until restart, not saved: ${err instanceof Error ? err.message : String(err)}` }))
    return false
  }
}

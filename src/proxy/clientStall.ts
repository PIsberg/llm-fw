import type http from 'node:http'

/**
 * An answer waiting on its client (#1087), for the proxy and the gateway.
 *
 * `proxy.upstreamTimeoutMs` bounds a silent provider. A provider whose
 * connection is paused because the client is not reading is silent too, and is
 * not the one to blame: its timer stops meanwhile. The client gets a limit of
 * its own, longer, since a script may well work for minutes between two reads.
 */

/**
 * A client that takes nothing is closed after this many times
 * `upstreamTimeoutMs`, or up to twice that: see limitClientStall.
 */
export const CLIENT_STALL_FACTOR = 5

/**
 * Close `res` when its client has taken nothing for the limit while bytes wait
 * for it. A client that waits for a silent provider stays. The socket's own
 * timer does the counting, which has two consequences:
 *
 * - Node starts it again, once and unannounced, when less is queued than the
 *   last write held, so the limit falls between one and two times its value.
 * - Progress inside one write is not seen over TLS or on Windows, and Node
 *   merges a backlog into one write. A client that reads without a pause is
 *   closed all the same when a single such write takes longer than the limit.
 */
export function limitClientStall(res: http.ServerResponse, upstreamTimeoutMs: number, onStall: (waitedMs: number) => void): void {
  if (upstreamTimeoutMs <= 0) return
  const limit = upstreamTimeoutMs * CLIENT_STALL_FACTOR
  res.setTimeout(limit, () => {
    if (res.writableLength === 0) return
    onStall(limit)
    res.destroy()
  })
}

/** Stop the provider's idle timer while `answer` is paused, and start it afresh when it is read again. */
export function idleOnlyWhileRead(answer: http.IncomingMessage, upstreamTimeoutMs: number): void {
  answer.on('pause', () => { if (!answer.complete) answer.socket.setTimeout(0) })
  // Once complete, the connection may already serve another request.
  answer.on('resume', () => { if (!answer.complete) answer.socket.setTimeout(upstreamTimeoutMs) })
}

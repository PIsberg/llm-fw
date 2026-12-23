import type http from 'node:http'

/**
 * An answer waiting on its client (#1087), for the proxy and the gateway.
 *
 * `proxy.upstreamTimeoutMs` bounds a silent provider. A provider whose
 * connection is paused because the client is not reading is silent too, and is
 * not the one to blame: its timer stops meanwhile. The client gets a limit of
 * its own, longer, since a script may well work for minutes between two reads.
 */

/** A client that takes nothing for this many times `upstreamTimeoutMs` is closed. */
export const CLIENT_STALL_FACTOR = 5

/**
 * Close `res` when its client has taken nothing for the limit while bytes wait
 * for it. The socket's own timer does the counting: Node starts it again on a
 * write and whenever part of a pending write has gone out, so a slow client
 * that keeps reading stays, and so does one that waits for a silent provider.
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

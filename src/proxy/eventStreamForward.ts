import type { BinaryGate } from '../detection/mcp/eventStreamGate.js'
import type { ToolDecision } from '../detection/mcp/responseGate.js'
import { RENDERED_KEYS } from '../detection/responseExfil.js'
import type { EventStreamReader } from './eventStreamText.js'
import { sseEventText } from './canary.js'
import type { ExfilStreamHold } from './streamExfil.js'

/** Why a Bedrock event stream has to end here. */
export type EventStreamCut =
  | { kind: 'canary' }
  | { kind: 'exfil' }
  | { kind: 'unreadable'; error: string }

export interface EventStreamForwardOptions {
  reader: EventStreamReader
  /** The MCP gate (#882): when set, it decides which bytes go out. */
  gate: BinaryGate | null
  /** Block mode's exfil hold over whole frames (#948). */
  hold: ExfilStreamHold | null
  write: (bytes: Buffer) => void
  report: (decisions: ToolDecision[]) => void
  /**
   * Each frame's text, before the frame is forwarded: the caller keeps it for
   * the end-of-stream scans, and returns true to cut the stream there (the canary).
   */
  onText: (text: string) => boolean
}

/**
 * Bedrock event-stream bytes, binary throughout (#882), forwarded in whole
 * frames. Each frame is read first as the SSE text it stands for (#906) and given to
 * `onText`, which keeps it for the end-of-stream scans and can cut before the
 * frame is forwarded. Then the MCP gate decides what is
 * forwarded, or, without it, every whole frame read so far goes out. Bytes the
 * exfil frame hold releases go out; while it holds, they wait. Shared by the
 * forward proxy and the gateway (#973); moved out of ProxyServer unchanged.
 */
export class EventStreamForward {
  private held: Buffer[] = []
  private heldOpen = false
  private done = false

  constructor(private readonly o: EventStreamForwardOptions) {}

  /** Forward what `bytes` complete; returns why the stream must end, or null. */
  push(bytes: Buffer): EventStreamCut | null {
    if (this.done || !bytes.length) return null
    const { gate, hold } = this.o
    const read = this.o.reader.push(bytes)
    // Without the MCP gate, each frame is forwarded or held on its own.
    const direct: Buffer[] = []
    for (let i = 0; i < read.frames.length; i++) {
      const text = read.sse[i]!
      if (text && this.o.onText(text)) {
        // The frames before this one go out, unless the MCP gate decides
        // what is forwarded or the exfil hold is holding: then not.
        if (!gate && !this.heldOpen) for (const raw of direct) this.o.write(raw)
        return this.stop({ kind: 'canary' })
      }
      if (hold) {
        const d = hold.feed(text ? sseEventText(text, RENDERED_KEYS) ?? '' : '')
        if (d === 'cut') {
          // Nothing held, nor this frame, goes out; what was released did.
          if (!gate) for (const raw of direct) this.o.write(raw)
          this.held = []
          return this.stop({ kind: 'exfil' })
        }
        if (!gate) {
          if (d === 'hold') {
            for (const raw of direct) this.o.write(raw)
            direct.length = 0
            this.heldOpen = true
            this.held.push(read.frames[i]!.raw)
          } else if (this.heldOpen) {
            this.held.push(read.frames[i]!.raw)
            this.heldOpen = false
            const out = Buffer.concat(this.held)
            this.held = []
            this.o.write(out)
          } else {
            direct.push(read.frames[i]!.raw)
          }
          continue
        }
        this.heldOpen = d === 'hold'
      } else if (!gate) {
        direct.push(read.frames[i]!.raw)
      }
    }
    if (gate) {
      // The gate reads the same bytes and reports a frame it cannot read.
      // Under the exfil hold, what it releases waits while markup is open.
      const { forward, decisions } = gate.push(bytes)
      this.o.report(decisions)
      this.writeFrames(forward)
      return read.error ? this.stop({ kind: 'unreadable', error: read.error }) : null
    }
    const forward = direct.length === 1 ? direct[0]! : Buffer.concat(direct)
    if (forward.length) this.o.write(forward)
    // A frame that cannot be read cannot be scanned, nor read by the
    // client's SDK: what is past it is not forwarded.
    if (read.error) return this.stop({ kind: 'unreadable', error: read.error })
    return null
  }

  /** The stream ended: the hold judges what it still holds (#948), the gate flushes. */
  finish(): EventStreamCut | null {
    if (this.done) return null
    this.done = true
    if (this.o.hold) {
      if (!this.o.hold.finish()) { this.held = []; return { kind: 'exfil' } }
      this.heldOpen = false
    }
    if (this.o.gate) this.writeFrames(this.o.gate.flush())
    if (this.held.length) {
      const out = Buffer.concat(this.held)
      this.held = []
      this.o.write(out)
    }
    return null
  }

  private writeFrames(b: Buffer): void {
    if (!b.length) return
    if (this.heldOpen) { this.held.push(b); return }
    const out = this.held.length ? Buffer.concat([...this.held, b]) : b
    this.held = []
    this.o.write(out)
  }

  private stop(cut: EventStreamCut): EventStreamCut {
    this.done = true
    return cut
  }
}

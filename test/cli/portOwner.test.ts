import { describe, it, expect, vi } from 'vitest'
import http from 'node:http'
import { freeLlmFwPort, listeningPids, answersAsLlmFw, waitForPortFree, parseNetstatListeners, parseSsListeners, parseLsofListeners } from '../../src/cli/portOwner.js'

// #863: `llm-fw start` killed whatever listened on the proxy or dashboard
// port, an unrelated dev server included. It now stops an owner only when
// the port answers as llm-fw does, and otherwise refuses and says why.
describe('freeLlmFwPort', () => {
  const unix = (pids: string) => ({
    os: 'linux' as NodeJS.Platform,
    run: vi.fn((file: string) => { if (file !== 'lsof') throw new Error('unexpected ' + file); return pids }),
    kill: vi.fn(),
    selfPid: 999,
  })

  it('stops the owner of a port that answers as llm-fw, never itself', async () => {
    const deps = { ...unix('123\n999\n'), probe: vi.fn(async () => true) }
    const r = await freeLlmFwPort(8080, deps)
    expect(r).toEqual({ owners: [123], stopped: true })
    expect(deps.kill.mock.calls).toEqual([[123]])
  })

  it('leaves the owner of a port that does not answer as llm-fw alone', async () => {
    const deps = { ...unix('4242\n'), probe: vi.fn(async () => false) }
    const r = await freeLlmFwPort(8080, deps)
    expect(r).toEqual({ owners: [4242], stopped: false })
    expect(deps.kill).not.toHaveBeenCalled()
  })

  it('reads the owner from netstat on Windows', () => {
    const out = [
      '  TCP    0.0.0.0:7731           0.0.0.0:0              LISTENING       5150',
      '  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       6160',
      '  TCP    127.0.0.1:18080        0.0.0.0:0              LISTENING       7170',
      '  TCP    127.0.0.1:8080         127.0.0.1:50000        ESTABLISHED     8180',
    ].join('\r\n')
    expect(listeningPids(8080, { os: 'win32', run: () => out, selfPid: 1 })).toEqual([6160])
  })

  // #982: lsof is missing from slim Linux images; ss (iproute2) answers there.
  it('falls back to ss when lsof is missing, and finds the pid of the listener', () => {
    const run = (file: string): string => {
      if (file === 'lsof') throw Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT' })
      return 'LISTEN 0 511 127.0.0.1:43123 0.0.0.0:* users:(("lean-ctx",pid=4242,fd=9))\n'
    }
    expect(listeningPids(43123, { os: 'linux', run, selfPid: 1 })).toEqual([4242])
  })

  it('finds nobody when no tool can tell, rather than throwing', () => {
    const run = (): string => { throw new Error('ENOENT') }
    expect(listeningPids(43123, { os: 'linux', run, selfPid: 1 })).toEqual([])
  })
})

describe('answersAsLlmFw', () => {
  const serve = (status: number, body: string) => new Promise<http.Server>(resolve => {
    const s = http.createServer((_req, res) => { res.writeHead(status); res.end(body) })
    s.listen(0, '127.0.0.1', () => resolve(s))
  })
  const port = (s: http.Server) => (s.address() as { port: number }).port

  it("recognises the proxy's plain-HTTP refusal and the dashboard page", async () => {
    const proxy = await serve(501, JSON.stringify({ error: 'plain HTTP proxying is not supported', detail: 'llm-fw intercepts HTTPS via CONNECT.' }))
    const dash = await serve(200, '<!DOCTYPE html><title>llm-fw</title>')
    try {
      expect(await answersAsLlmFw(port(proxy))).toBe(true)
      expect(await answersAsLlmFw(port(dash))).toBe(true)
    } finally { proxy.close(); dash.close() }
  })

  it('does not recognise anything else, or nothing at all', async () => {
    const other = await serve(200, '<!DOCTYPE html><title>Vite dev server</title>')
    try {
      expect(await answersAsLlmFw(port(other))).toBe(false)
    } finally { other.close() }
    const dead = await serve(200, '')
    const p = port(dead)
    await new Promise<void>(resolve => dead.close(() => resolve()))
    expect(await answersAsLlmFw(p)).toBe(false)
  })
})

// #863, found live: the check bound the port on every interface, which on
// Windows succeeds while another program holds 127.0.0.1:<port>. `start`
// then took the port for free and died on EADDRINUSE when the proxy bound.
describe('waitForPortFree', () => {
  it('sees a port held on the host llm-fw binds as taken', async () => {
    const holder = await new Promise<http.Server>(resolve => {
      const s = http.createServer()
      s.listen(0, '127.0.0.1', () => resolve(s))
    })
    const port = (holder.address() as { port: number }).port
    try {
      expect(await waitForPortFree(port, '127.0.0.1', 300)).toBe(false)
    } finally {
      await new Promise<void>(resolve => holder.close(() => resolve()))
    }
    expect(await waitForPortFree(port, '127.0.0.1', 300)).toBe(true)
  })
})

// #982: the lean-ctx module needs each socket on its port with its address,
// and a socket whose process the tool does not show must read as unknown,
// never as nobody: ss shows another account's sockets without a pid.
describe('listeners on a port, socket by socket (#982)', () => {
  it('reads netstat -ano, IPv4 and IPv6, and only the port asked for', () => {
    const out = [
      '  TCP    127.0.0.1:43123        0.0.0.0:0              LISTENING       2064',
      '  TCP    [::]:43123             [::]:0                 LISTENING       777',
      '  TCP    127.0.0.1:431230       0.0.0.0:0              LISTENING       9',
      '  TCP    127.0.0.1:43123        127.0.0.1:50000        ESTABLISHED     2064',
    ].join('\r\n')
    expect(parseNetstatListeners(out, 43123)).toEqual([{ address: '127.0.0.1', pid: 2064 }, { address: '::', pid: 777 }])
  })

  it('reads ss, and a line whose process ss hides has no pid', () => {
    const out = [
      'LISTEN 0 511 127.0.0.1:43123 0.0.0.0:* users:(("lean-ctx",pid=4242,fd=9))',
      'LISTEN 0 511 [::1]:43123 [::]:*',
    ].join('\n')
    expect(parseSsListeners(out, 43123)).toEqual([{ address: '127.0.0.1', pid: 4242 }, { address: '::1', pid: null }])
  })

  it('reads lsof -F pn, one entry per socket', () => {
    const out = ['p4242', 'f9', 'n127.0.0.1:43123', 'f10', 'n[::1]:43123', 'p55', 'f3', 'n*:43123'].join('\n')
    expect(parseLsofListeners(out, 43123)).toEqual([
      { address: '127.0.0.1', pid: 4242 }, { address: '::1', pid: 4242 }, { address: '*', pid: 55 },
    ])
  })
})

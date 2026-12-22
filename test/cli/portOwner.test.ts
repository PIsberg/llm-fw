import { describe, it, expect, vi } from 'vitest'
import net from 'node:net'
import http from 'node:http'
import { freeLlmFwPort, listenersAsync, listeningPids, answersAsLlmFw, waitForPortFree, parseNetstatListeners, parseSsListeners, parseLsofListeners, parseProcNetTcp, procListeners, type ProcFs } from '../../src/cli/portOwner.js'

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

  // Linux reads /proc and runs no tool. On Windows the time netstat gets is
  // the caller's: a cut-off netstat is "cannot tell", never "nobody" (#1013).
  it.runIf(process.platform === 'win32')('gives netstat the time the caller allows, and answers null when it runs out', async () => {
    const server = net.createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo
    try {
      expect(await listenersAsync(port, 'win32', undefined, 1)).toBeNull()
      expect(await listenersAsync(port, 'win32', undefined, 25_000)).toEqual([{ address: '127.0.0.1', pid: process.pid }])
    } finally {
      server.close()
    }
  }, 30_000)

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

  // The slim container image has none of netstat, ss or lsof, so the opt-in
  // lean-ctx image could never use its sidecar after #982 (the Docker smoke
  // test failed). /proc needs no tool, and like ss it shows every account's
  // sockets but only this account's processes.
  const TCP = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:A873 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1 0000000000000000 100 0 0 10 0',
    '   1: 00000000:A873 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 22222 1 0000000000000000 100 0 0 10 0',
    '   2: 0100007F:A873 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 33333 1 0000000000000000 20 4 30 10 -1',
    '   3: 0100007F:A874 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 44444 1 0000000000000000 100 0 0 10 0',
  ].join('\n')
  const TCP6 = [
    '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 00000000000000000000000001000000:A873 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55555 1 0000000000000000 100 0 0 10 0',
  ].join('\n')

  it('reads /proc/net/tcp and tcp6: listening sockets on the port, with their inodes', () => {
    expect(parseProcNetTcp(TCP, 43123, true)).toEqual([{ address: '127.0.0.1', inode: '11111' }, { address: '0.0.0.0', inode: '22222' }])
    expect(parseProcNetTcp(TCP6, 43123, true)).toEqual([{ address: '::1', inode: '55555' }])
    // A big-endian kernel prints the address word as it is.
    expect(parseProcNetTcp(TCP.replaceAll('0100007F', '7F000001'), 43123, false)[0]).toEqual({ address: '127.0.0.1', inode: '11111' })
  })

  function fakeProc(fds: Record<string, Record<string, string>>, files: Record<string, string> = { '/proc/net/tcp': TCP, '/proc/net/tcp6': TCP6 }): ProcFs {
    const missing = (p: string) => Object.assign(new Error(`EACCES ${p}`), { code: 'EACCES' })
    return {
      littleEndian: true,
      readFile: async p => { if (p in files) return files[p]!; throw missing(p) },
      readdir: async p => {
        if (p === '/proc') return [...Object.keys(fds), 'self', 'net', '999']
        const pid = /^\/proc\/(\d+)\/fd$/.exec(p)?.[1]
        if (pid && fds[pid]) return Object.keys(fds[pid]!)
        throw missing(p)
      },
      readlink: async p => {
        const m = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(p)
        const link = m ? fds[m[1]!]?.[m[2]!] : undefined
        if (link === undefined) throw missing(p)
        return link
      },
    }
  }

  it('finds the process behind each socket through /proc/<pid>/fd, and none for a process it may not read', async () => {
    const fs = fakeProc({ 4242: { 3: 'pipe:[1]', 9: 'socket:[11111]', 10: 'socket:[55555]' } })
    expect(await procListeners(43123, fs)).toEqual([
      { address: '127.0.0.1', pid: 4242 }, { address: '0.0.0.0', pid: null }, { address: '::1', pid: 4242 },
    ])
  })

  it('looks at the process it is told to first, and answers null without /proc/net/tcp', async () => {
    const fs = fakeProc({ 7: { 1: 'socket:[22222]' }, 4242: { 9: 'socket:[11111]', 10: 'socket:[55555]' } })
    const read: string[] = []
    const spy: ProcFs = { ...fs, readdir: async p => { read.push(p); return fs.readdir(p) } }
    expect(await procListeners(43123, spy, 4242)).toEqual([
      { address: '127.0.0.1', pid: 4242 }, { address: '0.0.0.0', pid: 7 }, { address: '::1', pid: 4242 },
    ])
    expect(read[0]).toBe('/proc/4242/fd')
    expect(await procListeners(43123, fakeProc({}, {}))).toBeNull()
    expect(await procListeners(43123, fakeProc({}, { '/proc/net/tcp': TCP }))).toEqual([
      { address: '127.0.0.1', pid: null }, { address: '0.0.0.0', pid: null },
    ])
  })

  // The real /proc, on Linux only (CI's Ubuntu runners; not run on Windows
  // or macOS): a server this process holds is found with this pid.
  it.runIf(process.platform === 'linux')('finds a socket this process listens on in the real /proc', async () => {
    const server = net.createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as net.AddressInfo).port
      expect(await procListeners(port, undefined, process.pid)).toEqual([{ address: '127.0.0.1', pid: process.pid }])
    } finally {
      server.close()
    }
  })
})

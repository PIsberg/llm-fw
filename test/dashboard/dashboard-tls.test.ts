import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDashboardServer } from '../../src/dashboard/server.js'
import { EventBus } from '../../src/dashboard/eventBus.js'
import { DEFAULT_CONFIG } from '../../src/config/config.js'
import { CertFactory } from '../../src/proxy/certs.js'
import { dashboardCleartextWarning } from '../../src/cli/start.js'
import type { Config } from '../../src/types.js'
import { LOCAL, LOCAL_AUTH } from './localAuth.js'

// #977. `start --standalone` binds the dashboard to 0.0.0.0 over plain HTTP,
// so the dashboard token and every captured payload crossed the network in
// cleartext. dashboard.tls serves the dashboard over HTTPS. The same port still
// answers plain HTTP for what a client needs before it can trust anything
// (/ca.crt, /ca.pem, /crl: the CRL URL is baked into the CA as http) and for a
// caller on this machine, whose traffic never crosses a network; any other
// plain request is refused before the token in it is even read.
const lanIp = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal)?.address

type Reply = { status: number; body: string; encrypted: boolean }
function call(proto: 'http' | 'https', host: string, port: number, path: string, headers: Record<string, string>, ca?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const opts = { host, port, path, headers, ...(proto === 'https' ? { ca, servername: 'localhost' } : {}) }
    const req = (proto === 'https' ? https : http).get(opts, res => {
      const encrypted = Boolean((res.socket as { encrypted?: boolean } | null)?.encrypted)
      let data = ''
      res.on('data', c => { data += c })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, encrypted }))
    })
    req.on('error', reject)
  })
}

describe('dashboard over TLS (#977)', () => {
  const TOKEN = 'dash-token-977'
  let dir: string
  let ca: string
  let server: http.Server
  let port = 0

  beforeAll(async () => {
    dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-977-'))
    process.env.LLM_FW_DIR = dir
    const factory = new CertFactory()
    ca = factory.generateCA().cert
    factory.generateAndSaveCRL()
    const leaf = factory.getHostCert('localhost')
    fs.writeFileSync(join(dir, 'dash.crt'), leaf.cert)
    fs.writeFileSync(join(dir, 'dash.key'), leaf.key)
    const config = structuredClone(DEFAULT_CONFIG) as Config
    config.dashboard.bindHost = '0.0.0.0'
    config.dashboard.authToken = TOKEN
    config.dashboard.tls = { certFile: join(dir, 'dash.crt'), keyFile: join(dir, 'dash.key') }
    server = createDashboardServer(config, new EventBus(config.dashboard), undefined as any, undefined, undefined, undefined, LOCAL)
    await new Promise<void>(resolve => server.listen(0, '0.0.0.0', () => resolve()))
    port = (server.address() as { port: number }).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    delete process.env.LLM_FW_DIR
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('serves the API over TLS', async () => {
    const res = await call('https', '127.0.0.1', port, '/api/events', { ...LOCAL_AUTH, Host: `localhost:${port}` }, ca)
    expect(res.status).toBe(200)
    expect(res.encrypted).toBe(true)
  })

  it('still answers a caller on this machine over plain HTTP: loopback crosses no network', async () => {
    const res = await call('http', '127.0.0.1', port, '/api/events', { ...LOCAL_AUTH })
    expect(res.status).toBe(200)
    expect(res.encrypted).toBe(false)
  })

  it.runIf(lanIp)('serves the API over TLS to a client off this machine that presents the token', async () => {
    const res = await call('https', lanIp!, port, '/api/events', { Authorization: `Bearer ${TOKEN}`, Host: `localhost:${port}` }, ca)
    expect(res.status).toBe(200)
  })

  it.runIf(lanIp)('refuses plain HTTP from off this machine, even with the right token', async () => {
    const res = await call('http', lanIp!, port, '/api/events', { Authorization: `Bearer ${TOKEN}` })
    expect(res.status).toBe(403)
    expect(res.body).toContain('https')
    expect(res.body).not.toContain('payload')
  })

  it.runIf(lanIp)('still serves the CA and the CRL over plain HTTP to anyone', async () => {
    expect((await call('http', lanIp!, port, '/ca.crt', {})).status).toBe(200)
    expect((await call('http', lanIp!, port, '/crl', {})).status).toBe(200)
  })
})

describe('a dashboard over TLS closes a connection whose request never arrives (#977)', () => {
  // The plain side is never listened on, so Node's own header timeout does
  // not run there: one byte and then nothing used to hold the socket open.
  let dir: string
  let server: http.Server
  let port = 0

  beforeAll(async () => {
    dir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-977-slow-'))
    process.env.LLM_FW_DIR = dir
    const factory = new CertFactory()
    factory.generateCA()
    const leaf = factory.getHostCert('localhost')
    fs.writeFileSync(join(dir, 'dash.crt'), leaf.cert)
    fs.writeFileSync(join(dir, 'dash.key'), leaf.key)
    const config = structuredClone(DEFAULT_CONFIG) as Config
    config.dashboard.tls = { certFile: join(dir, 'dash.crt'), keyFile: join(dir, 'dash.key') }
    server = createDashboardServer(config, new EventBus(config.dashboard), undefined as any, undefined, undefined, undefined, { ...LOCAL, requestHeadTimeoutMs: 300 })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    port = (server.address() as { port: number }).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    delete process.env.LLM_FW_DIR
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const closedWithin = (send: string | null, ms: number): Promise<boolean> => new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1', () => { if (send !== null) socket.write(send) })
    const timer = setTimeout(() => { socket.destroy(); resolve(false) }, ms)
    socket.on('close', () => { clearTimeout(timer); resolve(true) })
    socket.on('error', () => {})
  })

  it('closes a plain connection that sends part of a request head and stops', async () => {
    expect(await closedWithin('GET /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\n', 3000)).toBe(true)
  })

  it('closes a connection that sends nothing', async () => {
    expect(await closedWithin(null, 3000)).toBe(true)
  })
})

describe('the warning start prints for a cleartext dashboard (#977)', () => {
  const at = (bindHost: string, tls?: Config['dashboard']['tls']): Config => {
    const c = structuredClone(DEFAULT_CONFIG) as Config
    c.dashboard.bindHost = bindHost
    if (tls) c.dashboard.tls = tls
    return c
  }

  it('warns when the dashboard is reachable off this machine over plain HTTP', () => {
    const lines = dashboardCleartextWarning(at('0.0.0.0')).join('\n')
    expect(lines).toContain('plain HTTP')
    expect(lines).toContain('LLM_FW_DASHBOARD_TLS_CERT')
  })

  it('says nothing for a loopback dashboard, or one with TLS', () => {
    expect(dashboardCleartextWarning(at('127.0.0.1'))).toEqual([])
    expect(dashboardCleartextWarning(at('0.0.0.0', { certFile: 'c', keyFile: 'k' }))).toEqual([])
  })
})

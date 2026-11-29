import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDashboardServer } from '../../src/dashboard/server.js'
import { EventBus } from '../../src/dashboard/eventBus.js'
import { DEFAULT_CONFIG } from '../../src/config/config.js'
import { answersAsLlmFw } from '../../src/cli/portOwner.js'
import type { Config } from '../../src/types.js'

// #976. TCP loopback carries no user identity: on a machine with a second
// account, that account read every captured payload, the whitelist, and
// turned defenses off through POST /api/settings, all without a token. A
// loopback caller now presents the per-user local token, as a header, as
// or ?token=. The page itself is public and holds no data; it keeps the token
// in sessionStorage, which a cookie could not match: cookies ignore ports.
describe('dashboard: loopback callers present the local token (#976)', () => {
  const LOCAL = 'a'.repeat(48)
  let tempDir: string
  let server: http.Server
  let config: Config
  let bus: EventBus
  let port = 0

  type Reply = { status: number; body: string; headers: http.IncomingHttpHeaders }
  const send = (path: string, opts: { host?: string; method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string> = { ...opts.headers }
      if (opts.host !== undefined) headers.Host = opts.host
      if (opts.body) {
        headers['Content-Type'] = 'application/json'
        if (!headers.Origin) headers.Origin = `http://127.0.0.1:${port}`
      }
      const req = http.request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers, setHost: opts.host === undefined }, res => {
        let data = ''
        res.on('data', c => { data += c })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }))
      })
      req.on('error', reject)
      req.end(opts.body)
    })
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` })

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(join(tmpdir(), 'llm-fw-local-token-dash-'))
    process.env.LLM_FW_DIR = tempDir
    config = structuredClone(DEFAULT_CONFIG) as Config
    config.dashboard.port = 0
    bus = new EventBus(config.dashboard)
    server = createDashboardServer(config, bus, undefined as any, undefined, undefined, undefined, { localToken: LOCAL })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    port = (server.address() as { port: number }).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    delete process.env.LLM_FW_DIR
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it.each(['/api/events', '/api/whitelist', '/api/settings', '/api/events/export', '/api/status', '/metrics'])('refuses GET %s from loopback without the token', async (path) => {
    expect((await send(path)).status).toBe(401)
  })

  it('refuses a settings change from loopback without the token and leaves the setting alone', async () => {
    const before = config.dlp.enabled
    const res = await send('/api/settings', { method: 'POST', body: JSON.stringify({ dlp: !before }) })
    expect(res.status).toBe(401)
    expect(config.dlp.enabled).toBe(before)
  })

  it('refuses a false-positive mark from loopback without the token', async () => {
    expect((await send('/api/feedback', { method: 'POST', body: JSON.stringify({ eventId: 'x' }) })).status).toBe(401)
  })

  it('refuses a wrong token', async () => {
    expect((await send('/api/events', { headers: bearer('b'.repeat(48)) })).status).toBe(401)
  })

  it('admits the local token as Bearer, as the Basic password, and as ?token=', async () => {
    expect((await send('/api/events', { headers: bearer(LOCAL) })).status).toBe(200)
    const basic = Buffer.from(`llm-fw:${LOCAL}`).toString('base64')
    expect((await send('/api/events', { headers: { Authorization: `Basic ${basic}` } })).status).toBe(200)
    expect((await send(`/api/events?token=${LOCAL}`)).status).toBe(200)
  })

  it('does not admit the local token with a Host that is not loopback (a rebinding page)', async () => {
    expect((await send('/api/events', { host: `evil.example:${port}`, headers: bearer(LOCAL) })).status).toBe(401)
  })

  it('still serves the CA and the CRL to anyone', async () => {
    expect((await send('/ca.crt')).status).not.toBe(401)
    expect((await send('/crl')).status).not.toBe(401)
  })

  it('names llm-fw in its refusal, so start can still tell its own port from another program', async () => {
    const res = await send('/api/events')
    expect(res.status).toBe(401)
    expect(res.body).toContain('llm-fw')
    expect(res.headers['www-authenticate']).toMatch(/^Basic /)
    expect(await answersAsLlmFw(port)).toBe(true)
  })

  it('serves the page without the token, and the page holds none of the data the API guards', async () => {
    const marker = 'payload-marker-976-' + 'x'.repeat(8)
    bus.emit({ stage: 'heuristic', score: 90, similarity: 0, target: 't', method: 'POST', path: '/v1/messages', payload_preview: marker, payload_full: marker, action: 'blocked' })
    const res = await send('/')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/text\/html/)
    expect(res.body).not.toContain(marker)
    expect((await send('/api/events')).status).toBe(401)
  })

  it('sets no cookie: a cookie would go to every port on this host', async () => {
    const res = await send(`/?token=${LOCAL}`)
    expect(res.headers['set-cookie']).toBeUndefined()
    expect((await send('/api/events', { headers: bearer(LOCAL) })).headers['set-cookie']).toBeUndefined()
  })

  const mint = async (headers: Record<string, string>, host?: string): Promise<Reply> =>
    send('/api/session', { method: 'POST', body: '{}', headers, ...(host ? { host } : {}) })

  it('trades the local token for a session that opens the dashboard, as a header and as ?token=', async () => {
    const res = await mint(bearer(LOCAL))
    expect(res.status).toBe(200)
    const { session } = JSON.parse(res.body) as { session: string }
    expect(session).toMatch(/^[0-9a-f]{48}$/)
    expect(session).not.toBe(LOCAL)
    expect((await send('/api/events', { headers: bearer(session) })).status).toBe(200)
    expect((await send(`/api/events?token=${session}`)).status).toBe(200)
  })

  it('mints no session from a session, so a stolen one cannot be renewed', async () => {
    const { session } = JSON.parse((await mint(bearer(LOCAL))).body) as { session: string }
    expect((await mint(bearer(session))).status).toBe(403)
  })

  it('refuses a session minted from the local token when the Host is not loopback', async () => {
    const { session } = JSON.parse((await mint(bearer(LOCAL))).body) as { session: string }
    expect((await send('/api/events', { host: `evil.example:${port}`, headers: bearer(session) })).status).toBe(401)
  })

  it('mints nothing without a token, and nothing cross-origin', async () => {
    expect((await mint({})).status).toBe(401)
    const res = await send('/api/session', { method: 'POST', body: '{}', headers: { ...bearer(LOCAL), Origin: 'http://evil.example' } })
    expect(res.status).toBe(403)
    expect(res.body).not.toContain('session"')
  })

  it('ends a session after 12 hours', async () => {
    const { session } = JSON.parse((await mint(bearer(LOCAL))).body) as { session: string }
    const now = Date.now()
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 12 * 60 * 60 * 1000 + 1)
    try {
      expect((await send('/api/events', { headers: bearer(session) })).status).toBe(401)
    } finally {
      spy.mockRestore()
    }
  })

  it('leaves the Basic challenge out for the page, which asks for the token itself', async () => {
    const res = await send('/api/events', { headers: { 'X-Llm-Fw-Page': '1' } })
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toBeUndefined()
  })
})

describe('dashboard: no local token given (#976)', () => {
  it('trusts no loopback caller rather than every one', async () => {
    const config = structuredClone(DEFAULT_CONFIG) as Config
    const server = createDashboardServer(config, new EventBus(config.dashboard), undefined as any)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    try {
      const status = await new Promise<number>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/api/events' }, res => { res.resume(); resolve(res.statusCode ?? 0) }).on('error', reject)
      })
      expect(status).toBe(401)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

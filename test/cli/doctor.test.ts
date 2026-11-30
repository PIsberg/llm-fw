import { X509Certificate } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import {
  evaluateProbe,
  summarize,
  setEnvCmd,
  classifyCaTrust,
  caTrustStartupWarning,
  caExpiryStartupWarning,
  caValidityDays,
  trustStoreTool,
  certFingerprintSha1,
  parseStoreCaFingerprints,
  parseIphlpsvcRunning,
  parsePortRedirect,
  parseLoopbackHosts,
  parseRegQueryValue,
  parseProfileEnv,
  type DoctorProbe,
} from '../../src/cli/doctor.js'
import { issueInMemoryCA } from '../../src/proxy/certs.js'

/** A fully-healthy sinkhole probe on Windows; tests override single fields. */
function probe(overrides: Partial<DoctorProbe> = {}): DoctorProbe {
  return {
    os: 'win32',
    proxyPort: 8080,
    httpsPort: 8443,
    dashboardPort: 7731,
    mode: 'sinkhole',
    sinkholeActive: true,
    caCertPath: 'C:\\Users\\me\\.llm-fw\\ca.crt',
    running: true,
    pid: 4242,
    caCertExists: true,
    caTrusted: true,
    caStoreStale: false,
    caDaysLeft: 700,
    caLifetimeDays: 730,
    proxyListening: true,
    dashboardListening: true,
    sinkholeListening: true,
    httpsProxyEnv: 'http://127.0.0.1:8080',
    nodeExtraCaCertsEnv: 'C:\\Users\\me\\.llm-fw\\ca.crt',
    httpsProxyPersisted: 'http://127.0.0.1:8080',
    nodeExtraCaCertsPersisted: 'C:\\Users\\me\\.llm-fw\\ca.crt',
    missingHostsTargets: [],
    hostsTargetCount: 12,
    nodeVersion: 'v24.22.1',
    portRedirectPresent: true,
    iphlpsvcRunning: true,
    runtime: { pid: 4242, startedAt: '2026-10-15T20:00:00.000Z', enforcement: 'enforce', proxyUrl: 'http://127.0.0.1:8080', dashboardUrl: 'http://127.0.0.1:7731', gatewayUrl: null, sinkhole: true },
    ...overrides,
  }
}

const titles = (probeOverrides: Partial<DoctorProbe>) =>
  evaluateProbe(probe(probeOverrides)).map(c => c.title)
const find = (p: DoctorProbe, substr: string) =>
  evaluateProbe(p).find(c => c.title.includes(substr))

describe('evaluateProbe', () => {
  describe('Node.js runtime', () => {
    it('is ok on a Node line that carries the October 2026 security release', () => {
      const c = find(probe({ nodeVersion: 'v24.22.1' }), 'Node.js runtime')
      expect(c?.level).toBe('ok')
      expect(c?.title).toContain('v24.22.1')
    })

    it('warns, naming the patched version, when the runtime is behind', () => {
      const c = find(probe({ nodeVersion: 'v26.8.2' }), 'Node.js runtime')
      expect(c?.level).toBe('warn')
      expect(c?.title).toContain('26.12.1')
      expect(c?.fix?.[0]).toContain('26.12.1')
    })
  })

  it('reports a fully healthy sinkhole setup with no failures', () => {
    const checks = evaluateProbe(probe())
    const s = summarize(checks)
    expect(s.fail).toBe(0)
    expect(s.healthy).toBe(true)
    expect(checks.every(c => c.level === 'ok' || c.level === 'info')).toBe(true)
  })

  it('fails when the process is not running and suggests setup/start', () => {
    const c = find(probe({ running: false, pid: null, proxyListening: false, sinkholeListening: false, dashboardListening: false }), 'process not running')
    expect(c?.level).toBe('fail')
    expect(c?.fix?.join(' ')).toContain('llm-fw start')
  })

  it('does not probe listeners when the process is down (no listener checks emitted)', () => {
    const t = titles({ running: false, pid: null, proxyListening: false, sinkholeListening: false })
    expect(t.some(x => x.includes('Proxy listening'))).toBe(false)
    expect(t.some(x => x.includes('Sinkhole TLS server'))).toBe(false)
  })

  describe('Windows iphlpsvc', () => {
    it('fails with the start commands when iphlpsvc is stopped', () => {
      const c = find(probe({ iphlpsvcRunning: false }), 'iphlpsvc')
      expect(c?.level).toBe('fail')
      expect(c?.fix?.join('\n')).toContain('net start iphlpsvc')
      expect(c?.fix?.join('\n')).toContain('sc config iphlpsvc start= auto')
    })

    it('ticks iphlpsvc when running', () => {
      expect(find(probe({ iphlpsvcRunning: true }), 'iphlpsvc')?.level).toBe('ok')
    })

    it('is not checked on non-Windows or in proxy mode', () => {
      // Linux is still sinkhole, but iphlpsvc is Windows-only.
      expect(titles({ os: 'linux' }).some(x => x.includes('iphlpsvc'))).toBe(false)
      expect(evaluateProbe(probe({ sinkholeActive: false, mode: 'proxy' })).some(c => c.title.includes('iphlpsvc'))).toBe(false)
    })
  })

  describe('HTTPS_PROXY (mode-aware)', () => {
    it('is required in proxy mode — fails when unset', () => {
      const c = find(probe({ mode: 'proxy', sinkholeActive: false, httpsProxyEnv: null, httpsProxyPersisted: null }), 'HTTPS_PROXY')
      expect(c?.level).toBe('fail')
      expect(c?.fix?.[0]).toContain('HTTPS_PROXY')
    })

    it('is optional in sinkhole mode — only informational when unset', () => {
      expect(find(probe({ httpsProxyEnv: null }), 'HTTPS_PROXY')?.level).toBe('info')
    })

    it('ticks when set to the right proxy regardless of trailing slash', () => {
      expect(find(probe({ mode: 'proxy', sinkholeActive: false, httpsProxyEnv: 'http://127.0.0.1:8080/' }), 'HTTPS_PROXY')?.level).toBe('ok')
    })

    it('honors a non-default proxy port', () => {
      const c = find(probe({ mode: 'proxy', sinkholeActive: false, proxyPort: 9000, httpsProxyEnv: 'http://127.0.0.1:8080' }), 'HTTPS_PROXY')
      expect(c?.level).toBe('fail') // env points at the old port
      expect(c?.fix?.[0]).toContain('9000')
    })
  })

  // Setup persists the variables for NEW terminals. Run doctor in the terminal
  // setup ran in (the natural first-run order: setup, start, doctor) and the
  // process env has neither: it failed with "re-run setup", which cannot help.
  describe('variables set for new terminals but not this one', () => {
    const proxyOnly = { mode: 'proxy' as const, sinkholeActive: false }

    it('warns, not fails, and says to open a new terminal when HTTPS_PROXY is persisted', () => {
      const c = find(probe({ ...proxyOnly, httpsProxyEnv: null }), 'HTTPS_PROXY')
      expect(c?.level).toBe('warn')
      expect(c?.title).toMatch(/new terminals/)
      expect(c?.fix?.join('\n')).toMatch(/open a new terminal/i)
      expect(c?.fix?.join('\n')).not.toMatch(/re-run/)
      expect(summarize(evaluateProbe(probe({ ...proxyOnly, httpsProxyEnv: null, nodeExtraCaCertsEnv: null }))).healthy).toBe(true)
    })

    it('still fails when the persisted HTTPS_PROXY points at another port', () => {
      expect(find(probe({ ...proxyOnly, httpsProxyEnv: null, httpsProxyPersisted: 'http://127.0.0.1:9999' }), 'HTTPS_PROXY')?.level).toBe('fail')
    })

    it('still fails when nothing was persisted', () => {
      expect(find(probe({ ...proxyOnly, httpsProxyEnv: null, httpsProxyPersisted: null }), 'HTTPS_PROXY')?.level).toBe('fail')
    })

    it('says NODE_EXTRA_CA_CERTS is set for new terminals instead of telling the user to re-run setup', () => {
      const c = find(probe({ nodeExtraCaCertsEnv: null }), 'NODE_EXTRA_CA_CERTS')
      expect(c?.level).toBe('warn')
      expect(c?.title).toMatch(/new terminals/)
      expect(c?.fix?.join('\n')).not.toMatch(/re-run/)
    })
  })

  describe('NODE_EXTRA_CA_CERTS', () => {
    it('warns when unset', () => {
      expect(find(probe({ nodeExtraCaCertsEnv: null }), 'NODE_EXTRA_CA_CERTS')?.level).toBe('warn')
    })

    it('matches the CA path case-insensitively / slash-insensitively on Windows', () => {
      const c = find(probe({ nodeExtraCaCertsEnv: 'c:/users/me/.llm-fw/ca.crt' }), 'NODE_EXTRA_CA_CERTS')
      expect(c?.level).toBe('ok')
    })

    it('warns when pointing at the wrong file', () => {
      expect(find(probe({ nodeExtraCaCertsEnv: 'C:\\other\\ca.crt' }), 'NODE_EXTRA_CA_CERTS')?.level).toBe('warn')
    })

    it('is case-sensitive on POSIX', () => {
      const c = find(probe({ os: 'linux', caCertPath: '/home/me/.llm-fw/ca.crt', nodeExtraCaCertsEnv: '/home/ME/.llm-fw/ca.crt' }), 'NODE_EXTRA_CA_CERTS')
      expect(c?.level).toBe('warn')
    })
  })

  describe('hosts file and port redirect (sinkhole)', () => {
    it('fails listing missing provider entries', () => {
      const c = find(probe({ missingHostsTargets: ['api.anthropic.com', 'api.openai.com'] }), 'Hosts file missing')
      expect(c?.level).toBe('fail')
      expect(c?.detail).toContain('api.anthropic.com')
      expect(c?.fix?.[0]).toContain('llm-fw setup')
    })

    it('fails when the port redirect is absent', () => {
      expect(find(probe({ portRedirectPresent: false }), 'Port redirect missing')?.level).toBe('fail')
    })

    it('is informational when the redirect state is indeterminate (not elevated)', () => {
      const c = find(probe({ portRedirectPresent: null }), 'Port redirect state could not be determined')
      expect(c?.level).toBe('info')
      expect(c?.fix?.[0]).toContain('portproxy show all')
    })

    it('skips all sinkhole checks in proxy-only mode', () => {
      const t = titles({ mode: 'proxy', sinkholeActive: false })
      expect(t.some(x => x.includes('Hosts file'))).toBe(false)
      expect(t.some(x => x.includes('Port redirect'))).toBe(false)
      expect(t.some(x => x.includes('Sinkhole TLS server'))).toBe(false)
    })
  })

  describe('CA trust', () => {
    it('warns with a per-OS install command when untrusted', () => {
      expect(find(probe({ os: 'darwin', caTrusted: false }), 'CA not found')?.fix?.[0]).toContain('security add-trusted-cert')
      expect(find(probe({ os: 'linux', caTrusted: false }), 'CA not found')?.fix?.[0]).toContain('update-ca-certificates')
      expect(find(probe({ os: 'win32', caTrusted: false }), 'CA not found')?.fix?.[0]).toContain('certutil -addstore')
    })

    it('offers the no-admin user-store install on Windows', () => {
      const fix = find(probe({ os: 'win32', caTrusted: false }), 'CA not found')?.fix ?? []
      expect(fix.some(f => f.includes('certutil -user -addstore'))).toBe(true)
    })

    it('names the clients an untrusted CA breaks, with the error Go tools print (#689)', () => {
      const c = find(probe({ caTrusted: false }), 'CA not found')
      expect(c?.detail).toContain('agy')
      expect(c?.detail).toContain('certificate signed by unknown authority')
    })

    it('is informational when trust cannot be determined', () => {
      expect(find(probe({ caTrusted: null }), 'CA trust state could not be verified')?.level).toBe('info')
    })

    it('warns when the trust store holds a rotated-out CA (signature-failure footgun)', () => {
      const c = find(probe({ caTrusted: false, caStoreStale: true }), 'rotated-out')
      expect(c?.level).toBe('warn')
      expect(c?.fix?.[0]).toContain('certutil -addstore')
      expect(c?.fix?.some(f => /NODE_EXTRA_CA_CERTS/.test(f))).toBe(true)
      expect(c?.detail).toContain('certificate signed by unknown authority')
    })

    it('reports a store holding only a rotated-out CA once, and never as trusted (#689)', () => {
      // The live failure: doctor ticked "CA trusted" and warned about the
      // rotation in the same run, and agy failed TLS behind the tick.
      const caChecks = titles({ caTrusted: false, caStoreStale: true }).filter(t => /\bCA\b/.test(t) && !t.includes('certificate present'))
      expect(caChecks).toEqual(['OS trust store holds a different (rotated-out) llm-fw CA than the one on disk'])
    })

    it('does not warn about an old CA left beside the current one', () => {
      expect(find(probe({ caTrusted: true, caStoreStale: true }), 'CA trusted')?.level).toBe('ok')
      expect(titles({ caTrusted: true, caStoreStale: true }).some(t => t.includes('rotated-out'))).toBe(false)
    })

    it('stays quiet when the store CA matches or is undeterminable', () => {
      expect(titles({ caStoreStale: false }).some(t => t.includes('rotated-out'))).toBe(false)
      expect(titles({ caStoreStale: null }).some(t => t.includes('rotated-out'))).toBe(false)
    })
  })
})

describe('setEnvCmd', () => {
  it('emits PowerShell syntax on Windows and export on POSIX', () => {
    expect(setEnvCmd('win32', 'HTTPS_PROXY', 'http://127.0.0.1:8080')).toContain('$env:HTTPS_PROXY="http://127.0.0.1:8080"')
    expect(setEnvCmd('linux', 'HTTPS_PROXY', 'http://127.0.0.1:8080')).toBe('export HTTPS_PROXY="http://127.0.0.1:8080"')
  })
})

describe('summarize', () => {
  it('counts levels and is healthy only with zero failures', () => {
    const s = summarize([
      { level: 'ok', title: 'a' },
      { level: 'ok', title: 'b' },
      { level: 'warn', title: 'c' },
      { level: 'info', title: 'd' },
    ])
    expect(s).toMatchObject({ ok: 2, warn: 1, info: 1, fail: 0, healthy: true })
  })

  it('is unhealthy when any check fails (warnings alone do not)', () => {
    expect(summarize([{ level: 'warn', title: 'w' }]).healthy).toBe(true)
    expect(summarize([{ level: 'fail', title: 'f' }]).healthy).toBe(false)
  })
})

describe('parseIphlpsvcRunning (sc query iphlpsvc)', () => {
  const running = `
SERVICE_NAME: iphlpsvc
        TYPE               : 20  WIN32_SHARE_PROCESS
        STATE              : 4  RUNNING
                                (STOPPABLE, NOT_PAUSABLE, ACCEPTS_SHUTDOWN)
        WIN32_EXIT_CODE    : 0  (0x0)`
  const stopped = `
SERVICE_NAME: iphlpsvc
        TYPE               : 20  WIN32_SHARE_PROCESS
        STATE              : 1  STOPPED
        WIN32_EXIT_CODE    : 1077  (0x435)`

  it('detects the RUNNING state', () => {
    expect(parseIphlpsvcRunning(running)).toBe(true)
  })
  it('reports stopped as not running (the STOPPABLE hint must not count)', () => {
    expect(parseIphlpsvcRunning(stopped)).toBe(false)
  })
  it('handles empty/garbage output', () => {
    expect(parseIphlpsvcRunning('')).toBe(false)
  })
})

describe('classifyCaTrust', () => {
  // Two generations of the CA: same subject, different keys, as setup makes
  // when it replaces one. The dump is certutil -store Root's real layout.
  const current = certFingerprintSha1(issueInMemoryCA().cert)
  const rotatedOut = certFingerprintSha1(issueInMemoryCA().cert)
  const block = (n: number, fp: string | null) => [
    `================ Certificate ${n} ================`,
    'Serial Number: 2a777960890ffe72cc50fd4d0e6269d8',
    'Issuer: O=llm-fw, CN=llm-fw Local CA',
    'Subject: O=llm-fw, CN=llm-fw Local CA',
    'Root Certificate: Subject matches Issuer',
    `Cert Hash(sha1): ${fp}`,
  ].join('\n')
  const store = (...fps: (string | null)[]) => parseStoreCaFingerprints('win32', fps.map((f, i) => block(i, f)).join('\n\n'))

  it('is untrusted and stale when the store holds only a rotated-out CA (#689)', () => {
    expect(current).not.toBe(rotatedOut)
    expect(classifyCaTrust(current, store(rotatedOut))).toEqual({ trusted: false, stale: true })
  })

  it('is trusted when the store holds the CA on disk, with or without an old one', () => {
    expect(classifyCaTrust(current, store(current))).toEqual({ trusted: true, stale: false })
    expect(classifyCaTrust(current, store(rotatedOut, current))).toEqual({ trusted: true, stale: true })
  })

  it('is untrusted and not stale when the store holds no llm-fw CA', () => {
    expect(classifyCaTrust(current, [])).toEqual({ trusted: false, stale: false })
  })

  it('is undeterminable without a CA on disk or a readable store', () => {
    expect(classifyCaTrust(null, store(current))).toEqual({ trusted: null, stale: null })
    expect(classifyCaTrust(current, null)).toEqual({ trusted: null, stale: null })
  })
})

describe('certFingerprintSha1', () => {
  const pem = issueInMemoryCA().cert
  // The thumbprint certutil and `security -Z` print: SHA-1 over the DER bytes,
  // which Node's X509Certificate reports as colon-separated upper-case hex.
  const thumbprint = new X509Certificate(pem).fingerprint.replace(/:/g, '').toLowerCase()

  it('returns null for non-certificate input', () => {
    expect(certFingerprintSha1('not a pem')).toBeNull()
  })

  it('returns null for a PEM block whose body is not a certificate', () => {
    const fake = [
      '-----BEGIN CERTIFICATE-----',
      'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtest',
      '-----END CERTIFICATE-----',
    ].join('\n')
    expect(certFingerprintSha1(fake)).toBeNull()
  })

  it('is the trust-store thumbprint of the certificate, lowercase hex', () => {
    expect(certFingerprintSha1(pem)).toBe(thumbprint)
    expect(thumbprint).toMatch(/^[0-9a-f]{40}$/)
  })

  it('does not change with CRLF line endings or text around the block', () => {
    expect(certFingerprintSha1(pem.replace(/\n/g, '\r\n'))).toBe(thumbprint)
    expect(certFingerprintSha1(`# llm-fw CA\n${pem}\ntrailing`)).toBe(thumbprint)
  })
})

describe('parseStoreCaFingerprints', () => {
  it('extracts only llm-fw CA hashes from a Windows certutil -store dump', () => {
    const dump = [
      '================ Certificate 0 ================',
      'Subject: CN=DigiCert Global Root',
      'Cert Hash(sha1): aa aa aa aa',
      '================ Certificate 1 ================',
      'Subject: CN=llm-fw Local CA, O=llm-fw',
      'Cert Hash(sha1): 1b 2c 3d 4e 5f',
    ].join('\n')
    expect(parseStoreCaFingerprints('win32', dump)).toEqual(['1b2c3d4e5f'])
  })

  it('is null when an llm-fw CA is listed without a readable hash (localised certutil)', () => {
    const dump = [
      '================ Zertifikat 1 ================',
      'Antragsteller: CN=llm-fw Local CA, O=llm-fw',
      'Zertifikathash(sha1): 1b 2c 3d 4e 5f',
    ].join('\n')
    expect(parseStoreCaFingerprints('win32', dump)).toBeNull()
  })

  it('parses macOS security find-certificate -Z hashes (already CA-filtered)', () => {
    const out = 'SHA-1 hash: A1B2C3\nkeychain: "/Library/..."\nSHA-1 hash: D4E5F6'
    expect(parseStoreCaFingerprints('darwin', out)).toEqual(['a1b2c3', 'd4e5f6'])
  })
})

describe('parsePortRedirect', () => {
  it('matches a Windows netsh portproxy row carrying both 443 and the https port', () => {
    const netsh = `
Listen on ipv4:             Connect to ipv4:

Address         Port        Address         Port
--------------- ----------  --------------- ----------
127.0.0.1       443         127.0.0.1       8443
::1             443         127.0.0.1       8443`
    expect(parsePortRedirect('win32', netsh, 8443)).toBe(true)
    expect(parsePortRedirect('win32', netsh, 9999)).toBe(false) // wrong target port
    expect(parsePortRedirect('win32', '', 8443)).toBe(false)    // no rules
  })

  it('does not match when 443 and the https port are on unrelated rows (Windows)', () => {
    const split = `
127.0.0.1       443         127.0.0.1       5000
127.0.0.1       9000        127.0.0.1       8443`
    expect(parsePortRedirect('win32', split, 8443)).toBe(false)
  })

  it('matches a macOS pf rdr rule', () => {
    const pf = 'rdr pass on lo0 inet proto tcp from any to 127.0.0.1 port = 443 -> 127.0.0.1 port 8443'
    expect(parsePortRedirect('darwin', pf, 8443)).toBe(true)
    expect(parsePortRedirect('darwin', pf, 8444)).toBe(false)
    expect(parsePortRedirect('darwin', 'No ALTQ support in kernel', 8443)).toBe(false)
  })

  it('matches a Linux iptables REDIRECT rule', () => {
    const ipt = '-A OUTPUT -o lo -p tcp -m tcp --dport 443 -j REDIRECT --to-ports 8443'
    expect(parsePortRedirect('linux', ipt, 8443)).toBe(true)
    expect(parsePortRedirect('linux', ipt, 8444)).toBe(false)
    expect(parsePortRedirect('linux', '-P OUTPUT ACCEPT', 8443)).toBe(false)
  })
})

describe('parseLoopbackHosts', () => {
  const hosts = `
127.0.0.1 localhost
# llm-fw sinkhole
127.0.0.1 api.anthropic.com
127.0.0.1 api.openai.com generativelanguage.googleapis.com
::1 api.cohere.com
10.0.0.5 internal.example.com
127.0.0.1 api.mistral.ai # inline comment after host`

  it('collects every hostname mapped to 127.0.0.1 / ::1', () => {
    const set = parseLoopbackHosts(hosts)
    expect(set.has('api.anthropic.com')).toBe(true)
    expect(set.has('api.openai.com')).toBe(true)
    expect(set.has('generativelanguage.googleapis.com')).toBe(true) // 2nd host on a line
    expect(set.has('api.cohere.com')).toBe(true)                    // ::1
    expect(set.has('api.mistral.ai')).toBe(true)                    // host before inline comment
  })

  it('ignores comments and non-loopback mappings', () => {
    const set = parseLoopbackHosts(hosts)
    expect(set.has('internal.example.com')).toBe(false) // mapped to 10.0.0.5
    expect(set.has('llm-fw')).toBe(false)               // part of the comment marker
  })

  it('does not treat regex metacharacters in a host as a pattern (no injection)', () => {
    // A bogus hosts entry containing regex specials must be matched literally,
    // never compiled as a pattern.
    const weird = '127.0.0.1 a.b\\c+(d)|e.com'
    const set = parseLoopbackHosts(weird)
    expect(set.has('a.b\\c+(d)|e.com')).toBe(true)
    expect(set.has('axbxcd')).toBe(false)
  })

  it('returns an empty set for empty input', () => {
    expect(parseLoopbackHosts('').size).toBe(0)
  })
})

describe('parseRegQueryValue', () => {
  it('reads the value from `reg query HKCU\\Environment /v NAME`', () => {
    const out = '\r\nHKEY_CURRENT_USER\\Environment\r\n    HTTPS_PROXY    REG_SZ    http://127.0.0.1:8080\r\n\r\n'
    expect(parseRegQueryValue(out, 'HTTPS_PROXY')).toBe('http://127.0.0.1:8080')
  })

  it('keeps spaces inside a REG_EXPAND_SZ path', () => {
    const out = 'HKEY_CURRENT_USER\\Environment\r\n    NODE_EXTRA_CA_CERTS    REG_EXPAND_SZ    C:\\Users\\Jane Doe\\.llm-fw\\ca.crt\r\n'
    expect(parseRegQueryValue(out, 'NODE_EXTRA_CA_CERTS')).toBe('C:\\Users\\Jane Doe\\.llm-fw\\ca.crt')
  })

  it('returns null when the value is absent', () => {
    expect(parseRegQueryValue('ERROR: The system was unable to find the specified registry key or value.', 'HTTPS_PROXY')).toBeNull()
  })
})

describe('parseProfileEnv', () => {
  it('reads the block llm-fw setup appends, expanding $HOME', () => {
    const text = 'export PATH=/bin\n# llm-fw env\nexport HTTPS_PROXY=http://127.0.0.1:8080\nexport NO_PROXY=localhost\nexport NODE_EXTRA_CA_CERTS="$HOME/.llm-fw/ca.crt"\n'
    expect(parseProfileEnv(text, '/home/u')).toEqual({
      httpsProxy: 'http://127.0.0.1:8080',
      nodeExtraCaCerts: '/home/u/.llm-fw/ca.crt',
    })
  })

  it('returns nulls for a profile without the variables', () => {
    expect(parseProfileEnv('export PATH=/bin\n', '/home/u')).toEqual({ httpsProxy: null, nodeExtraCaCerts: null })
  })
})

// #320: doctor said nothing about a process started with --observe or
// --gateway, the flags that exist only in its memory.
describe('evaluateProbe — what the running process recorded', () => {
  const runtime = probe().runtime!

  it('warns that an observe-mode process blocks nothing', () => {
    const check = find(probe({ runtime: { ...runtime, enforcement: 'observe' } }), 'Enforcement')
    expect(check?.level).toBe('warn')
    expect(check?.title).toContain('observe (nothing is blocked)')
  })

  it('reports an enforcing process as ok', () => {
    expect(find(probe(), 'Enforcement')?.level).toBe('ok')
  })

  it('names the gateway URL when one is listening', () => {
    const check = find(probe({ runtime: { ...runtime, gatewayUrl: 'http://127.0.0.1:8081' } }), 'Gateway')
    expect(check?.title).toContain('http://127.0.0.1:8081')
  })

  it('says nothing about enforcement when the process is not running', () => {
    expect(find(probe({ running: false, runtime: null }), 'Enforcement')).toBeUndefined()
  })
})

// `llm-fw start` says so itself (#775): the CA had been replaced by a
// non-elevated setup, only `doctor` knew, and the first sign was Antigravity
// failing its own startup check with "certificate signed by unknown authority".
describe('caTrustStartupWarning', () => {
  const ca = 'C:\\Users\\u\\.llm-fw\\ca.crt'

  it('says nothing when the CA on disk is in the OS trust store', () => {
    expect(caTrustStartupWarning('win32', ca, { trusted: true, stale: false })).toEqual([])
    expect(caTrustStartupWarning('win32', ca, { trusted: true, stale: true })).toEqual([])
  })

  it('says nothing when the store could not be read', () => {
    expect(caTrustStartupWarning('win32', ca, { trusted: null, stale: null })).toEqual([])
  })

  it('names the failure a Go client reports and the command that fixes it, when the store holds only a rotated-out CA', () => {
    const text = caTrustStartupWarning('win32', ca, { trusted: false, stale: true }).join('\n')
    expect(text).toContain('older llm-fw CA')
    expect(text).toContain('certificate signed by unknown authority')
    expect(text).toContain(`certutil -addstore -f Root "${ca}"`)
    expect(text).toContain(`certutil -user -addstore -f Root "${ca}"`)
  })

  it('warns on a desktop OS whose store has no llm-fw CA at all', () => {
    expect(caTrustStartupWarning('win32', ca, { trusted: false, stale: false }).join('\n')).toContain('certutil -addstore')
    expect(caTrustStartupWarning('darwin', '/Users/u/.llm-fw/ca.crt', { trusted: false, stale: false }).join('\n'))
      .toContain('security add-trusted-cert')
  })

  it('stays quiet on Linux with no installed copy: a container or server whose clients trust the CA another way', () => {
    expect(caTrustStartupWarning('linux', '/root/.llm-fw/ca.crt', { trusted: false, stale: false })).toEqual([])
  })

  it('warns on Linux when the installed copy is a rotated-out CA', () => {
    expect(caTrustStartupWarning('linux', '/home/u/.llm-fw/ca.crt', { trusted: false, stale: true }).join('\n'))
      .toContain('update-ca-certificates')
  })
})

// start now reads the trust store on every run, in whatever directory the user
// is in. The store tool is named by absolute path so nothing in that directory
// or earlier on PATH can stand in for it.
describe('trustStoreTool', () => {
  it('is certutil.exe under the Windows system directory', () => {
    expect(trustStoreTool('win32', { SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\certutil.exe')
  })

  it('falls back to C:\\Windows when SystemRoot is unset or not an absolute path', () => {
    expect(trustStoreTool('win32', {})).toBe('C:\\Windows\\System32\\certutil.exe')
    expect(trustStoreTool('win32', { SystemRoot: 'Win' })).toBe('C:\\Windows\\System32\\certutil.exe')
    expect(trustStoreTool('win32', { SystemRoot: '.' })).toBe('C:\\Windows\\System32\\certutil.exe')
  })

  it('is /usr/bin/security on macOS, and nothing on Linux, which reads a file', () => {
    expect(trustStoreTool('darwin', {})).toBe('/usr/bin/security')
    expect(trustStoreTool('linux', {})).toBeNull()
  })
})

// #980: the CA lives two years now, and one issued before that lives ten.
describe('CA lifetime checks (#980)', () => {
  it('fails on an expired CA, with setup as the fix', () => {
    const c = find(probe({ caDaysLeft: -3 }), 'CA certificate expired')
    expect(c?.level).toBe('fail')
    expect(c?.fix).toEqual(['llm-fw setup'])
  })

  it('warns when the CA expires within 30 days, with setup as the fix', () => {
    const c = find(probe({ caDaysLeft: 12 }), 'CA certificate expires in 12 days')
    expect(c?.level).toBe('warn')
    expect(c?.fix?.[0]).toBe('llm-fw setup')
  })

  it('warns on a CA issued for longer than two years, naming --renew-ca', () => {
    const c = find(probe({ caDaysLeft: 3000, caLifetimeDays: 3652 }), 'valid for 10 years')
    expect(c?.level).toBe('warn')
    expect(c?.fix?.join('\n')).toContain('llm-fw setup --renew-ca')
  })

  it('adds nothing for a two-year CA with time left, or when there is no CA to read', () => {
    const lifetime = (t: string) => /expire|valid for/.test(t)
    expect(titles({}).filter(lifetime)).toEqual([])
    expect(titles({ caDaysLeft: null, caLifetimeDays: null }).filter(lifetime)).toEqual([])
  })

  it('measures a freshly issued CA as two years with all of it left', () => {
    const v = caValidityDays(issueInMemoryCA().cert)
    expect(v?.lifetimeDays).toBeGreaterThanOrEqual(730)
    expect(v?.lifetimeDays).toBeLessThanOrEqual(731)
    expect(v!.daysLeft).toBeGreaterThan(729)
    expect(caValidityDays('not a certificate')).toBeNull()
  })
})

describe('caExpiryStartupWarning (#980)', () => {
  it('is silent with more than 30 days left, or when the CA cannot be read', () => {
    expect(caExpiryStartupWarning(31)).toEqual([])
    expect(caExpiryStartupWarning(null)).toEqual([])
  })

  it('warns before the CA expires and after, naming setup', () => {
    expect(caExpiryStartupWarning(5).join('\n')).toMatch(/expires in 5 days[\s\S]*llm-fw setup/)
    expect(caExpiryStartupWarning(-1).join('\n')).toMatch(/expired[\s\S]*llm-fw setup/)
  })
})

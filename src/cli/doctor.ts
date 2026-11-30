import fs from 'node:fs'
import { PF_ANCHOR } from './portRedirect.js'
import net from 'node:net'
import crypto from 'node:crypto'
import { join } from 'node:path'
import { homedir, platform } from 'node:os'
import { getLlmFwDir } from '../config/paths.js'
import { execFileSync } from 'node:child_process'
import { systemTool } from '../systemTool.js'
import { loadConfig } from '../config/config.js'
import { licenseStatus, type LicenseStatus } from '../license/status.js'
import { isKeygenConfigured, isOfflineLicenseConfigured } from '../license/account.js'
import { statusLine, UNLICENSED_NOTICE, COMMERCIAL_URL, CONTACT_EMAIL } from './license.js'
import { enforcementLine, readRuntimeState, type RuntimeState } from './runtimeState.js'
import { nodeRuntimeAdvisory, PATCHED_NODE } from './nodeAdvisory.js'
import { CA_LIFETIME_YEARS, CA_RENEW_WITHIN_DAYS } from '../proxy/certs.js'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * `llm-fw doctor` — diagnose whether the interception environment is set up
 * correctly and, for anything that isn't, print the exact command to fix it.
 *
 * The OS-touching probe (reading files, querying services, checking ports) is
 * kept separate from the pure `evaluateProbe` decision logic so the latter can
 * be unit-tested without spawning processes or depending on the host's state.
 */

export type OS = 'win32' | 'darwin' | 'linux'
export type CheckLevel = 'ok' | 'fail' | 'warn' | 'info'

export interface CheckResult {
  level: CheckLevel
  title: string
  detail?: string | undefined
  /** Commands / instructions to remediate, shown indented under the check. */
  fix?: string[]
}

/** A snapshot of the host facts the checks reason about. */
export interface DoctorProbe {
  os: OS
  proxyPort: number
  httpsPort: number
  dashboardPort: number
  mode: 'proxy' | 'sinkhole'
  /** True when sinkhole coverage is expected (config mode or hosts-file marker). */
  sinkholeActive: boolean
  caCertPath: string
  running: boolean
  pid: number | null
  caCertExists: boolean
  /**
   * true = the CA on disk, matched by SHA-1 fingerprint, is in the OS trust
   * store; false = it is not; null = couldn't determine. A different llm-fw CA
   * with the same subject does not count: it was once read as trusted, and
   * every client that reads the OS store failed TLS behind a green tick (#689).
   */
  caTrusted: boolean | null
  /**
   * true  = the trust store holds an llm-fw CA whose fingerprint differs from
   *         ~/.llm-fw/ca.crt (the CA was rotated and the store kept the old
   *         one). false = it holds only the current one or none. null =
   *         undeterminable.
   */
  caStoreStale: boolean | null
  /** Whole days until the CA on disk expires, negative once it has; null = no CA or unreadable (#980). */
  caDaysLeft: number | null
  /** Whole days from the CA's notBefore to its notAfter; null = no CA or unreadable (#980). */
  caLifetimeDays: number | null
  proxyListening: boolean
  dashboardListening: boolean
  sinkholeListening: boolean
  httpsProxyEnv: string | null
  nodeExtraCaCertsEnv: string | null
  /**
   * The values persisted for NEW terminals (Windows HKCU\Environment, or the
   * block setup appends to a shell profile). null = not persisted / unknown.
   * Lets doctor tell "this terminal predates setup" from "never set up".
   */
  httpsProxyPersisted: string | null
  nodeExtraCaCertsPersisted: string | null
  /** Target provider hosts NOT redirected to 127.0.0.1 in the hosts file. */
  missingHostsTargets: string[]
  hostsTargetCount: number
  /** true = redirect rule present, false = absent, null = couldn't determine. */
  portRedirectPresent: boolean | null
  /** Windows only: IP Helper service running (required for portproxy). */
  iphlpsvcRunning: boolean | null
  /** What the running process recorded at startup (`--observe`, `--gateway`); null if none. */
  runtime: RuntimeState | null
  /** `process.version` of the Node.js running doctor, which is also the one `start` would use. */
  nodeVersion: string
}

// ── pure helpers ────────────────────────────────────────────────────────────

function normalizeUrl(u: string | null): string {
  return (u ?? '').trim().replace(/(?<!\/)\/+$/, '').toLowerCase()
}

function samePath(a: string, b: string, os: OS): boolean {
  const norm = (s: string) => s.trim().replace(/[\\/]+/g, '/').replace(/(?<!\/)\/+$/, '')
  const x = norm(a)
  const y = norm(b)
  return os === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

/** Per-OS command to set an environment variable for the current session. */
export function setEnvCmd(os: OS, name: string, value: string): string {
  return os === 'win32'
    ? `$env:${name}="${value}"   # PowerShell (use setx for a permanent value)`
    : `export ${name}="${value}"`
}

function caTrustFix(os: OS, caCertPath: string): string[] {
  if (os === 'win32') {
    return [
      `certutil -addstore -f Root "${caCertPath}"   # run elevated`,
      `certutil -user -addstore -f Root "${caCertPath}"   # without admin, this user only; Windows asks you to confirm`,
    ]
  }
  if (os === 'darwin') return [`security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${caCertPath}"`]
  return [`sudo cp "${caCertPath}" /usr/local/share/ca-certificates/llm-fw-ca.crt && sudo update-ca-certificates`]
}

/** Which clients an untrusted CA breaks, and how the failure reads in each. */
const OS_STORE_CLIENTS =
  'Node.js tools trust the CA through NODE_EXTRA_CA_CERTS. Tools that read the OS trust store fail TLS until it is there:\n' +
  'Go tools such as Antigravity (agy) report "x509: certificate signed by unknown authority"; curl, Python and browsers reject the certificate too.'

function elevatedSetup(os: OS): string {
  return os === 'win32'
    ? 'Run your terminal as Administrator, then: llm-fw setup'
    : 'sudo llm-fw setup'
}

function redirectName(os: OS, httpsPort: number): string {
  if (os === 'win32') return `netsh portproxy 127.0.0.1:443 → ${httpsPort}`
  if (os === 'darwin') return `pf rdr lo0:443 → ${httpsPort}`
  return `iptables REDIRECT :443 → ${httpsPort}`
}

function redirectShowCmd(os: OS): string {
  if (os === 'win32') return 'netsh interface portproxy show all'
  if (os === 'darwin') return `sudo pfctl -a ${PF_ANCHOR} -s nat`
  return 'sudo iptables -t nat -S OUTPUT'
}

// ── pure evaluation ───────────────────────────────────────────────────────────

/**
 * Turn a host snapshot into an ordered list of check results. Mode-aware:
 * HTTPS_PROXY is required in proxy mode but optional under the sinkhole;
 * hosts-file / port-redirect / iphlpsvc checks only apply when the sinkhole
 * is active.
 */
export function evaluateProbe(p: DoctorProbe): CheckResult[] {
  const checks: CheckResult[] = []
  const proxyUrl = `http://127.0.0.1:${p.proxyPort}`

  // Process
  checks.push(p.running
    ? { level: 'ok', title: `llm-fw process running (PID ${p.pid ?? '?'})` }
    : { level: 'fail', title: 'llm-fw process not running', fix: ['llm-fw setup   # if not yet configured', 'llm-fw start'] })

  // How it was started: flags that live only in the process's memory (#320).
  if (p.running && p.runtime) {
    checks.push(p.runtime.enforcement === 'observe'
      ? { level: 'warn', title: `Enforcement: ${enforcementLine(p.runtime)}`, fix: ['llm-fw start   # without --observe, to enforce'] }
      : { level: 'ok', title: `Enforcement: ${enforcementLine(p.runtime)}` })
    if (p.runtime.gatewayUrl) checks.push({ level: 'info', title: `Gateway listening at ${p.runtime.gatewayUrl}` })
  }

  // The runtime itself: the proxy decompresses and TLS-verifies upstream
  // responses on Node's own code, so a Node behind a security release is a
  // hole no llm-fw setting closes.
  const advisory = nodeRuntimeAdvisory(p.nodeVersion)
  const wanted = PATCHED_NODE[parseInt(p.nodeVersion.replace(/^v/, ''), 10)] ?? Object.values(PATCHED_NODE).join(' / ')
  checks.push(advisory
    ? { level: 'warn', title: `Node.js runtime ${p.nodeVersion} predates the October 2026 security release (needs ${wanted})`, detail: advisory, fix: [`Install Node.js ${wanted} or newer, then restart llm-fw`] }
    : { level: 'ok', title: `Node.js runtime ${p.nodeVersion} carries the October 2026 security release` })

  // CA certificate file
  checks.push(p.caCertExists
    ? { level: 'ok', title: 'CA certificate present', detail: p.caCertPath }
    : { level: 'fail', title: 'CA certificate missing', detail: p.caCertPath, fix: ['llm-fw setup'] })

  // CA lifetime (#980). The CA carries no name constraints, so how long it is
  // valid is how long a leaked ca.key signs for every hostname.
  for (const c of caLifetimeChecks(p.caDaysLeft, p.caLifetimeDays)) checks.push(c)

  // CA in OS trust store. One check, not two: a store holding only a
  // rotated-out CA used to tick "trusted" (same subject) and then warn about
  // the rotation, and the tick is what got read (#689).
  if (p.caTrusted === true) checks.push({ level: 'ok', title: 'CA trusted in OS trust store' })
  else if (p.caTrusted === false && p.caStoreStale === true) {
    checks.push({
      level: 'warn',
      title: 'OS trust store holds a different (rotated-out) llm-fw CA than the one on disk',
      detail: `The CA at ${p.caCertPath} was regenerated, but the trust store still has only an older one.\n${OS_STORE_CLIENTS}\nWindows Schannel can report it as CERT_SIGNATURE_FAILURE.`,
      fix: [
        ...caTrustFix(p.os, p.caCertPath),
        'Then restart any long-running tool using NODE_EXTRA_CA_CERTS (e.g. Claude Code) so it reloads the new CA.',
      ],
    })
  } else if (p.caTrusted === false) {
    checks.push({ level: 'warn', title: 'CA not found in OS trust store', detail: OS_STORE_CLIENTS, fix: caTrustFix(p.os, p.caCertPath) })
  } else checks.push({ level: 'info', title: 'CA trust state could not be verified' })

  // Proxy / dashboard listeners (only meaningful when the process is up)
  if (p.running) {
    checks.push(p.proxyListening
      ? { level: 'ok', title: `Proxy listening on ${proxyUrl}` }
      : { level: 'fail', title: `Proxy NOT listening on 127.0.0.1:${p.proxyPort}`, fix: ['llm-fw start'] })
    checks.push(p.dashboardListening
      ? { level: 'ok', title: `Dashboard listening on http://127.0.0.1:${p.dashboardPort}` }
      : { level: 'warn', title: `Dashboard not listening on 127.0.0.1:${p.dashboardPort}` })
  }

  // HTTPS_PROXY — required in proxy mode, optional under the sinkhole
  const proxyEnvOk = normalizeUrl(p.httpsProxyEnv) === normalizeUrl(proxyUrl)
  if (proxyEnvOk) {
    checks.push({ level: 'ok', title: `HTTPS_PROXY = ${p.httpsProxyEnv}` })
  } else if (p.sinkholeActive) {
    checks.push({ level: 'info', title: 'HTTPS_PROXY not set (not required in sinkhole mode)' })
  } else if (!p.httpsProxyEnv && normalizeUrl(p.httpsProxyPersisted) === normalizeUrl(proxyUrl)) {
    checks.push({
      level: 'warn',
      title: 'HTTPS_PROXY is set for new terminals, but not in this one',
      detail: 'this terminal was opened before llm-fw setup ran; tools started from it bypass llm-fw',
      fix: ['Open a new terminal, or load it into this one:', setEnvCmd(p.os, 'HTTPS_PROXY', proxyUrl)],
    })
  } else {
    checks.push({
      level: 'fail',
      title: 'HTTPS_PROXY not pointing at the proxy',
      detail: p.httpsProxyEnv ? `current: ${p.httpsProxyEnv}` : 'unset',
      fix: [setEnvCmd(p.os, 'HTTPS_PROXY', proxyUrl), 'llm-fw setup sets this persistently — re-run it, then open a new terminal'],
    })
  }

  // NODE_EXTRA_CA_CERTS — needed by Node.js clients (Claude Code, SDKs) in both modes
  const caEnvOk = !!p.nodeExtraCaCertsEnv && samePath(p.nodeExtraCaCertsEnv, p.caCertPath, p.os)
  if (caEnvOk) {
    checks.push({ level: 'ok', title: 'NODE_EXTRA_CA_CERTS set for Node.js tools', detail: p.nodeExtraCaCertsEnv ?? undefined })
  } else if (p.nodeExtraCaCertsEnv) {
    checks.push({
      level: 'warn',
      title: 'NODE_EXTRA_CA_CERTS does not point at the llm-fw CA',
      detail: `current:  ${p.nodeExtraCaCertsEnv}\nexpected: ${p.caCertPath}`,
      fix: [setEnvCmd(p.os, 'NODE_EXTRA_CA_CERTS', p.caCertPath), 'llm-fw setup sets this persistently — re-run it, then open a new terminal'],
    })
  } else if (p.nodeExtraCaCertsPersisted && samePath(p.nodeExtraCaCertsPersisted, p.caCertPath, p.os)) {
    checks.push({
      level: 'warn',
      title: 'NODE_EXTRA_CA_CERTS is set for new terminals, but not in this one',
      detail: 'this terminal was opened before llm-fw setup ran; Node.js tools started from it reject llm-fw\'s certificate',
      fix: ['Open a new terminal, or load it into this one:', setEnvCmd(p.os, 'NODE_EXTRA_CA_CERTS', p.caCertPath)],
    })
  } else {
    checks.push({
      level: 'warn',
      title: 'NODE_EXTRA_CA_CERTS not set (required for Node.js clients: Claude Code, SDKs)',
      detail: 'llm-fw setup sets this persistently; an already-open terminal won\'t see it until reopened',
      fix: [setEnvCmd(p.os, 'NODE_EXTRA_CA_CERTS', p.caCertPath), 'or re-run: llm-fw setup'],
    })
  }

  // ── Sinkhole-only checks ────────────────────────────────────────────────────
  if (p.sinkholeActive) {
    // Hosts file entries
    if (p.missingHostsTargets.length === 0 && p.hostsTargetCount > 0) {
      checks.push({ level: 'ok', title: `Hosts file redirects ${p.hostsTargetCount} provider host(s) to 127.0.0.1` })
    } else if (p.hostsTargetCount > 0) {
      checks.push({
        level: 'fail',
        title: `Hosts file missing ${p.missingHostsTargets.length} provider entr${p.missingHostsTargets.length === 1 ? 'y' : 'ies'}`,
        detail: p.missingHostsTargets.slice(0, 6).join(', ') + (p.missingHostsTargets.length > 6 ? ', …' : ''),
        fix: [elevatedSetup(p.os)],
      })
    } else {
      checks.push({ level: 'fail', title: 'No llm-fw sinkhole entries in hosts file', fix: [elevatedSetup(p.os)] })
    }

    // Sinkhole TLS listener
    if (p.running) {
      checks.push(p.sinkholeListening
        ? { level: 'ok', title: `Sinkhole TLS server listening on 127.0.0.1:${p.httpsPort}` }
        : { level: 'fail', title: `Sinkhole TLS server NOT listening on 127.0.0.1:${p.httpsPort}`, fix: ['llm-fw start'] })
    }

    // Windows: IP Helper service is required for netsh portproxy to work
    if (p.os === 'win32') {
      if (p.iphlpsvcRunning === true) {
        checks.push({ level: 'ok', title: 'IP Helper service (iphlpsvc) running — required for portproxy' })
      } else if (p.iphlpsvcRunning === false) {
        checks.push({
          level: 'fail',
          title: 'IP Helper service (iphlpsvc) not running — portproxy cannot forward :443',
          fix: ['sc config iphlpsvc start= auto', 'net start iphlpsvc   # or: Start-Service iphlpsvc'],
        })
      } else {
        checks.push({ level: 'info', title: 'iphlpsvc state could not be determined', fix: ['Get-Service iphlpsvc'] })
      }
    }

    // OS-level :443 → httpsPort redirect
    const name = redirectName(p.os, p.httpsPort)
    if (p.portRedirectPresent === true) {
      checks.push({ level: 'ok', title: `Port redirect active (${name})` })
    } else if (p.portRedirectPresent === false) {
      checks.push({ level: 'fail', title: `Port redirect missing (${name})`, fix: [elevatedSetup(p.os)] })
    } else {
      checks.push({ level: 'info', title: `Port redirect state could not be determined (${name})`, fix: [redirectShowCmd(p.os)] })
    }
  }

  return checks
}

export function summarize(checks: CheckResult[]): { ok: number; fail: number; warn: number; info: number; healthy: boolean } {
  const count = (l: CheckLevel) => checks.filter(c => c.level === l).length
  const fail = count('fail')
  return { ok: count('ok'), fail, warn: count('warn'), info: count('info'), healthy: fail === 0 }
}

/**
 * The licence as a doctor check. Kept out of `evaluateProbe` because it reasons
 * about a different thing entirely — entitlement, not interception — and folding
 * it in would let a licensing question grow the interception decision table.
 *
 * Never `fail`: only `fail` clears `healthy`, and an unpaid invoice is not a
 * broken firewall. `doctor` must keep exiting 0 on a correctly intercepting but
 * unlicensed machine, or every CI pipeline that gates on it starts going red for
 * a reason that has nothing to do with the environment it was asked about.
 */
export function licenseCheck(status: LicenseStatus): CheckResult {
  const buy = ['llm-fw license --activate <key>', `Buy or ask: ${COMMERCIAL_URL} · ${CONTACT_EMAIL}`]
  switch (status.state) {
    case 'licensed':
      return { level: 'ok', title: `Licence: ${statusLine(status)}` }
    case 'expired':
      return { level: 'warn', title: 'Licence expired', detail: statusLine(status), fix: buy }
    case 'invalid':
      return { level: 'warn', title: 'Licence key does not verify', detail: statusLine(status), fix: buy }
    case 'unverified': {
      const offline = status.source === 'offline-env' || status.source === 'offline-file'
      // "We could not check it" has two causes with opposite owners: the
      // holder has a credential this build cannot check, or the build shipped
      // without its own verify key. Naming the wrong one sends the wrong
      // person to fix it.
      if (offline) {
        return isOfflineLicenseConfigured()
          ? {
              level: 'warn',
              title: 'Offline licence file is not for this product',
              detail: statusLine(status),
              fix: [`Report it: ${CONTACT_EMAIL}`],
            }
          : {
              level: 'warn',
              title: 'This build cannot verify offline licence files',
              detail: 'No offline-licence verify key was compiled in, so the file cannot be checked.',
              fix: [`Report it: ${CONTACT_EMAIL}`],
            }
      }
      return isKeygenConfigured()
        ? {
            level: 'warn',
            title: 'Licence key present but not a cryptographic key',
            detail: 'Only signed keys verify offline. This one has to be checked against the server.',
            fix: ['llm-fw license --verify'],
          }
        : {
            level: 'warn',
            title: 'This build cannot verify licence keys',
            detail: 'No Keygen account public key was compiled in, so no key can be checked offline.',
            fix: [`Report it: ${CONTACT_EMAIL}`],
          }
    }
    case 'unlicensed':
      return { level: 'warn', title: 'No licence key on this machine', detail: UNLICENSED_NOTICE, fix: buy }
  }
}

// ── OS-touching probe ─────────────────────────────────────────────────────────

function portListening(port: number, host = '127.0.0.1', timeoutMs = 500): Promise<boolean> {
  return new Promise(resolve => {
    const sock = net.connect({ port, host })
    let done = false
    const finish = (v: boolean) => { if (!done) { done = true; sock.destroy(); resolve(v) } }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false))
    sock.once('error', () => finish(false))
  })
}

/** Run a command, returning stdout on success or null if it errors/missing. */
function safeExec(cmd: string, args: string[]): string | null {
  try {
    return execFileSync(systemTool(cmd), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

/**
 * SHA-1 fingerprint (lowercase hex, no separators) of a PEM certificate, or
 * null if the PEM can't be parsed. Used to tell two generations of the CA apart
 * by comparing the on-disk cert to what's installed in the trust store.
 */
export function certFingerprintSha1(pem: string): string | null {
  const m = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(pem)
  if (!m) return null
  try {
    // The thumbprint the OS trust stores print. X509Certificate computes it,
    // and only for a block that parses as a certificate; hashing the bytes
    // here would fingerprint any base64 between the markers.
    return new crypto.X509Certificate(m[0]).fingerprint.replace(/:/g, '').toLowerCase()
  } catch { return null }
}

/**
 * SHA-1 fingerprints (lowercase hex, no separators) of the llm-fw CA certs
 * found in an OS trust-store dump. Windows `certutil -store Root` emits
 * per-certificate blocks with a `Cert Hash(sha1):` line — we keep only blocks
 * whose subject is our CA. macOS `security find-certificate -a -Z` (already
 * filtered by `-c`) emits a `SHA-1 hash:` line per matching cert.
 *
 * null when an llm-fw CA is listed but its hash line cannot be read (certutil
 * localises its labels): presence alone cannot say WHICH CA is trusted.
 */
export function parseStoreCaFingerprints(os: OS, output: string): string[] | null {
  const norm = (h: string) => h.replace(/[^0-9a-fA-F]/g, '').toLowerCase()
  const out: string[] = []
  if (os === 'win32') {
    for (const block of output.split(/(?<!=)={4,}\s*Certificate/i)) {
      if (!/llm-fw Local CA/i.test(block)) continue
      const h = /Cert Hash\(sha1\)\s*:\s*([0-9a-f ]+)/i.exec(block)
      if (!h?.[1]) return null
      out.push(norm(h[1]))
    }
    return out
  }
  for (const m of output.matchAll(/SHA-1 hash:\s*([0-9a-f]+)/gi)) {
    if (m[1]) out.push(norm(m[1]))
  }
  return out
}

/** True if `sc query iphlpsvc` reports the service in the RUNNING state. */
export function parseIphlpsvcRunning(output: string): boolean {
  return /\bSTATE\b[^\n]*\bRUNNING\b/i.test(output)
}

/** True if a redirect from :443 to `httpsPort` is present in the OS rule dump. */
export function parsePortRedirect(os: OS, output: string, httpsPort: number): boolean {
  // Match the target port as a whole whitespace/comma-delimited token rather
  // than building a RegExp from it — keeps every pattern here a static literal
  // (ReDoS-safe) while still giving word-boundary semantics. The "443 source"
  // patterns below are constant regexes.
  const port = String(httpsPort)
  const hasToken = (text: string, tok: string) => text.split(/[\s,]+/).includes(tok)

  if (os === 'win32') {
    // netsh portproxy rows: "127.0.0.1   443   127.0.0.1   8443"
    return output.split(/\r?\n/).some(l => hasToken(l, '443') && hasToken(l, port))
  }
  if (os === 'darwin') {
    // pf: "... port = 443 -> 127.0.0.1 port 8443"
    return /port\s*(?:=\s*)?443\b/.test(output) && hasToken(output, port)
  }
  // iptables: "... --dport 443 -j REDIRECT --to-ports 8443"
  return /--dport\s+443\b/.test(output) && /--to-ports?\b/.test(output) && hasToken(output, port)
}

/**
 * Hostnames mapped to a loopback address (127.0.0.1 / ::1) in a hosts file.
 * Parsed line-by-line — never builds a regex from the host text — so an entry
 * containing regex metacharacters can't break or inject the match. Handles
 * multiple hosts per line and trailing inline comments.
 */
/** The data of `reg query HKCU\Environment /v <name>`, or null when absent. */
export function parseRegQueryValue(output: string, name: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s+(\S+)\s+REG_(?:EXPAND_)?SZ\s+(\S.*)?$/.exec(line)
    if (m && m[1]?.toLowerCase() === name.toLowerCase()) return (m[2] ?? '').trim() || null
  }
  return null
}

/** The proxy variables a shell profile exports (the block setup appends), $HOME expanded. */
export function parseProfileEnv(text: string, home: string): { httpsProxy: string | null; nodeExtraCaCerts: string | null } {
  // One literal pattern for every export line; the last assignment wins, as in a shell.
  const exports = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*export\s+([A-Za-z_]\w*)=(.*)$/.exec(line)
    if (m?.[1]) exports.set(m[1], (m[2] ?? '').trim())
  }
  const value = (name: string): string | null => {
    const raw = exports.get(name)
    if (raw === undefined) return null
    return raw.replace(/^"(.*)"$/, '$1').replace(/^\$HOME(?=\/)|^~(?=\/)/, home) || null
  }
  return { httpsProxy: value('HTTPS_PROXY'), nodeExtraCaCerts: value('NODE_EXTRA_CA_CERTS') }
}

export function parseLoopbackHosts(hostsText: string): Set<string> {
  const hosts = new Set<string>()
  for (const line of hostsText.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const parts = trimmed.split(/\s+/)
    if (parts[0] !== '127.0.0.1' && parts[0] !== '::1') continue
    for (const host of parts.slice(1)) {
      if (host.startsWith('#')) break // rest of the line is an inline comment
      hosts.add(host)
    }
  }
  return hosts
}

/**
 * Whether the CA on disk is in the OS trust store, and whether the store
 * holds a rotated-out llm-fw CA, from the store's llm-fw fingerprints. Matching
 * is by fingerprint, never by subject: every generation of the CA has the same
 * subject, so a name match passes a store whose only CA is one the proxy no
 * longer signs with (#689).
 */
export function classifyCaTrust(diskFp: string | null, storeFps: string[] | null): { trusted: boolean | null; stale: boolean | null } {
  if (diskFp === null || storeFps === null) return { trusted: null, stale: null }
  return { trusted: storeFps.includes(diskFp), stale: storeFps.some(fp => fp !== diskFp) }
}

/**
 * The OS tool that lists the trust store, by absolute path; null on Linux,
 * where the store is a file. Absolute because `llm-fw start` runs it on every
 * start, in whatever directory the user happens to be in: a bare name is
 * looked up through PATH, and on Windows possibly the working directory, so a
 * cloned repository could supply its own `certutil.exe`.
 */
export function trustStoreTool(os: OS, env: NodeJS.ProcessEnv = process.env): string | null {
  if (os === 'win32') return systemTool('certutil', os, env)
  return os === 'darwin' ? systemTool('security', 'darwin') : null
}

/** The llm-fw CA fingerprints in the OS trust store; null = couldn't read it. */
function storeCaFingerprints(os: OS): string[] | null {
  const tool = trustStoreTool(os)
  if (os === 'win32') {
    // Both root stores: Windows chain building (Schannel, Go's crypto/x509)
    // trusts the user's own Root store as well as the machine's, and
    // `certutil -user -addstore` is the way to trust the CA without admin.
    const dumps = [safeExec(tool!, ['-store', 'Root']), safeExec(tool!, ['-user', '-store', 'Root'])]
      .filter((d): d is string => d !== null)
    if (dumps.length === 0) return null
    const fps = dumps.map(d => parseStoreCaFingerprints(os, d))
    return fps.includes(null) ? null : fps.flatMap(f => f ?? [])
  }
  if (os === 'darwin') {
    // `security` exits non-zero when nothing matches: an empty store, not an
    // unreadable one.
    const out = safeExec(tool!, ['find-certificate', '-a', '-c', 'llm-fw Local CA', '-Z', '/Library/Keychains/System.keychain'])
    return out === null ? [] : parseStoreCaFingerprints(os, out)
  }
  // Linux: setup installs a file copy, so its fingerprint is the store's.
  const installed = '/usr/local/share/ca-certificates/llm-fw-ca.crt'
  try {
    if (!fs.existsSync(installed)) return []
    const fp = certFingerprintSha1(fs.readFileSync(installed, 'utf8'))
    return fp === null ? null : [fp]
  } catch { return null }
}

/**
 * What `llm-fw start` prints when the CA it signs with is not the one the OS
 * trusts; empty when there is nothing to say (#775). The proxy runs either
 * way and Node.js clients keep working, so without this the first sign was a
 * Go client failing its own startup check. Linux with no installed copy stays
 * quiet: that is a container or a server, whose clients trust the CA another
 * way, and a warning there would print on every start.
 */
export function caTrustStartupWarning(
  os: OS, caCertPath: string, trust: { trusted: boolean | null; stale: boolean | null },
): string[] {
  if (trust.trusted !== false) return []
  if (os === 'linux' && trust.stale !== true) return []
  const head = trust.stale === true
    ? '⚠ The OS trust store holds an older llm-fw CA, not the one this proxy signs with.'
    : '⚠ The llm-fw CA is not in the OS trust store.'
  return [
    `  ${head}`,
    ...OS_STORE_CLIENTS.split('\n').map(line => `    ${line}`),
    '    To trust it:',
    ...caTrustFix(os, caCertPath).map(line => `      ${line}`),
    '    Then restart the tools that failed.',
  ]
}

/** Days left and total lifetime of a CA certificate; null when the PEM does not parse. */
export function caValidityDays(pem: string, now: number = Date.now()): { daysLeft: number; lifetimeDays: number } | null {
  try {
    const ca = new crypto.X509Certificate(pem)
    const from = ca.validFromDate.getTime()
    const to = ca.validToDate.getTime()
    return { daysLeft: Math.floor((to - now) / DAY_MS), lifetimeDays: Math.round((to - from) / DAY_MS) }
  } catch { return null }
}

function caLifetimeChecks(daysLeft: number | null, lifetimeDays: number | null): CheckResult[] {
  if (daysLeft === null || lifetimeDays === null) return []
  if (daysLeft < 0) {
    return [{ level: 'fail', title: 'CA certificate expired', detail: 'Every intercepted client fails TLS until a new CA is generated and trusted.', fix: ['llm-fw setup'] }]
  }
  const out: CheckResult[] = []
  if (daysLeft < CA_RENEW_WITHIN_DAYS) {
    out.push({
      level: 'warn',
      title: `CA certificate expires in ${daysLeft} days`,
      detail: 'Re-running setup replaces it and trusts the new one. Clients that trust it another way (containers, other machines) need the new ca.crt too.',
      fix: ['llm-fw setup'],
    })
  }
  // A day of slack: two calendar years can be 731 days.
  if (lifetimeDays > CA_LIFETIME_YEARS * 366 + 1) {
    out.push({
      level: 'warn',
      title: `CA certificate is valid for ${Math.round(lifetimeDays / 365.25)} years; new ones last ${CA_LIFETIME_YEARS}`,
      detail: 'It has no name constraints, so a leaked ca.key signs for any hostname until it expires. Renewing replaces it; clients that trust it outside this machine need the new ca.crt.',
      fix: ['llm-fw setup --renew-ca'],
    })
  }
  return out
}

/** What `llm-fw start` prints when the CA is expired or close to it; empty otherwise (#980). */
export function caExpiryStartupWarning(daysLeft: number | null): string[] {
  if (daysLeft === null || daysLeft >= CA_RENEW_WITHIN_DAYS) return []
  const head = daysLeft < 0
    ? '⚠ The llm-fw CA has expired: intercepted clients fail TLS.'
    : `⚠ The llm-fw CA expires in ${daysLeft} days.`
  return [`  ${head}`, '    Run llm-fw setup to replace it and trust the new one.']
}

export function detectCaTrust(os: OS, caCertPath: string): { trusted: boolean | null; stale: boolean | null } {
  let diskFp: string | null = null
  try { diskFp = certFingerprintSha1(fs.readFileSync(caCertPath, 'utf8')) } catch { /* no CA on disk */ }
  return classifyCaTrust(diskFp, storeCaFingerprints(os))
}

function detectIphlpsvc(): boolean | null {
  const out = safeExec('sc', ['query', 'iphlpsvc'])
  return out === null ? null : parseIphlpsvcRunning(out)
}

function detectPortRedirect(os: OS, httpsPort: number): boolean | null {
  if (os === 'win32') {
    const out = safeExec('netsh', ['interface', 'portproxy', 'show', 'all'])
    return out === null ? null : parsePortRedirect(os, out, httpsPort)
  }
  if (os === 'darwin') {
    // setup loads the rule into llm-fw's own anchor (#863).
    const out = safeExec('pfctl', ['-a', PF_ANCHOR, '-s', 'nat'])
    return out === null ? null : parsePortRedirect(os, out, httpsPort)
  }
  const out = safeExec('iptables', ['-t', 'nat', '-S', 'OUTPUT'])
  return out === null ? null : parsePortRedirect(os, out, httpsPort)
}

/** What setup persisted for new terminals; nulls when nothing was or it cannot be read. */
function detectPersistedEnv(os: OS): { httpsProxy: string | null; nodeExtraCaCerts: string | null } {
  if (os === 'win32') {
    const read = (name: string): string | null => {
      const out = safeExec('reg', ['query', 'HKCU\\Environment', '/v', name])
      return out ? parseRegQueryValue(out, name) : null
    }
    return { httpsProxy: read('HTTPS_PROXY'), nodeExtraCaCerts: read('NODE_EXTRA_CA_CERTS') }
  }
  const result: { httpsProxy: string | null; nodeExtraCaCerts: string | null } = { httpsProxy: null, nodeExtraCaCerts: null }
  for (const f of ['.bashrc', '.zshrc', '.profile', '.bash_profile']) {
    let text: string
    try { text = fs.readFileSync(join(homedir(), f), 'utf8') } catch { continue }
    const env = parseProfileEnv(text, homedir())
    result.httpsProxy ??= env.httpsProxy
    result.nodeExtraCaCerts ??= env.nodeExtraCaCerts
  }
  return result
}

async function probe(): Promise<DoctorProbe> {
  const config = await loadConfig()
  const os = platform() as OS
  const llmfwDir = getLlmFwDir()
  const caCertPath = join(llmfwDir, 'ca.crt')
  const pidFile = join(llmfwDir, 'llm-fw.pid')

  // Process liveness via the pid file (mirrors `status`/`stop`).
  let running = false
  let pid: number | null = null
  try {
    const raw = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10)
    if (!Number.isNaN(raw)) {
      pid = raw
      try { process.kill(raw, 0); running = true } catch { running = false }
    }
  } catch { /* no pid file */ }
  const runtime = running && pid !== null ? readRuntimeState(llmfwDir, pid) : null
  const nodeVersion = process.version

  // Sinkhole is active if config says so OR the hosts file carries the marker
  // (covers an elevated setup whose user config.json wasn't written).
  const hostsPath = os === 'win32' ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : '/etc/hosts'
  let hostsText = ''
  try { hostsText = fs.readFileSync(hostsPath, 'utf8') } catch { /* unreadable */ }
  const sinkholeActive = config.proxy.mode === 'sinkhole' || hostsText.includes('# llm-fw sinkhole')

  // A target is "present" when mapped to loopback in the hosts file.
  const loopbackHosts = parseLoopbackHosts(hostsText)
  const missingHostsTargets = config.targets.filter(t => !loopbackHosts.has(t))
  const hostsTargetCount = config.targets.length - missingHostsTargets.length

  // allSettled, not all: `doctor` exists to report on a broken installation, so
  // one probe throwing must not abandon the other two and leave the operator
  // with a stack trace instead of a diagnosis. A probe that failed reports the
  // port as not listening, which is what a failed probe means to a reader.
  const probes = await Promise.allSettled([
    running ? portListening(config.proxy.port) : Promise.resolve(false),
    running ? portListening(config.dashboard.port) : Promise.resolve(false),
    running && sinkholeActive ? portListening(config.proxy.httpsPort) : Promise.resolve(false),
  ])
  // Defaults rather than assertions: the map always yields three booleans,
  // and if that ever stops being true a probe reads as "not listening", which
  // is what an unknown probe means to a reader.
  const [proxyListening = false, dashboardListening = false, sinkholeListening = false] =
    probes.map(p => p.status === 'fulfilled' && p.value === true)

  const env = process.env
  const persisted = detectPersistedEnv(os)
  const caTrust = detectCaTrust(os, caCertPath)
  let caValidity: { daysLeft: number; lifetimeDays: number } | null = null
  try { caValidity = caValidityDays(fs.readFileSync(caCertPath, 'utf8')) } catch { /* no CA on disk */ }
  return {
    os,
    proxyPort: config.proxy.port,
    httpsPort: config.proxy.httpsPort,
    dashboardPort: config.dashboard.port,
    mode: config.proxy.mode,
    sinkholeActive,
    caCertPath,
    running,
    pid,
    caCertExists: fs.existsSync(caCertPath),
    caTrusted: caTrust.trusted,
    caStoreStale: caTrust.stale,
    caDaysLeft: caValidity?.daysLeft ?? null,
    caLifetimeDays: caValidity?.lifetimeDays ?? null,
    proxyListening,
    dashboardListening,
    sinkholeListening,
    httpsProxyEnv: env['HTTPS_PROXY'] ?? env['https_proxy'] ?? null,
    nodeExtraCaCertsEnv: env['NODE_EXTRA_CA_CERTS'] ?? null,
    httpsProxyPersisted: persisted.httpsProxy,
    nodeExtraCaCertsPersisted: persisted.nodeExtraCaCerts,
    missingHostsTargets,
    hostsTargetCount,
    portRedirectPresent: sinkholeActive ? detectPortRedirect(os, config.proxy.httpsPort) : null,
    iphlpsvcRunning: sinkholeActive && os === 'win32' ? detectIphlpsvc() : null,
    runtime,
    nodeVersion,
  }
}

// ── rendering ─────────────────────────────────────────────────────────────────

const useColor = !!process.stdout.isTTY && !process.env['NO_COLOR']
const paint = (code: string, s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s)
const SYMBOL: Record<CheckLevel, string> = {
  ok: paint('32', '✓'),
  fail: paint('31', '✗'),
  warn: paint('33', '⚠'),
  info: paint('90', '•'),
}

function render(checks: CheckResult[]): void {
  for (const c of checks) {
    console.log(`  ${SYMBOL[c.level]} ${c.title}`)
    if (c.detail) for (const line of c.detail.split('\n')) console.log(`      ${paint('90', line)}`)
    if (c.fix && c.level !== 'ok') for (const f of c.fix) console.log(`      ${paint('36', '↳ ' + f)}`)
  }
}

export async function run(args: string[] = []): Promise<void> {
  const snapshot = await probe()
  const checks = [...evaluateProbe(snapshot), licenseCheck(licenseStatus())]

  if (args.includes('--json')) {
    console.log(JSON.stringify({ probe: snapshot, checks, summary: summarize(checks) }, null, 2))
  } else {
    console.log('\nllm-fw doctor — environment diagnostics\n')
    console.log(`  Mode: ${snapshot.mode}${snapshot.sinkholeActive ? ' (sinkhole active)' : ''} · OS: ${snapshot.os}\n`)
    render(checks)
    const s = summarize(checks)
    console.log(`\n  ${s.ok} ok · ${s.warn} warning(s) · ${s.fail} problem(s)`)
    console.log(s.healthy
      ? `  ${SYMBOL.ok} Setup looks healthy.\n`
      : `  ${SYMBOL.fail} Setup has problems — see the ↳ fixes above.\n`)
  }

  process.exitCode = summarize(checks).healthy ? 0 : 1
}

import tls from 'node:tls';
import net from 'node:net';
import { platform } from 'node:os';
import { getLlmFwDir } from '../config/paths.js';
import { reachableHost, urlHost } from '../config/net.js';
import { join } from 'node:path';
import fs from 'node:fs';
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  KeyObject,
  randomBytes,
  sign as cryptoSign,
  X509Certificate,
} from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { systemTool } from '../systemTool.js';

// Resolved per call, like every other getLlmFwDir() consumer. Captured at module
// load they ignored an LLM_FW_DIR set afterwards, so the unit tests that set it
// in a hook wrote their CA over the developer's real ~/.llm-fw/ca.key.
const caCertPath = (): string => join(getLlmFwDir(), 'ca.crt');
const caKeyPath = (): string => join(getLlmFwDir(), 'ca.key');
const crlPath = (): string => join(getLlmFwDir(), 'ca.crl');

/** The dashboard port, which is where the CRL is served from. */
export const DEFAULT_DASHBOARD_PORT = 7731;

/**
 * Where a client should fetch the CRL for certificates this factory issues.
 *
 * This URL is baked into the CA and into every leaf, and it is load-bearing:
 * docs/ARCHITECTURE.md records that Windows Schannel rejects a leaf whose
 * revocation status it cannot determine. It used to be hardcoded to
 * `http://127.0.0.1:7731/crl`, which broke silently for anyone who moved the
 * dashboard port, and pointed a remote client at its own machine.
 *
 * A wildcard bind resolves to a reachable address rather than `0.0.0.0`, which
 * no client can fetch from.
 */
export function crlUrlFor(bindHost: string | undefined, port: number = DEFAULT_DASHBOARD_PORT): string {
  return `http://${urlHost(reachableHost(bindHost))}:${port}/crl`;
}

export interface TLSCredentials { cert: string; key: string }

/**
 * A random, positive 16-byte serial number. The CA used to be hardcoded to '01',
 * so every regenerated CA was byte-indistinguishable by (issuer, serial) from
 * its predecessor — a stale trust anchor then surfaced as an opaque
 * CERT_SIGNATURE_FAILURE instead of a clean "unknown issuer". A unique serial
 * (paired with the subjectKeyIdentifier below) lets validators tell two
 * generations of the CA apart. The high bit is cleared so the DER INTEGER stays
 * positive.
 */
function randomPositiveSerial(byteLength: number): Buffer {
  const b = randomBytes(byteLength);
  b[0] = ((b[0] ?? 0) & 0x7f) || 0x01;
  return b;
}

/**
 * Restrict the llm-fw directory so only the current user can read it. The
 * directory holds the root CA private key, which is installed into the system
 * trust store — if any local process under the same machine could read it, that
 * process could transparently MITM all the user's HTTPS traffic.
 *
 * On POSIX a 0700 chmod suffices. On Windows, files inherit folder ACLs and
 * chmod is a no-op, so we use icacls to remove inheritance and grant access to
 * the current user (and SYSTEM) only.
 */
export function restrictDirPermissions(dir: string): void {
  if (platform() !== 'win32') {
    fs.chmodSync(dir, 0o700);
    return;
  }
  const name = process.env.USERNAME;
  if (!name) return; // can't identify the owner; leave default ACLs
  // Qualified with the domain: icacls resolves a bare name against local
  // accounts first, so a domain user CORP\alice on a machine that also has a
  // local "alice" would hand the local account the CA key.
  const domain = process.env.USERDOMAIN;
  const user = domain ? `${domain}\\${name}` : name;
  // /inheritance:r  → drop inherited ACEs
  // /grant:r        → replace, granting full control to the named principals only
  execFileSync(
    systemTool('icacls', 'win32'),
    [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '/grant:r', 'SYSTEM:(OI)(CI)F'],
    { stdio: 'ignore' }
  );
}

// ── Minimal ASN.1 DER primitives (X.509 v3 + CRL v2, RFC 5280) ──────────────

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len <= 0xff) return Buffer.from([0x81, len]);
  if (len <= 0xffff) return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.from([0x83, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items));
}

function derExplicit(tagNum: number, inner: Buffer): Buffer {
  return derTlv(0xa0 | tagNum, inner);
}

function derImplicit(tagNum: number, content: Buffer, constructed = false): Buffer {
  return derTlv((constructed ? 0xa0 : 0x80) | tagNum, content);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const bytes: number[] = [40 * (parts[0] ?? 0) + (parts[1] ?? 0)];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i] ?? 0;
    if (v === 0) {
      bytes.push(0);
      continue;
    }
    const sub: number[] = [];
    while (v > 0) {
      sub.unshift(v & 0x7f);
      v = Math.floor(v / 128);
    }
    for (let j = 0; j < sub.length - 1; j++) sub[j] = (sub[j] ?? 0) | 0x80;
    bytes.push(...sub);
  }
  return derTlv(0x06, Buffer.from(bytes));
}

function decodeOid(buf: Buffer): string {
  if (buf.length === 0) return '';
  const b0 = buf[0]!;
  const arcs: number[] = b0 >= 80 ? [2, b0 - 80] : [Math.floor(b0 / 40), b0 % 40];
  let acc = 0;
  for (let i = 1; i < buf.length; i++) {
    const b = buf[i]!;
    acc = acc * 128 + (b & 0x7f);
    if ((b & 0x80) === 0) {
      arcs.push(acc);
      acc = 0;
    }
  }
  return arcs.join('.');
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00]);
}

function derBool(v: boolean): Buffer {
  return Buffer.from([0x01, 0x01, v ? 0xff : 0x00]);
}

function derPositiveInteger(raw: Buffer): Buffer {
  let start = 0;
  while (start < raw.length - 1 && raw[start] === 0x00) start++;
  const slice = raw.subarray(start);
  const body = ((slice[0] ?? 0) & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), slice]) : slice;
  return derTlv(0x02, body);
}

function derOctetString(b: Buffer): Buffer {
  return derTlv(0x04, b);
}

function derBitString(b: Buffer, unusedBits = 0): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), b]));
}

function derUtf8String(s: string): Buffer {
  return derTlv(0x0c, Buffer.from(s, 'utf8'));
}

function derTime(d: Date): Buffer {
  const pad2 = (n: number) => n.toString().padStart(2, '0');
  const year = d.getUTCFullYear();
  const tail =
    pad2(d.getUTCMonth() + 1) +
    pad2(d.getUTCDate()) +
    pad2(d.getUTCHours()) +
    pad2(d.getUTCMinutes()) +
    pad2(d.getUTCSeconds()) +
    'Z';
  // RFC 5280 §4.1.2.5: UTCTime for years through 2049, GeneralizedTime from 2050.
  if (year < 2050) {
    return derTlv(0x17, Buffer.from(pad2(year % 100) + tail, 'ascii'));
  }
  return derTlv(0x18, Buffer.from(year.toString() + tail, 'ascii'));
}

function derAlgSha256WithRsa(): Buffer {
  return derSeq(derOid('1.2.840.113549.1.1.11'), derNull());
}

function derName(attrs: Array<{ oid: string; value: string }>): Buffer {
  return derSeq(...attrs.map(a => derSet(derSeq(derOid(a.oid), derUtf8String(a.value)))));
}

function derCriticalExtension(oid: string, extnValue: Buffer): Buffer {
  return derSeq(derOid(oid), derBool(true), derOctetString(extnValue));
}

function derNonCriticalExtension(oid: string, extnValue: Buffer): Buffer {
  return derSeq(derOid(oid), derOctetString(extnValue));
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

// Build the ASN.1 DER for a cRLDistributionPoints extension (OID 2.5.29.31)
// containing a single distributionPoint with a fullName URI.
function cdpSequence(crlUrl: string): Buffer {
  const uri = derImplicit(6, Buffer.from(crlUrl, 'ascii'), false);
  const fullName = derImplicit(0, uri, true);
  const dpName = derImplicit(0, fullName, true);
  const distPoint = derSeq(dpName);
  return derSeq(distPoint);
}

interface DerNode {
  tag: number;
  raw: Buffer;
  value: Buffer;
  nextOffset: number;
}

function readTlv(buf: Buffer, offset = 0): DerNode {
  if (offset >= buf.length) throw new Error('ASN.1 truncated tag');
  const tag = buf[offset]!;
  let pos = offset + 1;
  if (pos >= buf.length) throw new Error('ASN.1 truncated length');
  const firstLen = buf[pos++]!;
  let length = 0;
  if ((firstLen & 0x80) === 0) {
    length = firstLen;
  } else {
    const numBytes = firstLen & 0x7f;
    if (numBytes === 0 || numBytes > 4 || pos + numBytes > buf.length) {
      throw new Error('ASN.1 invalid length');
    }
    for (let i = 0; i < numBytes; i++) {
      length = (length << 8) | buf[pos++]!;
    }
  }
  const end = pos + length;
  if (end > buf.length) throw new Error('ASN.1 value out of bounds');
  return {
    tag,
    raw: buf.subarray(offset, end),
    value: buf.subarray(pos, end),
    nextOffset: end,
  };
}

function readChildren(seqValue: Buffer): DerNode[] {
  const out: DerNode[] = [];
  let off = 0;
  while (off < seqValue.length) {
    const node = readTlv(seqValue, off);
    out.push(node);
    off = node.nextOffset;
  }
  return out;
}

/**
 * Compute RFC 5280 method-1 Subject Key Identifier (20-byte SHA-1 of the
 * subjectPublicKey BIT STRING value inside SubjectPublicKeyInfo).
 */
export function computeSubjectKeyIdentifier(publicKey: KeyObject): Buffer {
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const spkiChildren = readChildren(readTlv(spkiDer, 0).value);
  const bitString = spkiChildren[1];
  if (!bitString || bitString.tag !== 0x03 || bitString.value.length < 2) {
    throw new Error('Invalid SubjectPublicKeyInfo BIT STRING');
  }
  // eslint-disable-next-line sonarjs/hashing -- RFC 5280 section 4.2.1.2 method-1 SKI requires SHA-1
  return createHash('sha1').update(bitString.value.subarray(1)).digest();
}

interface ParsedCaDer {
  serialBytes: Buffer;
  issuerDer: Buffer;
  subjectDer: Buffer;
  extensions: Map<string, Buffer>;
}

function parseCaDer(certDer: Buffer): ParsedCaDer {
  const certChildren = readChildren(readTlv(certDer, 0).value);
  const tbsNode = certChildren[0];
  if (!tbsNode || tbsNode.tag !== 0x30) throw new Error('Invalid X.509 TBSCertificate');
  const tbs = readChildren(tbsNode.value);
  const hasExplicitVersion = tbs[0]?.tag === 0xa0;
  const idx = hasExplicitVersion ? 1 : 0;
  const serialNode = tbs[idx];
  const issuerNode = tbs[idx + 2];
  const subjectNode = tbs[idx + 4];
  if (!serialNode || !issuerNode || !subjectNode || issuerNode.tag !== 0x30 || subjectNode.tag !== 0x30) {
    throw new Error('CA certificate missing required TBSCertificate fields');
  }

  const extensions = new Map<string, Buffer>();
  const extWrapper = tbs.find(n => n.tag === 0xa3);
  if (extWrapper) {
    const extSeq = readTlv(extWrapper.value, 0);
    for (const extNode of readChildren(extSeq.value)) {
      const parts = readChildren(extNode.value);
      const oidNode = parts[0];
      const valNode = parts[parts.length - 1];
      if (oidNode?.tag === 0x06 && valNode?.tag === 0x04) {
        extensions.set(decodeOid(oidNode.value), valNode.value);
      }
    }
  }

  return {
    serialBytes: serialNode.value,
    issuerDer: issuerNode.raw,
    subjectDer: subjectNode.raw,
    extensions,
  };
}

/**
 * Parse the X.509 v3 extensions map (OID -> raw extnValue OCTET STRING bytes)
 * from a DER-encoded certificate.
 */
export function parseCertificateExtensions(certDer: Buffer): Map<string, Buffer> {
  return parseCaDer(certDer).extensions;
}

interface KeyPairState {
  publicKey: KeyObject;
  privateKey: KeyObject;
  keyPem: string;
}

function generateRsa2048(): KeyPairState {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  return { publicKey, privateKey, keyPem };
}

function signX509Tbs(tbsDer: Buffer, signingKey: KeyObject): string {
  const sig = cryptoSign('sha256', tbsDer, signingKey);
  const certDer = derSeq(tbsDer, derAlgSha256WithRsa(), derBitString(sig, 0));
  return toPem('CERTIFICATE', certDer);
}

/**
 * How long a new CA is valid (#980). The CA carries no name constraints, so a
 * leaked `ca.key` signs for every hostname until it expires; it used to be ten
 * years. Name constraints were measured and rejected: OpenSSL and Node enforce
 * them, but every change to the intercepted hosts would need a re-issued CA
 * re-trusted on every client.
 */
export const CA_LIFETIME_YEARS = 2;
/** `ensureCA` replaces a CA this close to its end, so setup re-trusts it in time. */
export const CA_RENEW_WITHIN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Issue an in-memory self-signed CA certificate and private key PEM pair. */
export function issueInMemoryCA(commonName = 'llm-fw Local CA', crlUrl?: string): TLSCredentials {
  const keys = generateRsa2048();
  const serial = randomPositiveSerial(16);
  const now = new Date();
  const notAfter = new Date(now.getTime());
  notAfter.setFullYear(notAfter.getFullYear() + CA_LIFETIME_YEARS);

  const nameDer = derName([
    { oid: '2.5.4.3', value: commonName },
    { oid: '2.5.4.10', value: 'llm-fw' },
  ]);
  const spkiDer = keys.publicKey.export({ type: 'spki', format: 'der' });
  const skiBytes = computeSubjectKeyIdentifier(keys.publicKey);

  const exts: Buffer[] = [
    // basicConstraints: cA=TRUE
    derCriticalExtension('2.5.29.19', derSeq(derBool(true))),
    // keyUsage: keyCertSign (bit 5) | cRLSign (bit 6) => 0x06, 1 unused bit
    derCriticalExtension('2.5.29.15', derBitString(Buffer.from([0x06]), 1)),
    // subjectKeyIdentifier: OCTET STRING of 20-byte SHA-1
    derNonCriticalExtension('2.5.29.14', derOctetString(skiBytes)),
  ];
  if (crlUrl) {
    exts.push(derNonCriticalExtension('2.5.29.31', cdpSequence(crlUrl)));
  }

  const tbsDer = derSeq(
    derExplicit(0, derPositiveInteger(Buffer.from([0x02]))), // v3 = 2
    derPositiveInteger(serial),
    derAlgSha256WithRsa(),
    nameDer,
    derSeq(derTime(now), derTime(notAfter)),
    nameDer,
    spkiDer,
    derExplicit(3, derSeq(...exts)),
  );

  return {
    cert: signX509Tbs(tbsDer, keys.privateKey),
    key: keys.keyPem,
  };
}

interface LoadedCaState {
  x509: X509Certificate;
  key: KeyObject;
  certPem: string;
  keyPem: string;
  serialBytes: Buffer;
  issuerDer: Buffer;
  subjectDer: Buffer;
  skiBytes: Buffer;
  extensions: Map<string, Buffer>;
}

function parseLoadedCa(certPem: string, keyPem: string): LoadedCaState {
  const x509 = new X509Certificate(certPem);
  const key = createPrivateKey(keyPem);
  const parsed = parseCaDer(x509.raw);
  const skiBytes = computeSubjectKeyIdentifier(x509.publicKey);
  return {
    x509,
    key,
    certPem,
    keyPem,
    serialBytes: parsed.serialBytes,
    issuerDer: parsed.issuerDer,
    subjectDer: parsed.subjectDer,
    skiBytes,
    extensions: parsed.extensions,
  };
}

/** Issue an in-memory leaf certificate for `hostname` signed by `ca`. */
export function issueInMemoryHostCert(
  hostname: string,
  ca: TLSCredentials,
  crlUrl?: string,
  sharedKeys?: KeyPairState,
): TLSCredentials {
  const caState = parseLoadedCa(ca.cert, ca.key);
  return issueHostCertFromLoadedCa(hostname, caState, crlUrl, sharedKeys ?? generateRsa2048());
}

function issueHostCertFromLoadedCa(
  hostname: string,
  ca: LoadedCaState,
  crlUrl: string | undefined,
  keys: KeyPairState,
): TLSCredentials {
  const serial = randomPositiveSerial(8);
  const now = new Date();
  const notAfter = new Date(now.getTime());
  notAfter.setFullYear(notAfter.getFullYear() + 1);
  // Never past the CA's own end (#980): a two-year CA issues leaves in its
  // second year too.
  if (notAfter.getTime() > ca.x509.validToDate.getTime()) notAfter.setTime(ca.x509.validToDate.getTime());
  // Valid from a day back (#868): issued at "now", a leaf was not yet valid to
  // a client whose clock ran even a second behind (CERT_NOT_YET_VALID).
  const notBefore = new Date(now.getTime() - LEAF_BACKDATE_MS);

  const subjectDer = derName([{ oid: '2.5.4.3', value: hostname }]);
  const spkiDer = keys.publicKey.export({ type: 'spki', format: 'der' });

  // Bind this leaf to the CA's key id + serial so a client can distinguish a
  // leaf signed by the current CA from one signed by a rotated-out predecessor.
  const akiValue = derSeq(
    derImplicit(0, ca.skiBytes, false),
    derImplicit(1, derExplicit(4, ca.issuerDer), true),
    derImplicit(2, ca.serialBytes, false),
  );

  // subjectAltName: dNSName [2] IA5String, or iPAddress [7] for an IP literal
  // (#868): TLS verification checks an IP host against iPAddress entries only.
  const sanValue = net.isIP(hostname)
    ? derSeq(derImplicit(7, ipAddressBytes(hostname), false))
    : derSeq(derImplicit(2, Buffer.from(hostname, 'ascii'), false));

  const exts: Buffer[] = [
    // basicConstraints: cA=FALSE (empty SEQUENCE per DER default)
    derCriticalExtension('2.5.29.19', derSeq()),
    // keyUsage: digitalSignature (bit 0) | keyEncipherment (bit 2) => 0xa0, 5 unused bits
    derCriticalExtension('2.5.29.15', derBitString(Buffer.from([0xa0]), 5)),
    // extKeyUsage: id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
    derNonCriticalExtension('2.5.29.37', derSeq(derOid('1.3.6.1.5.5.7.3.1'))),
    derNonCriticalExtension('2.5.29.17', sanValue),
    derNonCriticalExtension('2.5.29.35', akiValue),
  ];
  if (crlUrl) {
    exts.push(derNonCriticalExtension('2.5.29.31', cdpSequence(crlUrl)));
  }

  const tbsDer = derSeq(
    derExplicit(0, derPositiveInteger(Buffer.from([0x02]))),
    derPositiveInteger(serial),
    derAlgSha256WithRsa(),
    ca.subjectDer,
    derSeq(derTime(notBefore), derTime(notAfter)),
    subjectDer,
    spkiDer,
    derExplicit(3, derSeq(...exts)),
  );

  return {
    cert: signX509Tbs(tbsDer, ca.key),
    key: keys.keyPem,
  };
}

const MAX_CACHED_CONTEXTS = 256;
// The leaf certificates behind them, bounded the same way (#868): the sinkhole
// names a host from a client's SNI, and this map had no bound at all.
const MAX_CACHED_CERTS = 256;
// A cached leaf is replaced this long before it expires, so a daemon that runs
// past a year never serves an expired one.
const RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;
const LEAF_BACKDATE_MS = 24 * 60 * 60 * 1000;

/** The 4 or 16 bytes of an IP literal, for an iPAddress SAN. */
function ipAddressBytes(ip: string): Buffer {
  if (net.isIPv4(ip)) return Buffer.from(ip.split('.').map(Number));
  let s = ip.split('%')[0] ?? ip;
  // An embedded IPv4 tail (::ffff:1.2.3.4) becomes its two last groups.
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    const [a = 0, b = 0, c = 0, d = 0] = v4[1]!.split('.').map(Number);
    s = s.slice(0, -v4[1]!.length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const [head = '', tail] = s.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => { out.writeUInt16BE(parseInt(g, 16), i * 2); });
  return out;
}

/** Least recently used first: reading an entry moves it to the end. */
function lruGet<V>(map: Map<string, V>, key: string): V | undefined {
  const value = map.get(key);
  if (value !== undefined) { map.delete(key); map.set(key, value); }
  return value;
}
function lruSet<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value as string);
}

/** Why ensureCA replaced the CA: the first check the one on disk failed. */
export type CaReplaceReason = 'missing' | 'unreadable' | 'key-mismatch' | 'expired' | 'expiring' | 'crl-url' | 'renew';

export type EnsureCaResult =
  | { outcome: 'reused' }
  /** `keptAs`: where the replaced files were moved, when there were any. */
  /**
   * `replacedThumbprint`: the SHA-1 thumbprint (lowercase hex) of the CA that
   * was replaced, when its certificate could be read, so setup can take it out
   * of the OS trust store (#980).
   */
  | { outcome: 'generated'; reason: CaReplaceReason; keptAs?: string[]; replacedThumbprint?: string };

/**
 * Replacements that retire the old CA for its lifetime (#980): its key is
 * deleted, not kept, since keeping it would keep exactly what the renewal ends.
 */
const RETIRES_KEY: ReadonlySet<CaReplaceReason> = new Set(['renew', 'expiring', 'expired']);

/**
 * Move each existing file to `<name>.replaced-<UTC timestamp>` beside it, and
 * return the new paths. A second replacement in the same second gets a
 * counter rather than overwriting the first one's files.
 */
function keepReplaced(files: readonly string[]): string[] {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const present = files.filter(f => fs.existsSync(f));
  if (present.length === 0) return [];
  const taken = (suffix: string) => present.some(f => fs.existsSync(f + suffix));
  let suffix = `.replaced-${stamp}`;
  let n = 2;
  while (taken(suffix)) {
    suffix = `.replaced-${stamp}-${n}`;
    n++;
  }
  return present.map(f => {
    fs.renameSync(f, f + suffix);
    return f + suffix;
  });
}

export class CertFactory {
  private caState: LoadedCaState | null = null;
  private certCache = new Map<string, { credentials: TLSCredentials; renewAt: number }>();
  private contextCache = new Map<string, { context: tls.SecureContext; renewAt: number }>();
  // Single shared key pair for all host certs — generated once, reused forever.
  private hostKeyPair: KeyPairState | null = null;

  /**
   * @param crlUrl CRL distribution point embedded in the CA and in every leaf.
   *   Defaults to loopback on the default dashboard port, which is what a
   *   single-machine install wants. A server whose dashboard moved, or one
   *   serving remote clients, passes its own reachable URL (see `crlUrlFor`).
   */
  constructor(private readonly crlUrl: string = crlUrlFor(undefined)) {}

  /** Pre-generate the shared host key during setup so getHostCert never blocks mid-request. */
  warmHostKey(): void {
    if (!this.hostKeyPair) {
      this.hostKeyPair = generateRsa2048();
    }
  }

  /**
   * Keep the CA already on disk when it is still usable, otherwise make one.
   *
   * Every client, container and machine that trusts the CA breaks when it is
   * replaced, so `llm-fw setup` must not replace it just because it ran again
   * (it tells a non-admin user to re-run it elevated). Usable means: both files
   * load, the key belongs to the certificate, it has not expired, and its CRL
   * distribution point is the one this install serves, since that URL is baked
   * into the CA and Windows Schannel rejects leaves whose CRL it cannot fetch.
   * A CA within CA_RENEW_WITHIN_DAYS of its end is replaced too: setup trusts
   * the new one, and waiting would break every client on the day it expires.
   */
  ensureCA(opts: { renew?: boolean } = {}): EnsureCaResult {
    // `renew` (setup --renew-ca, #980) replaces a CA that is still usable, such
    // as a ten-year one issued before the lifetime was cut.
    const reason = this.caProblem() ?? (opts.renew ? 'renew' : null);
    if (reason === null) return { outcome: 'reused' };
    // caProblem loaded the old certificate whenever it could be read.
    const replacedThumbprint = this.caState?.x509.fingerprint.replace(/:/g, '').toLowerCase();
    this.caState = null;
    if (RETIRES_KEY.has(reason)) fs.rmSync(caKeyPath(), { force: true });
    // Keep what is being replaced (#692): the pair a replacement overwrote was
    // the only evidence of why it happened. A retired key is not kept.
    const keptAs = keepReplaced([caCertPath(), caKeyPath()]);
    this.generateCA();
    return {
      outcome: 'generated', reason,
      ...(keptAs.length ? { keptAs } : {}),
      ...(replacedThumbprint ? { replacedThumbprint } : {}),
    };
  }

  /** The first check the CA on disk fails, or null when it is usable. */
  private caProblem(): CaReplaceReason | null {
    if (!fs.existsSync(caCertPath()) || !fs.existsSync(caKeyPath())) return 'missing';
    let ca: LoadedCaState;
    try {
      this.loadCA();
      ca = this.caState!;
    } catch {
      return 'unreadable';
    }
    if (!ca.x509.checkPrivateKey(ca.key)) return 'key-mismatch';
    const left = ca.x509.validToDate.getTime() - Date.now();
    if (left <= 0) return 'expired';
    if (left < CA_RENEW_WITHIN_DAYS * DAY_MS) return 'expiring';
    const cdp = ca.extensions.get('2.5.29.31');
    if (cdp === undefined || !cdp.equals(cdpSequence(this.crlUrl))) return 'crl-url';
    return null;
  }

  generateCA(): TLSCredentials {
    const dir = getLlmFwDir();
    fs.mkdirSync(dir, { recursive: true });
    restrictDirPermissions(dir);

    const creds = issueInMemoryCA('llm-fw Local CA', this.crlUrl);

    fs.writeFileSync(caCertPath(), creds.cert, { encoding: 'utf8' });
    // Owner-only on POSIX in its own right, not only through the 0700 directory.
    fs.writeFileSync(caKeyPath(), creds.key, { encoding: 'utf8', mode: 0o600 });

    this.caState = parseLoadedCa(creds.cert, creds.key);
    this.warmHostKey();

    return creds;
  }

  loadCA(): TLSCredentials {
    const certPem = fs.readFileSync(caCertPath(), 'utf8');
    const keyPem = fs.readFileSync(caKeyPath(), 'utf8');

    this.caState = parseLoadedCa(certPem, keyPem);

    return { cert: certPem, key: keyPem };
  }

  private getOrLoadCA(): LoadedCaState {
    if (this.caState) return this.caState;

    if (fs.existsSync(caCertPath())) {
      this.loadCA();
      return this.caState!;
    }

    throw new Error('CA not found. Run: llm-fw setup');
  }

  // Generate an empty CRL signed by the CA and write it to ~/.llm-fw/ca.crl.
  // Schannel (Windows) checks the CRL Distribution Point in every cert; without
  // a reachable CRL it reports "revocation status unknown" and rejects the cert.
  generateAndSaveCRL(): void {
    const ca = this.getOrLoadCA();

    const now = new Date();
    const nextUpdate = new Date(now.getTime() + 10 * 365 * 24 * 60 * 60 * 1000);
    const algId = derAlgSha256WithRsa();

    // TBSCertList (no revokedCertificates → empty CRL), reusing the CA's exact
    // issuer Name DER bytes so byte-level name matching always succeeds.
    const tbsCertList = derSeq(
      algId,
      ca.issuerDer,
      derTime(now),
      derTime(nextUpdate),
    );

    const sigBytes = cryptoSign('sha256', tbsCertList, ca.key);
    const crlDer = derSeq(
      tbsCertList,
      algId,
      derBitString(sigBytes, 0),
    );

    fs.writeFileSync(crlPath(), crlDer);
  }

  getHostCert(hostname: string): TLSCredentials {
    return this.hostCertEntry(hostname).credentials;
  }

  private hostCertEntry(hostname: string): { credentials: TLSCredentials; renewAt: number } {
    const cached = lruGet(this.certCache, hostname);
    if (cached && Date.now() < cached.renewAt) return cached;

    const ca = this.getOrLoadCA();
    this.warmHostKey();
    const credentials = issueHostCertFromLoadedCa(hostname, ca, this.crlUrl, this.hostKeyPair!);
    const entry = { credentials, renewAt: Date.parse(new X509Certificate(credentials.cert).validTo) - RENEW_BEFORE_MS };
    lruSet(this.certCache, hostname, entry, MAX_CACHED_CERTS);
    return entry;
  }

  /**
   * The host's certificate as a TLS context, built once. Parsing the key and
   * certificate on every connection took 4% of the busy time of a workload with
   * one connection per request, on the thread that serves every client. Bounded
   * because the sinkhole takes the hostname from a client's SNI.
   */
  getHostSecureContext(hostname: string): tls.SecureContext {
    const cached = lruGet(this.contextCache, hostname);
    if (cached && Date.now() < cached.renewAt) return cached.context;
    const { credentials: { key, cert }, renewAt } = this.hostCertEntry(hostname);
    const context = tls.createSecureContext({ key, cert });
    lruSet(this.contextCache, hostname, { context, renewAt }, MAX_CACHED_CONTEXTS);
    return context;
  }
}

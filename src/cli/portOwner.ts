import http from 'node:http';
import net from 'node:net';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, readlink } from 'node:fs/promises';
import { endianness } from 'node:os';
import { systemTool } from '../systemTool.js';

/**
 * Freeing llm-fw's own ports before `start` binds them (#863).
 *
 * `start` used to kill whatever listened on the proxy or dashboard port,
 * which could be anything: a dev server on 8080, another tool on 7731. A
 * process's command line does not say reliably that it is llm-fw (`node
 * dist/cli/index.js start` names nothing), so the port is asked instead: the
 * proxy answers a plain HTTP request with a 501 that names llm-fw, and the
 * dashboard's page does too. Only an owner whose port answers that way is
 * stopped.
 */
const execFileAsync = promisify(execFile);

export interface PortOwnerDeps {
  os: NodeJS.Platform;
  /** Runs a program without a shell and returns its stdout; throws on failure. */
  run: (file: string, args: string[]) => string;
  selfPid: number;
}

/** The commands that list who listens on `port`, in the order they are tried. No shell, so the port can never be read as a command. */
function ownerQueries(port: number, os: NodeJS.Platform): Array<{ file: string; args: string[]; parse: (out: string) => number[] }> {
  if (os === 'win32') {
    return [{
      file: systemTool('netstat', os), args: ['-ano'],
      parse: out => out.split(/\r?\n/).flatMap(line => {
        const m = /:(\d+)\s+\S+\s+LISTENING\s+(\d+)/.exec(line);
        return m && Number(m[1]) === port ? [Number(m[2])] : [];
      }),
    }];
  }
  return [
    { file: 'lsof', args: ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], parse: out => out.trim().split('\n').map(s => Number.parseInt(s, 10)) },
    // iproute2, where lsof is not installed (a slim container, #982). It shows
    // the pid of a socket this user owns: "users:(("lean-ctx",pid=123,fd=9))".
    {
      file: 'ss', args: ['-Hltnp', `sport = :${port}`],
      parse: out => [...out.matchAll(/pid=(\d+)/g)].map(m => Number(m[1])),
    },
  ];
}

function owners(found: number[], selfPid: number): number[] {
  const pids = new Set(found.filter(pid => Number.isInteger(pid) && pid > 0));
  pids.delete(selfPid);
  return [...pids];
}

/** The processes listening on `port`, this one excluded. */
export function listeningPids(port: number, deps: PortOwnerDeps): number[] {
  for (const q of ownerQueries(port, deps.os)) {
    try {
      return owners(q.parse(deps.run(q.file, q.args)), deps.selfPid);
    } catch { /* the tool is missing: try the next one */ }
  }
  return [];
}

/** One listening socket on a port: the address it is bound to, and its process when the tool may show it. */
export interface Listener { address: string; pid: number | null }

/** "127.0.0.1:43123", "[::1]:43123", "*:43123" to the address, without brackets. */
function addressOf(local: string): string {
  const at = local.lastIndexOf(':');
  return (at < 0 ? local : local.slice(0, at)).replace(/^\[|\]$/g, '');
}

/**
 * Who listens on `port`, socket by socket, without blocking the event loop:
 * the lean-ctx module asks on a request's path (#982). Null when nothing
 * could tell, which is not "nobody". netstat on Windows shows every
 * account's sockets with their pids. On Linux /proc is read first: it needs
 * no tool, which the slim container image has none of, and like `ss` it
 * shows every account's sockets and the pid of this account's only, so a
 * socket without one is another account's. `lsof` (macOS, or Linux without
 * either) shows this account's sockets only. `firstPid`, the process
 * expected to hold the port, is looked at first. Each tool gets `timeoutMs`:
 * `netstat` answers in 50 ms on an idle Windows machine and took 13 to 23 s
 * with its CPUs three times oversubscribed (#1013).
 */
export async function listenersAsync(port: number, os: NodeJS.Platform = process.platform, firstPid?: number, timeoutMs = 5000): Promise<Listener[] | null> {
  const run = async (file: string, args: string[]): Promise<string | null> => {
    try {
      return (await execFileAsync(file, args, { windowsHide: true, timeout: timeoutMs, encoding: 'utf8' })).stdout;
    } catch (err) {
      // lsof exits 1 when nothing matches: an answer, not a missing tool.
      return file === 'lsof' && (err as { code?: unknown }).code === 1 ? '' : null;
    }
  };
  if (os === 'win32') {
    const out = await run(systemTool('netstat', os), ['-ano']);
    return out === null ? null : parseNetstatListeners(out, port);
  }
  if (os === 'linux') {
    const proc = await procListeners(port, realProcFs, firstPid);
    if (proc !== null) return proc;
    const out = await run('ss', ['-Hltnp', `sport = :${port}`]);
    if (out !== null) return parseSsListeners(out, port);
  }
  const out = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pn']);
  return out === null ? null : parseLsofListeners(out, port);
}

/** `netstat -ano` lines: "  TCP    127.0.0.1:43123    0.0.0.0:0    LISTENING    25164". */
export function parseNetstatListeners(out: string, port: number): Listener[] {
  return out.split(/\r?\n/).flatMap(line => {
    const m = /^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)\s*$/.exec(line);
    if (!m || !m[1]!.endsWith(`:${port}`)) return [];
    return [{ address: addressOf(m[1]!), pid: Number(m[2]) }];
  });
}

/** `ss -Hltnp` lines: "LISTEN 0 511 127.0.0.1:43123 0.0.0.0:* users:(("lean-ctx",pid=123,fd=9))". */
export function parseSsListeners(out: string, port: number): Listener[] {
  return out.split(/\r?\n/).flatMap(line => {
    const cols = line.trim().split(/\s+/);
    const local = cols[3];
    if (cols[0] !== 'LISTEN' || !local?.endsWith(`:${port}`)) return [];
    const pid = /pid=(\d+)/.exec(line);
    return [{ address: addressOf(local), pid: pid ? Number(pid[1]) : null }];
  });
}

/** `lsof -F pn` output: a "p<pid>" line, then one "n<address>:<port>" line per socket of that process. */
export function parseLsofListeners(out: string, port: number): Listener[] {
  const found: Listener[] = [];
  let pid: number | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('p')) pid = Number.parseInt(line.slice(1), 10) || null;
    else if (line.startsWith('n') && line.endsWith(`:${port}`)) found.push({ address: addressOf(line.slice(1)), pid });
  }
  return found;
}

/** The parts of the file system procListeners reads, for tests. */
export interface ProcFs {
  readFile: (path: string) => Promise<string>;
  readdir: (path: string) => Promise<string[]>;
  readlink: (path: string) => Promise<string>;
  /** /proc/net/tcp prints each address word in the host's byte order. */
  littleEndian: boolean;
}

const realProcFs: ProcFs = {
  readFile: path => readFile(path, 'utf8'),
  readdir: path => readdir(path),
  readlink: path => readlink(path),
  littleEndian: endianness() === 'LE',
};

/** One 32-bit word of a /proc/net/tcp address as its four bytes, in network order. */
function wordBytes(hex: string, littleEndian: boolean): number[] {
  const bytes = [0, 2, 4, 6].map(i => Number.parseInt(hex.slice(i, i + 2), 16));
  return littleEndian ? bytes.reverse() : bytes;
}

function procAddress(hex: string, littleEndian: boolean): string {
  if (hex.length === 8) return wordBytes(hex, littleEndian).join('.');
  const bytes = [0, 8, 16, 24].flatMap(i => wordBytes(hex.slice(i, i + 8), littleEndian));
  const groups = Array.from({ length: 8 }, (_, i) => ((bytes[2 * i]! << 8) | bytes[2 * i + 1]!).toString(16));
  // The URL parser writes an IPv6 address in its shortest form (::1, ::).
  return new URL(`http://[${groups.join(':')}]/`).hostname.replace(/^\[|\]$/g, '');
}

/**
 * `/proc/net/tcp` or `tcp6`: the listening sockets (state 0A) on `port`, with
 * their inodes. A line is "sl local rem st ... uid timeout inode", the local
 * address as hex words and the port as hex.
 */
export function parseProcNetTcp(out: string, port: number, littleEndian: boolean): Array<{ address: string; inode: string }> {
  return out.split('\n').flatMap(line => {
    const cols = line.trim().split(/\s+/);
    const local = /^([\dA-F]{8}|[\dA-F]{32}):([\dA-F]{4})$/i.exec(cols[1] ?? '');
    if (!local || cols[3] !== '0A' || Number.parseInt(local[2]!, 16) !== port || !/^\d+$/.test(cols[9] ?? '')) return [];
    return [{ address: procAddress(local[1]!, littleEndian), inode: cols[9]! }];
  });
}

/**
 * Who listens on `port`, from /proc alone (#982). Each socket's process is
 * the one whose `/proc/<pid>/fd` links to `socket:[<inode>]`; another
 * account's process cannot be read, so its socket has no pid, as with `ss`.
 * `firstPid` is read first, and the walk stops once every socket is placed.
 * Null when /proc/net/tcp cannot be read.
 */
export async function procListeners(port: number, fs: ProcFs = realProcFs, firstPid?: number): Promise<Listener[] | null> {
  let sockets: Array<{ address: string; inode: string }>;
  try {
    sockets = parseProcNetTcp(await fs.readFile('/proc/net/tcp'), port, fs.littleEndian);
  } catch {
    return null;
  }
  try {
    sockets.push(...parseProcNetTcp(await fs.readFile('/proc/net/tcp6'), port, fs.littleEndian));
  } catch { /* no IPv6 */ }
  const owner = new Map<string, number | null>(sockets.map(s => [`socket:[${s.inode}]`, null]));
  let left = owner.size;
  // Places the sockets one process holds; one whose fds cannot be read
  // (another account's process, or gone) places none.
  const place = async (pid: string): Promise<void> => {
    let fds: string[];
    try {
      fds = await fs.readdir(`/proc/${pid}/fd`);
    } catch {
      return;
    }
    for (const fd of fds) {
      const link = await fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => '');
      if (owner.get(link) === null) {
        owner.set(link, Number(pid));
        left--;
      }
    }
  };
  if (firstPid !== undefined && left > 0) await place(String(firstPid));
  if (left > 0) {
    let pids: string[];
    try {
      pids = (await fs.readdir('/proc')).filter(name => /^\d+$/.test(name) && name !== String(firstPid));
    } catch {
      return null;
    }
    for (const pid of pids) {
      if (left === 0) break;
      await place(pid);
    }
  }
  return sockets.map(s => ({ address: s.address, pid: owner.get(`socket:[${s.inode}]`) ?? null }));
}

/** Whether the server on 127.0.0.1:`port` answers a plain GET the way llm-fw's proxy or dashboard does. */
export function answersAsLlmFw(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise(resolve => {
    let body = '';
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: timeoutMs, headers: { host: `127.0.0.1:${port}` } }, res => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        if (body.length < 65_536) body += chunk;
      });
      res.on('end', () => resolve(body.includes('llm-fw')));
      res.on('error', () => resolve(false));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/**
 * Stop the owners of `port` when it answers as llm-fw. Returns the owners
 * found and whether they were stopped; the caller refuses to start when an
 * owner was found and not stopped.
 */
export async function freeLlmFwPort(
  port: number,
  deps: PortOwnerDeps & { kill: (pid: number) => void; probe?: (port: number) => Promise<boolean> },
): Promise<{ owners: number[]; stopped: boolean }> {
  const owners = listeningPids(port, deps);
  if (owners.length === 0) return { owners, stopped: false };
  if (!await (deps.probe ?? answersAsLlmFw)(port)) return { owners, stopped: false };
  for (const pid of owners) {
    try { deps.kill(pid); } catch { /* gone already */ }
  }
  return { owners, stopped: true };
}

/** The real programs, for `start`. */
export const systemPortDeps: PortOwnerDeps & { kill: (pid: number) => void } = {
  os: process.platform,
  run: (file, args) => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
  selfPid: process.pid,
  kill: pid => process.kill(pid),
};

/**
 * Whether `port` can be bound on `host`, the address llm-fw will listen on,
 * retried until `timeoutMs`. Bound without a host, the check took the
 * wildcard address, which on Windows succeeds while another program holds
 * 127.0.0.1:<port> (#863).
 */
export async function waitForPortFree(port: number, host: string, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const free = await new Promise<boolean>(resolve => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, host, () => srv.close(() => resolve(true)));
    });
    if (free) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(r => setTimeout(r, 100));
  }
}

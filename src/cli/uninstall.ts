import fs from 'node:fs';
import { join } from 'node:path';
import { homedir, platform } from 'node:os';
import { execFileSync } from 'node:child_process';
import { removePortRedirect as removeRedirect, PF_ANCHOR } from './portRedirect.js';
import { systemTool } from '../systemTool.js';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { isElevated, getIdeSettingsPaths, readPriorEnv, readRegEnv, readUserEnv } from './setup.js';
import { LLMFW_USER_ENV, planEnvRestore } from './userEnv.js';
import { serializeLike } from './jsonFormat.js';
import { loadConfig, writeUserConfigFile } from '../config/config.js';
import { getLlmFwDir } from '../config/paths.js';
import { run as stopFirewall } from './stop.js';
import { serviceInstalled, uninstallService } from './service.js';

/**
 * `llm-fw uninstall` — reverse every change `setup` (and `setup-judge`) made,
 * returning the machine to its pre-install state.
 *
 * Install touches six classes of state, and uninstall undoes each:
 *   1. Files under ~/.llm-fw/      — CA key/cert/CRL, model cache, whitelist,
 *                                     mode + pid.
 *   2. The OS trust store          — the root CA was added so leaf certs verify.
 *   3. The hosts file + a port      — the sinkhole redirect (elevated installs).
 *      redirect rule
 *   4. A .llm-fw.json in the cwd    — judge settings setup-judge wrote before
 *                                     0.9.1. Reported, never edited: it may
 *                                     belong to a cloned repository.
 *   5. IDE proxy settings           — http.proxy / http.proxyStrictSSL written
 *                                     to VS Code / Antigravity settings.json.
 *   6. Env vars                     — HTTPS_PROXY / NODE_EXTRA_CA_CERTS removed
 *                                     from the registry (Windows) or shell
 *                                     profiles (macOS/Linux); active shell
 *                                     sessions still need a manual unset.
 *
 * The OS-touching steps are best-effort: each is wrapped so a single failure
 * (e.g. the rule was already gone, or we lack admin) reports a clear line and a
 * manual command instead of aborting the whole uninstall. The pure helpers
 * (hosts-block stripping, judge-config stripping) are exported so they can be
 * unit-tested without mutating the host.
 */

// ── pure helpers (unit-tested) ────────────────────────────────────────────────

// Shared with setup (which strips before re-appending); re-exported so existing
// importers/tests keep working.
import { stripSinkholeBlock } from './hosts.js';
export { stripSinkholeBlock };

/**
 * Strip the env-var exports `setup` (`addProfileEnvVars`) wrote into a shell
 * profile: the `# llm-fw env` marker, an HTTPS_PROXY export pointing at a
 * loopback proxy (any port), the NO_PROXY exclusion list setup wrote, and a
 * NODE_EXTRA_CA_CERTS export pointing at `~/.llm-fw/ca.crt`. A user's own
 * corporate-proxy, exclusion list, or unrelated CA export is left untouched.
 * Returns the cleaned text.
 */
export function stripProfileEnvVars(profileContent: string): string {
  const lines = profileContent.split(/\r?\n/);
  const cleanedLines = lines.filter(line => {
    const trimmed = line.trim();
    if (trimmed === '# llm-fw env') return false;
    if (trimmed.startsWith('export HTTPS_PROXY=') && (trimmed.includes('127.0.0.1:') || trimmed.includes('localhost:'))) {
      return false;
    }
    // Ours contains loopback; a user's own list (".mycompany.com") does not.
    if (trimmed.startsWith('export NO_PROXY=') && trimmed.includes('127.0.0.1')) {
      return false;
    }
    if (trimmed.startsWith('export NODE_EXTRA_CA_CERTS=') && trimmed.includes('.llm-fw/ca.crt')) {
      return false;
    }
    return true;
  });
  return cleanedLines.join('\n');
}

/**
 * Strip IDE proxy keys (http.proxy and http.proxyStrictSSL) if they match llm-fw.
 */
export function stripIdeProxyConfig(parsed: Record<string, unknown>): Record<string, unknown> {
  const next = { ...parsed };
  const currentProxy = next['http.proxy'];

  if (typeof currentProxy === 'string' && (/(?:127\.0\.0\.1|localhost|::1):\d+/.test(currentProxy))) {
    delete next['http.proxy'];
    delete next['http.proxyStrictSSL'];
  }
  return next;
}

/**
 * settings.json text with llm-fw's proxy keys removed, in the file's own
 * formatting, or null when there is nothing of ours to remove (or the file has
 * comments and cannot be rewritten without losing them).
 */
export function removeIdeProxy(content: string): string | null {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return null;
  }
  const cleaned = stripIdeProxyConfig(config);
  if (JSON.stringify(config) === JSON.stringify(cleaned)) return null;
  return serializeLike(content, cleaned);
}

// ── OS-touching steps ─────────────────────────────────────────────────────────

const ok = (msg: string) => console.log(`  ✓ ${msg}`);
const skip = (msg: string) => console.log(`  • ${msg}`);
const warn = (msg: string) => console.warn(`  ⚠ ${msg}`);

/** Stop a running firewall so we don't pull the trust anchor / hosts entries
 *  out from under a live proxy. Delegates to `llm-fw stop`: a SIGTERM of its
 *  own was TerminateProcess on Windows and skipped the graceful shutdown. */
export async function stopRunningProxy(llmfwDir: string): Promise<void> {
  if (!fs.existsSync(join(llmfwDir, 'llm-fw.pid'))) return;
  await stopFirewall({ dir: llmfwDir, log: ok });
}

const CA_NAME = 'llm-fw Local CA';
const MAC_SECURITY = systemTool('security', 'darwin');
const MAC_KEYCHAIN = '/Library/Keychains/System.keychain';
/** Copies of the CA a macOS delete loop removes at most: one per CA regeneration. */
const MAX_MAC_COPIES = 50;

/**
 * Where the CA can be on Windows: the machine Root store (an elevated setup)
 * and the user's own (a non-elevated setup follows the `certutil -user`
 * advice in setup and doctor). Uninstall used to look in the machine store
 * only and left the user-store copy trusted (#921).
 */
const WINDOWS_STORES: { label: string; flags: string[]; manual: string }[] = [
  { label: 'machine', flags: [], manual: `certutil -delstore -f Root "${CA_NAME}"   (run elevated)` },
  { label: 'user', flags: ['-user'], manual: `certutil -user -delstore -f Root "${CA_NAME}"` },
];

/** Remove the root CA from the OS trust store. Needs elevation, except a Windows user store. */
export function removeCaFromTrustStore(os: NodeJS.Platform = platform()): void {
  // Look first: a non-elevated setup never installed the CA, and reporting a
  // failed delete of something absent sends the user off to re-run elevated
  // for nothing. Reading the store needs no elevation on any OS.
  if (os === 'win32') {
    const certutil = systemTool('certutil', os);
    const present = WINDOWS_STORES.filter(s => probe(() => execFileSync(certutil, [...s.flags, '-store', 'Root', CA_NAME], { stdio: 'ignore' })));
    if (present.length === 0) {
      skip('CA not in the OS trust store — nothing to remove');
      return;
    }
    for (const store of present) {
      if (probe(() => execFileSync(certutil, [...store.flags, '-delstore', '-f', 'Root', CA_NAME], { stdio: 'ignore' }))) {
        ok(`CA removed from the ${store.label} trust store`);
      } else {
        warn(`Could not remove the CA from the ${store.label} trust store automatically. Remove it manually:`);
        warn(`  ${store.manual}`);
      }
    }
    return;
  }
  if (!caInTrustStore(os)) {
    skip('CA not in the OS trust store — nothing to remove');
    return;
  }
  try {
    if (os === 'darwin') {
      // delete-certificate removes one match per call, and every CA
      // regeneration left another copy: delete until none is found (#921).
      let copies = 0;
      while (caInTrustStore(os)) {
        if (++copies > MAX_MAC_COPIES) throw new Error('the CA is still there');
        execFileSync(MAC_SECURITY, ['delete-certificate', '-c', CA_NAME, MAC_KEYCHAIN], { stdio: 'ignore' });
      }
    } else {
      const installed = '/usr/local/share/ca-certificates/llm-fw-ca.crt';
      if (fs.existsSync(installed)) fs.unlinkSync(installed);
      execFileSync(systemTool('update-ca-certificates', 'linux'), ['--fresh'], { stdio: 'ignore' });
    }
    ok('CA removed from OS trust store');
  } catch {
    warn('Could not remove the CA from the OS trust store automatically. Remove it manually:');
    if (os === 'darwin') warn(`  sudo security delete-certificate -c "${CA_NAME}" ${MAC_KEYCHAIN}   (once per copy)`);
    else warn(`  sudo rm -f /usr/local/share/ca-certificates/llm-fw-ca.crt && sudo update-ca-certificates --fresh`);
  }
}

/** True when the command ran without an error. */
function probe(run: () => unknown): boolean {
  try {
    run();
    return true;
  } catch {
    return false;
  }
}

/** Whether the llm-fw CA is installed on macOS or Linux. */
function caInTrustStore(os: NodeJS.Platform): boolean {
  if (os !== 'darwin') return fs.existsSync('/usr/local/share/ca-certificates/llm-fw-ca.crt');
  return probe(() => execFileSync(MAC_SECURITY, ['find-certificate', '-c', CA_NAME, MAC_KEYCHAIN], { stdio: 'ignore' }));
}

/** Restore the hosts file by stripping the sinkhole block, then drop the backup. */
function restoreHostsFile(targets: string[]): void {
  const hostsPath = platform() === 'win32'
    ? 'C:\\Windows\\System32\\drivers\\etc\\hosts'
    : '/etc/hosts';
  const backupPath = hostsPath + '.llm-fw.bak';
  try {
    const current = fs.readFileSync(hostsPath, 'utf8');
    if (current.includes('# llm-fw sinkhole') ||
        current.split(/\r?\n/).some(l => {
          const p = l.trim().split(/\s+/);
          return (p[0] === '127.0.0.1' || p[0] === '::1') && p.slice(1).some(h => targets.includes(h));
        })) {
      const cleaned = stripSinkholeBlock(current, targets);
      fs.writeFileSync(hostsPath, cleaned, 'utf8');
      ok('Sinkhole entries removed from hosts file');
    } else {
      skip('No sinkhole entries in hosts file');
    }
    if (fs.existsSync(backupPath)) { fs.unlinkSync(backupPath); ok('Removed hosts backup (.llm-fw.bak)'); }
  } catch (err) {
    warn('Could not edit the hosts file (needs admin/root): ' + (err as Error).message);
  }
}

/** Delete the OS-level :443 → httpsPort redirect that the sinkhole installs. */
export function removePortRedirect(httpsPort: number, os: NodeJS.Platform = platform()): void {
  try {
    if (os === 'win32') {
      // Each rule on its own (#921): with the IPv4 rule already gone, its
      // failed delete used to skip the IPv6 one, which kept [::1]:443 pointing
      // at a sinkhole that no longer runs.
      const removed = ([['v4tov4', '127.0.0.1', '127.0.0.1:443'], ['v6tov4', '::1', '[::1]:443']] as const).filter(([kind, listen]) => {
        try {
          execFileSync(systemTool('netsh', os), ['interface', 'portproxy', 'delete', kind, 'listenport=443', `listenaddress=${listen}`], { stdio: 'ignore' });
          return true;
        } catch { return false; }
      });
      if (removed.length === 0) throw new Error('no portproxy rule');
      ok(`Removed netsh port redirect (${removed.map(r => r[2]).join(', ')})`);
    } else {
      // Only llm-fw's own pf anchor on macOS, where `pfctl -F nat` flushed
      // every NAT rule on the host; every copy of the iptables rule on Linux (#863).
      removeRedirect(os, httpsPort);
      ok(os === 'darwin' ? `Flushed pf anchor ${PF_ANCHOR}` : 'Removed iptables :443 redirect');
    }
  } catch {
    skip('No port redirect to remove (or needs admin/root)');
  }
}

/**
 * A note about a `.llm-fw.json` in `dir`, or undefined when there is none.
 *
 * Older setup-judge versions wrote judge settings there, and uninstall used to
 * strip or delete it. llm-fw has not read a config file from the working
 * directory since 0.9.1, so it has no claim on one: run inside a cloned
 * repository, that cleanup edited the repository's own file. Now it is only
 * reported.
 */
export function noteProjectConfig(dir: string): string | undefined {
  const configPath = join(dir, '.llm-fw.json');
  if (!fs.existsSync(configPath)) return undefined;
  return `${configPath} is not read by llm-fw (since 0.9.1) and was left as it is; delete it if llm-fw wrote it`;
}

// What uninstall deletes from ~/.llm-fw (#322), with what each file means to
// the user. The policy: what makes this machine intercept traffic always
// goes; what the user authored stays unless --purge; the licence key always
// stays, since losing it costs a purchase.
const REMOVED_FILES: ReadonlyArray<readonly [string, string]> = [
  ['ca.crt', ''], ['ca.key', ''], ['ca.crl', ''], ['llm-fw.pid', ''], ['llm-fw.state.json', ''], ['llm-fw.stop', ''],
  ['local-token', ''],
];
const PURGED_FILES: ReadonlyArray<readonly [string, string]> = [
  ['config.json', 'your settings'],
  ['whitelist.json', 'events recorded as false positives (audit only)'],
  ['suppressions.json', 'false positives that unblock future matches'],
  ['audit.jsonl', 'audit log'], ['audit.jsonl.1', 'rotated audit log'],
  ['ocr-cache', 'OCR cache'],
  ['tool-usage.json', 'which offered tools your clients called (Tool Usage module)'],
  ['usage-clients.json', 'how each client\'s conversations used the prompt cache (Usage Meter module)'],
  ['provider-costs.json', 'tokens and cost per provider and model (Provider Costs module)'],
];

/**
 * Remove the `proxy.mode` setup wrote from config.json, keeping every other
 * setting; delete the file when that was all it held. Left in place, the mode
 * survives an uninstall and the next `start` acts on it, re-adding the
 * sinkhole's hosts entries. Returns true when the file changed.
 */
export function stripSetupMode(configPath: string): boolean {
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>; } catch { return false; }
  const proxy = parsed.proxy as Record<string, unknown> | undefined;
  if (!proxy || typeof proxy !== 'object' || !('mode' in proxy)) return false;
  delete proxy.mode;
  if (Object.keys(proxy).length === 0) delete parsed.proxy;
  if (Object.keys(parsed).length === 0) fs.rmSync(configPath, { force: true });
  else writeUserConfigFile(configPath, parsed);
  return true;
}

/**
 * Remove the files llm-fw created under ~/.llm-fw, then the dir if it's empty.
 * Reports each file it removed and each one it left, so a surviving ~/.llm-fw
 * (licence key, settings, audit log, suppressions) is explained rather than
 * discovered.
 */
export function removeLlmfwFiles(llmfwDir: string, opts: { keepModel: boolean; purge: boolean }): void {
  const removed: string[] = [];
  // CA pairs a replacement kept for diagnosis (#692): a CA key like any other.
  let kept: string[] = [];
  try { kept = fs.readdirSync(llmfwDir).filter(f => /^ca\.(crt|key)\.replaced-/.test(f)); } catch { /* no dir */ }
  const keptFiles = kept.map(f => [f, 'a CA that setup replaced'] as const);
  for (const [f, meaning] of opts.purge ? [...REMOVED_FILES, ...keptFiles, ...PURGED_FILES] : [...REMOVED_FILES, ...keptFiles]) {
    const p = join(llmfwDir, f);
    if (!fs.existsSync(p)) continue;
    try { fs.rmSync(p, { recursive: true, force: true }); removed.push(meaning ? `${f} (${meaning})` : f); } catch { /* ignore */ }
  }
  if (!opts.purge && stripSetupMode(join(llmfwDir, 'config.json'))) {
    removed.push('proxy.mode from config.json (the mode setup chose; your other settings are kept)');
  }
  const keepModel = opts.keepModel;
  if (!keepModel && fs.existsSync(join(llmfwDir, 'models'))) {
    try { fs.rmSync(join(llmfwDir, 'models'), { recursive: true, force: true }); removed.push('models/ (model cache)'); } catch { /* ignore */ }
  }
  if (removed.length > 0) ok(`Removed from ${llmfwDir}: ${removed.join(', ')}`);
  // Only rmdir the directory itself if nothing else is left in it.
  let left: string[];
  try { left = fs.readdirSync(llmfwDir); } catch { return; }
  if (left.length === 0) {
    try { fs.rmdirSync(llmfwDir); ok(`Removed ${llmfwDir}`); } catch { /* ignore */ }
    return;
  }
  const isDir = (n: string): boolean => { try { return fs.statSync(join(llmfwDir, n)).isDirectory(); } catch { return false; } };
  ok(`Left in ${llmfwDir}: ${left.map(n => (isDir(n) ? n + '/' : n)).join(', ')}`);
}

const SYSTEM_ENV_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';

/**
 * Undo the environment variables `setup` wrote. Windows: put back each value setup
 * recorded (env-before.json), or delete the variable when none was recorded, and
 * only while it still holds an llm-fw value. Anything the user has changed since is
 * left alone. macOS and Linux: strip the llm-fw lines from the shell profiles.
 */
function removeEnvVars(): void {
  const os = platform();
  try {
    if (os === 'win32') {
      const plan = planEnvRestore(readUserEnv(), readPriorEnv(getLlmFwDir()));
      const restored: string[] = [];
      for (const name of LLMFW_USER_ENV) {
        const value = plan.set[name];
        if (value === undefined) continue;
        execFileSync(systemTool('setx'), [name, value], { stdio: 'ignore' });
        restored.push(name);
      }
      for (const name of plan.remove) {
        try {
          execFileSync(systemTool('reg'), ['delete', 'HKCU\\Environment', '/v', name, '/f'], { stdio: 'ignore' });
        } catch { /* already gone */ }
      }

      // setup never writes the System environment, so only an llm-fw value there is removed.
      const systemRemove = isElevated() ? planEnvRestore(readRegEnv(SYSTEM_ENV_KEY), {}).remove : [];
      for (const name of systemRemove) {
        try {
          execFileSync(systemTool('reg'), ['delete', SYSTEM_ENV_KEY, '/v', name, '/f'], { stdio: 'ignore' });
        } catch { /* already gone */ }
      }

      const removed = [...plan.remove, ...systemRemove];
      if (restored.length || removed.length) {
        if (restored.length) ok(`Restored the values from before setup: ${restored.join(', ')}`);
        if (removed.length) ok(`Removed llm-fw environment variables from registry: ${removed.join(', ')}`);
      } else {
        skip('No llm-fw environment variables found in registry');
      }
    } else {
      // macOS / Linux: clean up shell profiles (~/.bashrc, ~/.zshrc, ~/.profile, ~/.bash_profile)
      const profiles = ['.bashrc', '.zshrc', '.profile', '.bash_profile']
        .map(p => join(homedir(), p))
        .filter(p => fs.existsSync(p));
      
      let modifiedAny = false;
      for (const p of profiles) {
        try {
          const content = fs.readFileSync(p, 'utf8');
          const cleaned = stripProfileEnvVars(content);
          if (content !== cleaned) {
            fs.writeFileSync(p, cleaned, 'utf8');
            modifiedAny = true;
          }
        } catch { /* ignore read/write errors for individual profiles */ }
      }
      
      if (modifiedAny) {
        ok('Cleaned environment variables from shell profile files');
      } else {
        skip('No llm-fw environment variables found in shell profiles');
      }
    }
  } catch (err) {
    warn('Could not clean environment variables automatically: ' + (err as Error).message);
  }
}

/** Scan for IDE settings and remove the proxy settings if they belong to llm-fw. */
function removeIdeProxySettings(): void {
  const paths = getIdeSettingsPaths();
  let modifiedAny = false;

  for (const p of paths) {
    try {
      if (!fs.existsSync(p)) continue;
      const cleaned = removeIdeProxy(fs.readFileSync(p, 'utf8'));
      if (cleaned !== null) {
        fs.writeFileSync(p, cleaned, 'utf8');
        modifiedAny = true;
      }
    } catch { /* ignore individual write/read errors */ }
  }

  if (modifiedAny) {
    ok('Removed proxy settings from IDE configurations');
  }
}

// ── orchestration ─────────────────────────────────────────────────────────────

export async function run(args: string[]): Promise<void> {
  const yes = args.includes('--yes') || args.includes('-y');
  const keepModel = args.includes('--keep-model');
  const purge = args.includes('--purge');

  const config = await loadConfig();
  const llmfwDir = getLlmFwDir();
  const elevated = isElevated();

  console.log('llm-fw uninstall — this reverses every change made by setup:');
  console.log('  • removes the root CA from the OS trust store, and the CA from ~/.llm-fw');
  console.log(purge
    ? '  • --purge: also deletes your settings, false-positive lists and audit log (keeps the licence key)'
    : '  • keeps your settings, false-positive lists, audit log and licence key (--purge deletes all but the licence)');
  console.log('  • removes the auto-start entry install-service registered, if there is one');
  console.log('  • restores the hosts file and removes the :443 port redirect (sinkhole)');
  console.log('  • removes judge settings written to .llm-fw.json');
  console.log(keepModel ? '  • keeps the cached embedding model' : '  • deletes the cached embedding model');

  if (!yes) {
    const rl = createInterface({ input, output });
    const answer = await rl.question('\nProceed? [y/N]: ');
    rl.close();
    if (answer.trim().toLowerCase() !== 'y') { console.log('Aborted.'); return; }
  }

  console.log('\nUninstalling...');

  // 1. Remove the auto-start entry, so nothing starts the firewall again, then
  // stop the proxy so nothing is mid-flight. The entry used to stay (#921).
  if (serviceInstalled()) uninstallService();
  await stopRunningProxy(llmfwDir);

  // 2. OS trust store + sinkhole — all need elevation. Warn once if we lack it.
  if (!elevated) {
    warn('Not running elevated — trust-store / hosts / port-redirect changes may');
    warn('  fail. Re-run elevated to complete them: ' +
      (platform() === 'win32' ? 'Administrator terminal → llm-fw uninstall' : 'sudo llm-fw uninstall'));
  }
  removeCaFromTrustStore();
  restoreHostsFile(config.targets);
  removePortRedirect(config.proxy.httpsPort);

  // 3. Local files.
  const projectNote = noteProjectConfig(process.cwd());
  if (projectNote) skip(projectNote);
  // Before the files go: the values setup recorded (env-before.json) live in llmfwDir.
  removeEnvVars();
  removeLlmfwFiles(llmfwDir, { keepModel, purge });
  removeIdeProxySettings();

  // 4. Remind about the env vars setup told the user to set (we don't own them).
  console.log('\n── Active shell sessions ───────────────────────────────────────────────────');
  console.log('  llm-fw environment variables were removed or restored in the registry/profiles, but');
  console.log('  active shell sessions still retain their values. To clean your current session, run:');
  if (platform() === 'win32') {
    console.log("    Remove-Item Env:HTTPS_PROXY, Env:NO_PROXY, Env:NODE_EXTRA_CA_CERTS   # current session");
  } else {
    console.log("    unset HTTPS_PROXY NO_PROXY NODE_EXTRA_CA_CERTS                  # current session");
  }
  console.log('\n  Note: the Windows IP Helper service (iphlpsvc) and any Ollama judge model are');
  console.log('  shared system resources and are left in place. Remove them yourself if unused:');
  console.log('    ollama rm <model>');

  console.log('\nllm-fw uninstall complete.');
}

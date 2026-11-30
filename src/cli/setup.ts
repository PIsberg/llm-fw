import { CA_RENEW_WITHIN_DAYS, CertFactory, crlUrlFor, type CaReplaceReason, type EnsureCaResult } from '../proxy/certs.js';
import { EmbeddingChecker } from '../detection/embedding.js';
import { loadConfig, readUserConfigFile, writeUserConfigFile } from '../config/config.js';
import { installSinkholeHosts } from './hosts.js';
import { serializeLike } from './jsonFormat.js';
import { getLlmFwDir } from '../config/paths.js';
import { LLMFW_USER_ENV, parseRegQueryValue, recordPriorEnv, type EnvSnapshot } from './userEnv.js';
import fs from 'node:fs';
import { join } from 'node:path';
import { homedir, platform } from 'node:os';
import { execFileSync } from 'node:child_process';
import { addPortRedirect, PF_ANCHOR } from './portRedirect.js';
import { systemTool } from '../systemTool.js';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { writePrivateFile } from '../privateFile.js';

/**
 * The command that adds the CA to the OS trust store, run as root or
 * elevated, so every tool is named by its absolute path (#981, and
 * GHSA-rhc4-5qxh-r96m for Windows). On Linux the file is copied into
 * /usr/local/share/ca-certificates first.
 */
export function caInstallCommand(os: NodeJS.Platform, caCertPath: string, env: NodeJS.ProcessEnv = process.env): [string, string[]] {
  if (os === 'win32') return [systemTool('certutil', os, env), ['-addstore', '-f', 'Root', caCertPath]];
  if (os === 'darwin') return [systemTool('security', os), ['add-trusted-cert', '-d', '-r', 'trustRoot', '-k', '/Library/Keychains/System.keychain', caCertPath]];
  return [systemTool('update-ca-certificates', os), []];
}

/**
 * The commands that take a replaced CA out of the OS trust store, by SHA-1
 * thumbprint (#980): every generation of the CA has the same subject, so a
 * removal by name would take the new one too. Windows looks in the machine
 * and the user Root store, as uninstall does (#921). Linux needs none: setup
 * overwrites its one installed copy before running update-ca-certificates.
 */
export function caUntrustCommands(
  os: NodeJS.Platform, thumbprint: string, env: NodeJS.ProcessEnv = process.env,
): { label: string; file: string; args: string[] }[] {
  if (os === 'win32') {
    const certutil = systemTool('certutil', os, env);
    return [
      { label: 'machine', file: certutil, args: ['-delstore', 'Root', thumbprint] },
      { label: 'user', file: certutil, args: ['-user', '-delstore', 'Root', thumbprint] },
    ];
  }
  if (os === 'darwin') {
    return [{ label: 'System keychain', file: systemTool('security', os), args: ['delete-certificate', '-Z', thumbprint.toUpperCase(), '/Library/Keychains/System.keychain'] }];
  }
  return [];
}

/**
 * Take the CA setup just replaced out of the OS trust store (#980). The proxy
 * signs with the new one, so trust in the old one serves nothing, and after a
 * renewal it is what a leaked old key would still be accepted under. Windows
 * looks before it deletes, so a store that never held it reports nothing.
 */
function untrustReplacedCa(os: NodeJS.Platform, thumbprint: string): void {
  for (const cmd of caUntrustCommands(os, thumbprint)) {
    if (os === 'win32') {
      const lookup = [...cmd.args.slice(0, cmd.args.indexOf('-delstore')), '-store', 'Root', thumbprint];
      try { execFileSync(cmd.file, lookup, { stdio: 'ignore' }); } catch { continue; }
    }
    try {
      execFileSync(cmd.file, cmd.args, { stdio: 'ignore' });
      console.log(`Replaced CA ${thumbprint} removed from the ${cmd.label} trust store.`);
    } catch {
      console.warn(`Could not remove the replaced CA ${thumbprint} from the ${cmd.label} trust store. If it is there, remove it (elevated):`);
      const quote = (a: string): string => (a.includes(' ') ? JSON.stringify(a) : a);
      console.warn('  ' + [cmd.file, ...cmd.args].map(quote).join(' '));
    }
  }
}

/** True when the current process can modify the hosts file / OS port redirects. */
export function isElevated(): boolean {
  if (platform() === 'win32') {
    try {
      // `net session` succeeds only for an elevated (admin) token.
      execFileSync(systemTool('net'), ['session'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
  // POSIX: root is uid 0.
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

/** Resolve existing settings.json paths for VS Code and Antigravity IDE on the host. */
export function getIdeSettingsPaths(): string[] {
  const os = platform();
  const paths: string[] = [];

  if (os === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    paths.push(
      join(appData, 'Antigravity IDE', 'User', 'settings.json'),
      join(appData, 'Code', 'User', 'settings.json')
    );
  } else if (os === 'darwin') {
    paths.push(
      join(homedir(), 'Library', 'Application Support', 'Antigravity IDE', 'User', 'settings.json'),
      join(homedir(), 'Library', 'Application Support', 'Code', 'User', 'settings.json')
    );
  } else {
    paths.push(
      join(homedir(), '.config', 'Antigravity IDE', 'User', 'settings.json'),
      join(homedir(), '.config', 'Code', 'User', 'settings.json')
    );
  }

  return paths.filter(p => fs.existsSync(p));
}

const CA_REPLACED_BECAUSE: Record<CaReplaceReason, string> = {
  'missing': 'was missing its certificate or key',
  'unreadable': 'could not be read',
  'key-mismatch': 'whose key does not belong to its certificate',
  'expired': 'had expired',
  'expiring': `expires within ${CA_RENEW_WITHIN_DAYS} days`,
  'crl-url': 'served another CRL address',
  'renew': 'was renewed as asked (--renew-ca)',
};

/**
 * What setup says about the CA: kept, generated for the first time, or
 * replaced, naming the one check that failed and where the old files were
 * moved (#692). A key that stops matching its certificate means something
 * else wrote into the data directory, which only the kept files can show.
 */
export function caSetupMessage(result: EnsureCaResult): string[] {
  if (result.outcome === 'reused') return ['Existing CA certificate kept (clients that trust it keep working).'];
  if (!result.keptAs?.length) return ['CA certificate generated.'];
  const because = CA_REPLACED_BECAUSE[result.reason];
  const replacing = because.startsWith('whose') ? `one ${because}` : `one that ${because}`;
  return [
    `CA certificate generated, replacing ${replacing}.`,
    `The replaced files were kept as ${result.keptAs.join(' and ')}.`,
  ];
}

/**
 * What to tell the user when the CA could not be installed: this OS's command
 * only. `replaced` is a run that generated a new CA over an existing one: the
 * OS store then still trusts the old CA, so every tool that reads it, Go tools
 * such as Antigravity's `agy` among them, fails TLS from now on (#689).
 */
export function caTrustHint(os: NodeJS.Platform, caCertPath: string, replaced = false): string[] {
  const commands = os === 'win32'
    ? [
        `  In an Administrator terminal:  certutil -addstore -f Root "${caCertPath}"`,
        `  Or without admin, for your user only (Windows asks you to confirm):  certutil -user -addstore -f Root "${caCertPath}"`,
      ]
    : os === 'darwin'
      ? [`  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${caCertPath}"`]
      : [`  sudo cp "${caCertPath}" /usr/local/share/ca-certificates/llm-fw-ca.crt && sudo update-ca-certificates`];
  return [
    'Could not install the CA into the OS trust store (this needs admin/root).',
    ...(replaced
      ? ['  This run replaced the CA llm-fw made earlier, so tools that trusted the old one through the OS trust store now fail TLS until you install this one.']
      : []),
    '  Node.js tools (Claude Code, SDKs) still trust it through NODE_EXTRA_CA_CERTS, set below.',
    '  Go tools such as Antigravity (agy) report "x509: certificate signed by unknown authority" without it,',
    '  and curl, Python and browsers reject the certificate. Trust it manually:',
    ...commands,
  ];
}

/**
 * The commands that load the proxy variables into an already-open terminal.
 * cmd's separator is a bare `&`: `^&` escapes it, so the first `set` would
 * swallow the rest of the line as its value.
 */
export function loadEnvCommands(os: NodeJS.Platform, proxyUrl: string, caCert: string): string[] {
  if (os === 'win32') {
    return [
      '    PowerShell:      $env:HTTPS_PROXY="' + proxyUrl + '"; $env:NODE_EXTRA_CA_CERTS="' + caCert + '"',
      '    Command Prompt:  set "HTTPS_PROXY=' + proxyUrl + '" & set "NODE_EXTRA_CA_CERTS=' + caCert + '"',
    ];
  }
  return ['    export HTTPS_PROXY=' + proxyUrl + ' NODE_EXTRA_CA_CERTS="' + caCert + '"'];
}

/**
 * The Coverage summary. Claude Code honours HTTPS_PROXY, so proxy mode covers
 * it; the sinkhole adds the tools that ignore the variable. Tools that do not
 * read NODE_EXTRA_CA_CERTS only work once the CA is in the OS trust store.
 */
export function coverageLines(opts: {
  sinkhole: boolean; sinkholeWanted: boolean; elevated: boolean; caTrusted: boolean; os?: NodeJS.Platform;
}): string[] {
  const lines = ['  ✓ Proxy mode    — tools that honour HTTPS_PROXY (Claude Code, curl, Python, Go, …)'];
  if (opts.sinkhole) {
    lines.push('  ✓ Sinkhole mode — tools that ignore HTTPS_PROXY (Node.js SDKs, native apps) — no proxy env needed');
  } else if (opts.sinkholeWanted && !opts.elevated) {
    lines.push('  ✗ Sinkhole mode — SKIPPED (needs admin/root). Re-run setup elevated to also');
    lines.push('    cover tools that ignore HTTPS_PROXY (Node.js SDKs, native apps):');
    lines.push((opts.os ?? platform()) === 'win32'
      ? '      Right-click your terminal → "Run as Administrator", then: llm-fw setup'
      : '      sudo llm-fw setup');
  } else {
    lines.push('    (sinkhole skipped via --proxy-only; omit it to also cover tools that');
    lines.push('    ignore HTTPS_PROXY, such as Node.js SDKs and native apps)');
  }
  if (!opts.caTrusted) {
    lines.push('  ⚠ CA not in the OS trust store: Node.js tools trust it via NODE_EXTRA_CA_CERTS,');
    lines.push('    but Go tools (Antigravity\'s agy), curl, Python and browsers reject llm-fw\'s certificate until you trust it');
    lines.push('    (command printed above).');
  }
  return lines;
}

export type IdeProxyEdit =
  | { kind: 'updated'; content: string }
  | { kind: 'unchanged' }
  | { kind: 'unparseable' }
  | { kind: 'foreign-proxy'; proxy: string };

/**
 * Point one IDE settings.json at the proxy. Pure: takes and returns file text,
 * written back in the file's own formatting.
 *
 * A file with comments (JSONC) is left alone rather than rewritten without
 * them, and so is a proxy the user set themselves: llm-fw cannot chain to an
 * upstream proxy, so replacing a corporate one would cut the IDE off.
 */
export function applyIdeProxy(content: string, proxyUrl: string): IdeProxyEdit {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return { kind: 'unparseable' };
  }

  const prevProxy = config['http.proxy'];
  const prevIsOurs = typeof prevProxy === 'string' && /(?:127\.0\.0\.1|localhost|::1):\d+/.test(prevProxy);
  if (typeof prevProxy === 'string' && prevProxy !== '' && !prevIsOurs) {
    return { kind: 'foreign-proxy', proxy: prevProxy };
  }

  let changed = false;
  if (prevProxy !== proxyUrl) {
    config['http.proxy'] = proxyUrl;
    changed = true;
  }
  // TLS verification stays ON: setup installs the CA into the OS trust
  // store and VS Code verifies against system certificates by default.
  // Earlier llm-fw versions set http.proxyStrictSSL=false — undo that
  // weakening when the previous proxy was ours (loopback), but leave a
  // user's own strictSSL setting alone.
  if (config['http.proxyStrictSSL'] === false && prevIsOurs) {
    delete config['http.proxyStrictSSL'];
    changed = true;
  }

  return changed ? { kind: 'updated', content: serializeLike(content, config) } : { kind: 'unchanged' };
}

/** Inject proxy configuration settings to detect and direct IDE network traffic. */
function configureIdeProxies(proxyUrl: string): void {
  const paths = getIdeSettingsPaths();
  let modifiedAny = false;

  for (const p of paths) {
    try {
      const edit = applyIdeProxy(fs.readFileSync(p, 'utf8'), proxyUrl);
      if (edit.kind === 'updated') {
        fs.writeFileSync(p, edit.content, 'utf8');
        modifiedAny = true;
      } else if (edit.kind === 'foreign-proxy') {
        console.log(`  • Left ${p} alone: http.proxy is already set to ${edit.proxy}.`);
      }
    } catch { /* ignore individual write/read errors */ }
  }

  if (modifiedAny) {
    console.log('  ✓ Configured proxy settings in IDE configurations (settings.json).');
  }
}

/**
 * Hosts excluded from the proxy by default.
 *
 * `HTTPS_PROXY` is not selective, and llm-fw cannot make it so: `NO_PROXY` is
 * honoured by the client's HTTP stack, never by the proxy. So the one place the
 * exclusion can be set is here, next to the variable that creates the problem.
 * Without it, setting a proxy sends every HTTPS connection the machine makes
 * through the firewall, loopback included, which for a remote firewall means
 * internal services and package registries leaving the network to reach it.
 */
export const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1';

/**
 * Idempotently add the llm-fw `HTTPS_PROXY` / `NO_PROXY` / `NODE_EXTRA_CA_CERTS`
 * exports to a shell-profile's text. Any previous llm-fw block (marker + loopback
 * proxy / `.llm-fw/ca.crt` exports) is stripped first, so re-running setup never
 * stacks duplicates. Pure (no I/O) so it can be unit-tested; the inverse lives in
 * `uninstall.stripProfileEnvVars`.
 */
export function addProfileEnvVars(
  profileContent: string,
  proxyUrl: string,
  noProxy: string = DEFAULT_NO_PROXY,
): string {
  const kept = profileContent.split(/\r?\n/).filter(line => {
    const t = line.trim();
    if (t === '# llm-fw env') return false;
    if (t.startsWith('export HTTPS_PROXY=') && (t.includes('127.0.0.1:') || t.includes('localhost:'))) return false;
    if (t.startsWith('export NODE_EXTRA_CA_CERTS=') && t.includes('.llm-fw/ca.crt')) return false;
    // Only ours: a user's own exclusion list is theirs to keep. Same
    // content-based discrimination as the HTTPS_PROXY line above.
    if (t.startsWith('export NO_PROXY=') && t.includes('127.0.0.1')) return false;
    return true;
  }).join('\n').replace(/(?<!\n)\n+$/, '');

  const block = `# llm-fw env\nexport HTTPS_PROXY=${proxyUrl}\nexport NO_PROXY="${noProxy}\${NO_PROXY:+,$NO_PROXY}"\nexport NODE_EXTRA_CA_CERTS="$HOME/.llm-fw/ca.crt"\n`;
  return (kept ? kept + '\n\n' : '') + block;
}

/**
 * Which coverage modes this invocation should end up with.
 *
 * Split out and pure so the flag handling is testable. `--sinkhole` used to be
 * described in a comment as "an explicit synonym for the default" but was never
 * read, so asking for it by name on an unprivileged shell silently produced
 * proxy-only mode. A flag that is ignored is worse than one that does not exist,
 * because the user believes they configured something.
 */
export function resolveSetupMode(
  args: string[],
  elevated: boolean,
): { sinkhole: boolean; sinkholeWanted: boolean; error?: string } {
  const proxyOnly = args.includes('--proxy-only');
  const sinkholeAsked = args.includes('--sinkhole');

  if (proxyOnly && sinkholeAsked) {
    return {
      sinkhole: false,
      sinkholeWanted: false,
      error: '--proxy-only and --sinkhole ask for opposite things. Pass one.',
    };
  }
  if (sinkholeAsked && !elevated) {
    return {
      sinkhole: false,
      sinkholeWanted: true,
      error: '--sinkhole needs an elevated shell (admin on Windows, sudo on macOS/Linux). '
        + 'Re-run elevated, or drop the flag to set up proxy mode only.',
    };
  }
  if (proxyOnly) return { sinkhole: false, sinkholeWanted: false };
  // Default: want the sinkhole, take it when we can, degrade with an
  // explanation when we cannot.
  return { sinkhole: elevated, sinkholeWanted: true };
}

/** File under the llm-fw directory that holds the user's Windows env values from before setup. */
export const PRIOR_ENV_FILE = 'env-before.json';

/** Read `key` (e.g. `HKCU\Environment`) for each managed name. An absent variable reads as `null`. */
export function readRegEnv(key: string): EnvSnapshot {
  const snap: EnvSnapshot = {};
  for (const name of LLMFW_USER_ENV) {
    try {
      const out = execFileSync(systemTool('reg'), ['query', key, '/v', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      snap[name] = parseRegQueryValue(out, name);
    } catch {
      // reg exits non-zero when the value does not exist.
      snap[name] = null;
    }
  }
  return snap;
}

export function readUserEnv(): EnvSnapshot {
  return readRegEnv('HKCU\\Environment');
}

/** The values recorded by an earlier setup run. Missing or unreadable reads as nothing recorded. */
export function readPriorEnv(dir: string): EnvSnapshot {
  try {
    const raw = JSON.parse(fs.readFileSync(join(dir, PRIOR_ENV_FILE), 'utf8')) as Record<string, unknown>;
    const snap: EnvSnapshot = {};
    for (const name of LLMFW_USER_ENV) {
      const value = raw[name];
      if (typeof value === 'string' || value === null) snap[name] = value;
    }
    return snap;
  } catch {
    return {};
  }
}

export function writePriorEnv(dir: string, snap: EnvSnapshot): void {
  // Private and whole (#921): a prior HTTPS_PROXY can carry credentials.
  writePrivateFile(join(dir, PRIOR_ENV_FILE), JSON.stringify(snap, null, 2) + '\n');
}

/**
 * Persist `HTTPS_PROXY`, `NO_PROXY` and `NODE_EXTRA_CA_CERTS` so every new shell
 * points at the firewall without the user exporting anything by hand. Windows
 * writes them to the user environment (HKCU) via `setx`; POSIX appends to the
 * shell profile. `uninstall` reverses both (`removeEnvVars` /
 * `stripProfileEnvVars`). Best-effort: a failure prints a warning rather than
 * aborting setup.
 *
 * `NO_PROXY` ships alongside deliberately. A proxy variable with no exclusion
 * list routes every HTTPS connection on the machine through the firewall, and
 * the client's HTTP stack is the only layer that can be told otherwise.
 */
function configureEnvVars(proxyUrl: string, caCertPath: string): void {
  const os = platform();
  try {
    if (os === 'win32') {
      // Write down what each variable held before setx overwrites it, so uninstall
      // can put a corporate proxy back instead of deleting it. Entries already on
      // file are kept, so re-running setup cannot replace them with llm-fw's values.
      const dir = getLlmFwDir();
      const prior = recordPriorEnv(readUserEnv(), readPriorEnv(dir), LLMFW_USER_ENV);
      fs.mkdirSync(dir, { recursive: true });
      writePriorEnv(dir, prior);

      // setx writes HKCU\Environment and broadcasts WM_SETTINGCHANGE, so new
      // terminals inherit the values (the current one must be reopened). Store
      // the resolved CA path — setx creates REG_SZ, which does not expand %VARS%.
      execFileSync(systemTool('setx'), ['HTTPS_PROXY', proxyUrl], { stdio: 'ignore' });
      execFileSync(systemTool('setx'), ['NO_PROXY', DEFAULT_NO_PROXY], { stdio: 'ignore' });
      execFileSync(systemTool('setx'), ['NODE_EXTRA_CA_CERTS', caCertPath], { stdio: 'ignore' });
      console.log('  ✓ Set HTTPS_PROXY + NO_PROXY + NODE_EXTRA_CA_CERTS in your user environment (open a new terminal to load them).');
      const kept = LLMFW_USER_ENV.filter(n => typeof prior[n] === 'string');
      if (kept.length) console.log(`    Previous values of ${kept.join(', ')} are saved in ${join(dir, PRIOR_ENV_FILE)}; uninstall restores them.`);
    } else {
      const shell = process.env.SHELL || '';
      const profile = shell.includes('zsh') ? join(homedir(), '.zshrc')
        : shell.includes('bash') ? join(homedir(), '.bashrc')
        : (['.zshrc', '.bashrc', '.profile', '.bash_profile']
            .map(p => join(homedir(), p)).find(p => fs.existsSync(p)) || join(homedir(), '.profile'));
      const prev = fs.existsSync(profile) ? fs.readFileSync(profile, 'utf8') : '';
      fs.writeFileSync(profile, addProfileEnvVars(prev, proxyUrl), 'utf8');
      console.log(`  ✓ Added HTTPS_PROXY + NO_PROXY + NODE_EXTRA_CA_CERTS to ${profile} (run "source ${profile}" or open a new shell).`);
    }
    console.log(`    NO_PROXY excludes ${DEFAULT_NO_PROXY}. Add your own internal hosts to it:`);
    console.log('    the proxy variable is not selective, so every other HTTPS host goes through llm-fw.');
  } catch (err) {
    console.warn('  ⚠ Could not set environment variables automatically: ' + (err as Error).message);
  }
}

/**
 * Persist `proxy.mode` into ~/.llm-fw/config.json by merging into whatever is
 * already there — the file is shared with other persisted settings (e.g. the
 * judge config), so a wholesale overwrite would silently drop them.
 */
function persistProxyMode(llmfwDir: string, mode: 'sinkhole' | 'proxy'): void {
  const configPath = join(llmfwDir, 'config.json');
  // Throws on a file it cannot read: "start fresh" wrote a one-key file over
  // a configuration with a typo in it (#853).
  const existing = readUserConfigFile(configPath);
  const proxy = (existing.proxy && typeof existing.proxy === 'object')
    ? existing.proxy as Record<string, unknown>
    : {};
  writeUserConfigFile(configPath, { ...existing, proxy: { ...proxy, mode } });
}

export async function run(args: string[]): Promise<void> {
  // Sinkhole (OS-level redirect, covers Node.js/native tools that ignore
  // HTTPS_PROXY) is enabled by DEFAULT alongside the proxy so the firewall just
  // works with every tool — the user never has to pick a mode. It needs
  // admin/root; without it we set up proxy mode and explain how to enable the
  // sinkhole. `--proxy-only` opts out; `--sinkhole` asks for it explicitly and
  // fails rather than degrading silently.
  const elevated = isElevated();
  const mode = resolveSetupMode(args, elevated);
  if (mode.error) {
    console.error('llm-fw setup: ' + mode.error);
    process.exitCode = 1;
    return;
  }
  const { sinkhole, sinkholeWanted } = mode;
  const llmfwDir = getLlmFwDir();
  const caCertPath = join(llmfwDir, 'ca.crt');

  console.log('Setting up llm-fw...');

  // Step 1 - Generate the CA, or keep the one every client already trusts.
  // The CRL distribution point is baked into the CA, so it has to match the
  // dashboard this install will actually serve the CRL from.
  const setupConfig = await loadConfig();
  const certFactory = new CertFactory(crlUrlFor(setupConfig.dashboard?.bindHost, setupConfig.dashboard?.port));
  const hadCa = fs.existsSync(caCertPath);
  // --renew-ca (#980) replaces a CA that is still usable, such as a ten-year
  // one issued before new CAs were cut to two years.
  const caResult = certFactory.ensureCA({ renew: args.includes('--renew-ca') });
  const caReplaced = hadCa && caResult.outcome === 'generated';
  for (const line of caSetupMessage(caResult)) console.log(line);
  certFactory.generateAndSaveCRL();
  console.log('CRL generated.');

  // Step 2 - Install to OS trust store
  let caTrusted = false;
  try {
    const os = platform();
    if (os !== 'win32' && os !== 'darwin') fs.copyFileSync(caCertPath, '/usr/local/share/ca-certificates/llm-fw-ca.crt');
    // No shell (#863): the path came from LLM_FW_DIR and goes into argv.
    const [file, args] = caInstallCommand(os, caCertPath);
    execFileSync(file, args);
    console.log('CA certificate installed to OS trust store.');
    caTrusted = true;
  } catch {
    for (const line of caTrustHint(platform(), caCertPath, caReplaced)) console.warn(line);
  }
  if (caResult.outcome === 'generated' && caResult.replacedThumbprint) untrustReplacedCa(platform(), caResult.replacedThumbprint);

  // Step 3 - Download/init embedding model
  const config = await loadConfig();
  const checker = new EmbeddingChecker(config.detection);
  console.log('Downloading embedding model (this may take a moment)...');
  await checker.init();
  console.log(checker.isInitialized()
    ? 'Embedding model ready.'
    : 'Embedding model could not be downloaded — the semantic stage stays disabled until it is reachable (all other stages are unaffected). Re-run setup to retry.');

  // Step 4 - Sinkhole hosts file + port forwarding
  if (sinkhole) {
    const hostsPath = platform() === 'win32'
      ? 'C:\\Windows\\System32\\drivers\\etc\\hosts'
      : '/etc/hosts';
    try {
      installSinkholeHosts(hostsPath, config.targets);
      console.log('Sinkhole entries added to hosts file.');
    } catch (err) {
      console.error('Failed to modify hosts file. Try running with administrator/root privileges.');
      console.error((err as Error).message);
    }

    // Redirect 127.0.0.1:443 → 127.0.0.1:httpsPort so the sinkhole TLS server
    // can run on an unprivileged port.
    const os = platform();
    if (os === 'win32') {
      try {
        // The IP Helper service is required for portproxy to function.
        execFileSync(systemTool('sc'), ['config', 'iphlpsvc', 'start=', 'auto'], { stdio: 'ignore' });
        execFileSync(systemTool('net'), ['start', 'iphlpsvc'], { stdio: 'ignore' });
      } catch {
        // Ignore if already running or if we lack permissions, though we should be elevated here.
      }
      try {
        execFileSync(systemTool('netsh'), [
          'interface', 'portproxy', 'add', 'v4tov4',
          'listenport=443', 'listenaddress=127.0.0.1',
          `connectport=${config.proxy.httpsPort}`, 'connectaddress=127.0.0.1',
        ], { stdio: 'ignore' });
        execFileSync(systemTool('netsh'), [
          'interface', 'portproxy', 'add', 'v6tov4',
          'listenport=443', 'listenaddress=::1',
          `connectport=${config.proxy.httpsPort}`, 'connectaddress=127.0.0.1',
        ], { stdio: 'ignore' });
        console.log(`Port proxy: 127.0.0.1:443 and [::1]:443 → 127.0.0.1:${config.proxy.httpsPort}`);
      } catch (err) {
        console.warn('Could not add port proxy rule (requires admin):', (err as Error).message);
      }
    } else {
      // Its own pf anchor on macOS, and added only once on Linux (#863).
      const kind = os === 'darwin' ? `pf anchor ${PF_ANCHOR}` : 'iptables';
      try {
        addPortRedirect(os, config.proxy.httpsPort);
        console.log('%s redirect: lo:443 → %d', kind, config.proxy.httpsPort);
      } catch (err) {
        console.warn('Could not add %s redirect (requires sudo):', kind, (err as Error).message);
      }
    }

    // Persist sinkhole mode so `llm-fw start` picks it up without extra env vars.
    persistProxyMode(llmfwDir, 'sinkhole');
    console.log('Sinkhole mode saved to config.');
  } else {
    // Proxy-only: either the user opted out, or we lack the privileges to set up
    // the sinkhole. Persist proxy mode so `start` and `status` are accurate.
    persistProxyMode(llmfwDir, 'proxy');
  }

  // Configure IDE proxy settings + persist the proxy/CA env vars so new shells
  // are covered automatically (reversed by uninstall).
  const proxyUrl = 'http://127.0.0.1:' + config.proxy.port;
  configureIdeProxies(proxyUrl);
  configureEnvVars(proxyUrl, caCertPath);

  console.log('\nllm-fw setup complete.');

  // Tell the user exactly which coverage is active, and how to unlock the rest.
  console.log('\n── Coverage ────────────────────────────────────────────────────────────────');
  for (const line of coverageLines({ sinkhole, sinkholeWanted, elevated, caTrusted })) console.log(line);

  // Env var instructions (OS-specific). What's needed depends on the mode:
  // sinkhole redirects at the OS level (no HTTPS_PROXY), so Node/native tools
  // only need the CA trusted; proxy-only needs HTTPS_PROXY set per terminal.
  const os = platform();
  const caCert = join(llmfwDir, 'ca.crt');
  if (sinkhole) {
    console.log('\n── Point your tools at llm-fw ──────────────────────────────────────────────');
    console.log('  Sinkhole is active — traffic is redirected at the OS level, so HTTPS_PROXY');
    console.log('  is not strictly required; setup set it anyway for proxy-aware tools.');
    console.log('  HTTPS_PROXY + NODE_EXTRA_CA_CERTS were set persistently (see ✓ above).');
  } else {
    console.log('\n── Point your tools at the proxy ───────────────────────────────────────────');
    console.log('  HTTPS_PROXY + NODE_EXTRA_CA_CERTS were set persistently (see ✓ above), so new');
    console.log('  terminals are covered automatically — no per-terminal exports needed.');
  }
  console.log('\n  To load them into THIS terminal (or any already-open shell) right now:\n');
  for (const line of loadEnvCommands(os, proxyUrl, caCert)) console.log(line);
  console.log('\n  Then (re)start your LLM tool so it opens a fresh connection.');

  // Optional: Stage 3 judge setup
  console.log('\n── Stage 3: Ollama Judge (optional) ────────────────────────────────────────');
  console.log('  Stages 1 and 2 catch most injections, but can be bypassed by encoding,');
  console.log('  foreign languages, roleplay framing, and other techniques a regex or');
  console.log('  similarity check cannot reason about. Stage 3 adds a local LLM judge');
  console.log('  (via Ollama) that evaluates the intent of each prompt — closing those gaps.');

  // --judge runs the judge setup without asking, --no-judge skips it, and a
  // non-interactive stdin (CI, piped install scripts) skips the prompt instead
  // of hanging the whole setup on a question nobody can answer.
  let setupJudge = args.includes('--judge');
  if (!setupJudge && !args.includes('--no-judge') && input.isTTY) {
    const rl = createInterface({ input, output });
    const answer = await rl.question('\n  Set up Stage 3 now? [y/N]: ');
    rl.close();
    setupJudge = answer.trim().toLowerCase() === 'y';
  }

  if (setupJudge) {
    const { run: runSetupJudge } = await import('./setup-judge.js');
    await runSetupJudge();
  } else {
    console.log('\n  Skipped. Run "llm-fw setup-judge" at any time to enable it.');
    console.log('  Run "llm-fw start" to begin.\n');
  }
}

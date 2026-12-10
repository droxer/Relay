/** Personal-computer installer entrypoint. Included only in the downloadable client. */
import { spawnSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { statSync, accessSync, constants } from 'node:fs';
import { authorizeComputer } from './device-setup.js';
import { runRelayDaemonDoctor } from './index.js';
import { applyLocalRuntimeEnvironment, ensureDaemonNodeToken, ensureMachineId, localRuntimeEnvironment, readDaemonNodeToken, relayApiUrl } from 'relay-core';
import { BRAND_ENV, brandForBackend, LOOPBACK_HOSTS, RELAY_BRAND, RELAY_DEV_BRAND, type RelayBrand } from './control.js';
import { installedComputers, removeService, sameComputer, serviceArguments, stopService, type InstalledComputer, type ServiceRunner } from './installed-computers.js';
import { installedServices } from './control.js';
import { isOnPath, lingerNotice, macProtectedFolder, macProtectedFolderNotice, pathNotice, startupFileAddingDir } from './install-notices.js';
import { installRootOf, pruneInstallDirectories } from './install-pruning.js';
import { activateInstalledService, updateInstalledService, writeServiceDefinition } from './install-service.js';
import { captureRuntimeProfile, readRuntimeProfile, runtimeProfileEnvironment, withCurrentPath, writeRuntimeProfile } from './runtime-profile.js';
import { isUserIdFlag } from './legacy-names.js';
import { err, out } from './terminal-style.js';
import { createBackendFetch } from './backend-fetch.js';
import { decodeServiceFile, powershellLiteral, windowsAccount, windowsServiceDirectory, windowsTaskDefinition } from './windows-service.js';

interface InstallOptions {
  backendUrl: string;
  sandboxId: string;
  userId: string;
  workspace: string;
  foreground: boolean;
  verbose: boolean;
  deviceSetup: boolean;
  updateComputer?: string;
  runtimeEnvFile?: string;
  runtimeProfile?: string;
  localPermissionPolicy: "native" | "trusted";
}

export function parseInstallArgs(args: string[]): InstallOptions {
  const values = new Map<string, string>();
  let foreground = false;
  let verbose = false;
  for (let i = 0; i < args.length; i++) {
    // Install commands copied before the user rename still say --employee-id.
    const key = isUserIdFlag(args[i]!) ? '--user-id' : args[i]!;
    if (key === '--foreground') { foreground = true; continue; }
    if (key === '--verbose') { verbose = true; continue; }
    if (!['--backend-url', '--sandbox-id', '--user-id', '--workspace', '--runtime-env-file', '--runtime-profile', '--local-permission-policy', '--update-computer'].includes(key)) throw new Error(`Unknown installer option: ${key}`);
    const value = args[++i];
    if (!value || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Invalid ${key}`);
    values.set(key, value);
  }
  const updateComputer = values.get('--update-computer');
  if (updateComputer && (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(updateComputer) ||
      foreground || values.has('--sandbox-id') || values.has('--user-id') || values.has('--runtime-env-file'))) {
    throw new Error('Invalid options for --update-computer.');
  }
  const deviceSetup = !updateComputer && !values.has('--sandbox-id');
  const required = updateComputer ? ['--backend-url', '--workspace']
    : deviceSetup ? ['--backend-url'] : ['--backend-url', '--sandbox-id', '--user-id', '--workspace'];
  for (const key of required) {
    if (!values.has(key)) throw new Error(`Missing ${key}`);
  }
  const backendUrl = values.get('--backend-url')!;
  const url = new URL(backendUrl);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname))) throw new Error('Backend must use HTTPS (HTTP is allowed for loopback only).');
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Backend URL must be an origin.');
  const sandboxId = values.get('--sandbox-id') ?? '';
  const userId = values.get('--user-id') ?? '';
  for (const [key, value] of [['sandbox-id', sandboxId], ['user-id', userId]]) {
    if (!deviceSetup && !updateComputer && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value!)) throw new Error(`Invalid --${key}`);
  }
  const workspace = values.get('--workspace') ?? '';
  if ((!deviceSetup || workspace) && !isAbsolute(workspace)) throw new Error('Workspace must be an absolute path.');
  const localPermissionPolicy = values.get('--local-permission-policy') ?? 'native';
  if (localPermissionPolicy !== 'native' && localPermissionPolicy !== 'trusted') throw new Error('Local permission policy must be native or trusted.');
  const runtimeEnvFile = values.get('--runtime-env-file');
  if (runtimeEnvFile && !isAbsolute(runtimeEnvFile)) throw new Error('--runtime-env-file must be an absolute path.');
  const runtimeProfile = values.get('--runtime-profile');
  if (runtimeProfile && !isAbsolute(runtimeProfile)) throw new Error('--runtime-profile must be an absolute path.');
  if (runtimeProfile && runtimeEnvFile) throw new Error('Choose --runtime-profile or --runtime-env-file, not both.');
  return { backendUrl, sandboxId, userId, workspace, foreground, verbose, deviceSetup, localPermissionPolicy, ...(updateComputer ? { updateComputer } : {}), ...(runtimeEnvFile ? { runtimeEnvFile } : {}), ...(runtimeProfile ? { runtimeProfile } : {}) };
}

const xml = (value: string): string => value.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
const systemd = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, () => '$$').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
const shell = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

export function serviceDefinition(platform: string, id: string, argv: string[], logDir: string, path: string, brand: RelayBrand = RELAY_BRAND, account = windowsAccount()): { name: string; content: string } {
  const name = `build.relay.computer.${id}`;
  if (platform === 'win32') {
    // The service host sits beside cli.js in the same release.
    const hostScript = join(dirname(argv[1] ?? ''), 'windows-service-host.js');
    return { name, content: windowsTaskDefinition({ id, argv, hostScript, logFile: join(logDir, 'service.log'), stateDir: dirname(logDir), path, account, product: brand.product }) };
  }
  // Deleted nodes exit successfully. Recover crashes without restarting an
  // intentional shutdown and repeatedly contacting a deleted registration.
  if (platform === 'darwin') {
    return { name, content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${argv.map(arg => `<string>${xml(arg)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string>
<key>RELAY_DAEMON_STATE_DIR</key><string>${xml(dirname(logDir))}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>${xml(join(logDir, 'service.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(logDir, 'service.log'))}</string>
</dict></plist>\n` };
  }
  if (platform !== 'linux') throw new Error('Only macOS, Linux and Windows services are supported.');
  // A user manager has no network-online.target to order after; the daemon retries its backend instead.
  return { name, content: `[Unit]
Description=${brand.product} personal computer ${id}
[Service]
Type=simple
Delegate=yes
ExecStart=${argv.map(systemd).join(' ')}
Environment=${systemd(`PATH=${path}`).replace(/\$\$/g, '$')}
Environment=${systemd(`RELAY_DAEMON_STATE_DIR=${dirname(logDir)}`).replace(/\$\$/g, '$')}
Restart=on-failure
RestartSec=10
UMask=0077
[Install]
WantedBy=default.target
` };
}

const LAUNCHER_MARKER = '# Managed by Relay computer installer';

/** The launcher file a platform runs: a POSIX shell script, or a batch file on Windows. */
export function launcherScript(platform: string, node: string, script: string, brand: RelayBrand = RELAY_BRAND): string {
  const dev = brand === RELAY_DEV_BRAND;
  // cmd expands %…% even inside quotes; %% is a literal percent sign.
  const batch = (value: string) => `"${value.replace(/%/g, '%%')}"`;
  if (platform === 'win32') {
    // setlocal keeps the brand variable out of the calling console.
    return `@echo off\r\nrem ${LAUNCHER_MARKER}\r\nsetlocal\r\n${dev ? `set ${BRAND_ENV}=dev\r\n` : ''}${batch(node)} ${batch(script)} %*\r\n`;
  }
  return `#!/bin/sh\n${LAUNCHER_MARKER}\n${dev ? `${BRAND_ENV}=dev ` : ''}exec ${shell(node)} ${shell(script)} "$@"\n`;
}

/** Writes `<binDir>/<name>` to run `script`, unless an unrelated executable already owns that name. */
function installLauncher(binDir: string, name: string, script: string, brand: RelayBrand): string | undefined {
  mkdirSync(binDir, { recursive: true });
  const launcher = join(binDir, process.platform === 'win32' ? `${name}.cmd` : name);
  if (existsSync(launcher) && !readFileSync(launcher, 'utf8').includes(LAUNCHER_MARKER)) {
    console.log(out.muted(`Preserving existing executable: ${launcher}`));
    return undefined;
  }
  writeFileSync(launcher, launcherScript(process.platform, process.execPath, script, brand), { mode: 0o755 });
  chmodSync(launcher, 0o755);
  return launcher;
}

function openBrowser(url: string): void {
  console.log(`${out.heading('Confirm this computer in your browser:')}\n${out.link(url)}`);
  const [command, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : ['xdg-open', [url]];
  const browser = spawn(command as string, args as string[], { stdio: 'ignore', detached: true, windowsHide: true });
  browser.on('error', () => { console.log(out.step('Open the URL above in a browser to continue.')); });
  browser.unref();
}

/** How to run the control CLI in the shell the user installed from. */
function controlCommand(control: string): string {
  return process.platform === 'win32' ? `& ${powershellLiteral(control)}` : shell(control);
}

/** What to tell the user when the launchers' directory is not on this shell's PATH. */
function launcherPathNotice(binDir: string, brand: RelayBrand): string | undefined {
  if (isOnPath(binDir, process.env.PATH, process.platform)) return undefined;
  const directory = { binDir, home: homedir(), platform: process.platform, shell: process.env.SHELL };
  const read = (file: string) => { try { return readFileSync(file, 'utf8'); } catch { return undefined; } };
  return pathNotice({ ...directory, command: brand.command, configuredIn: startupFileAddingDir(directory, read) });
}

/**
 * The installed computer this run should upgrade: same backend and workspace, a saved token, and
 * a backend that still accepts it. A deleted or rejected node falls back to a fresh authorization.
 */
async function reusableComputer(installed: InstalledComputer[], backendUrl: string, workspace: string): Promise<{ computer: InstalledComputer; token: string } | undefined> {
  const newestFirst = installed.filter(computer => sameComputer(computer, backendUrl, workspace))
    .sort((a, b) => statSync(b.file).mtimeMs - statSync(a.file).mtimeMs);
  const send = createBackendFetch();
  for (const computer of newestFirst) {
    const credentials = join(homedir(), '.relay', 'daemon-nodes', computer.id, 'credentials');
    const token = readDaemonNodeToken(credentials, computer.userId);
    if (!token) continue;
    const response = await send(relayApiUrl(backendUrl, `/daemon-nodes/${encodeURIComponent(computer.id)}/auth-check`), {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
    }).catch(error => {
      throw new Error('Could not verify the saved Computer credential. Check backend connectivity and retry.', { cause: error });
    });
    await response.body?.cancel();
    if (response.ok) return { computer, token };
    if (response.status !== 401 && response.status !== 410) {
      throw new Error(`Could not verify the saved Computer credential (HTTP ${response.status}). Retry when the backend is available.`);
    }
  }
  return undefined;
}

function serviceRunner(): ServiceRunner {
  return {
    run: (command, args, options?: { inherit?: boolean }) => {
      const result = spawnSync(command, args, { encoding: 'utf8', stdio: options?.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], windowsHide: true });
      return { status: result.status, stdout: result.stdout ?? '' };
    },
  };
}

/** Removes every other service installed for this backend and workspace: one computer, one service. */
function removeSupersededServices(installed: InstalledComputer[], options: InstallOptions, brand: RelayBrand): void {
  const runner = serviceRunner();
  for (const computer of installed) {
    if (computer.id === options.sandboxId || !sameComputer(computer, options.backendUrl, options.workspace)) continue;
    removeService(process.platform, process.getuid?.() ?? 0, computer, runner);
    console.log(out.muted(`Removed an older ${brand.product} install for this workspace (${computer.id}).`));
  }
  if (process.platform === 'linux') spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
}

/** The canonical spelling of an existing, writable workspace directory, so one folder is one computer. */
function existingWorkspace(workspace: string): string {
  if (!isAbsolute(workspace)) throw new Error('Choose an absolute workspace directory.');
  let isDirectory = false;
  try { isDirectory = statSync(workspace).isDirectory(); } catch { /* reported below */ }
  if (!isDirectory) throw new Error(`Workspace directory not found: ${workspace}. Create it first, or choose an existing directory.`);
  try { accessSync(workspace, constants.R_OK | constants.W_OK); } catch {
    throw new Error(`Workspace directory is not readable and writable by you: ${workspace}.`);
  }
  // Symlinks resolved and the volume's own spelling of each name; Windows case
  // is folded only when comparing (`sameComputer`), never in what agents see.
  return realpathSync.native(workspace);
}

/** What the user must know about running in the background on this platform. */
function platformNotices(workspace: string, brand: RelayBrand): string[] {
  if (process.platform === 'darwin') {
    const folder = macProtectedFolder(homedir(), workspace);
    return folder ? [macProtectedFolderNotice(folder, brand.product)] : [];
  }
  if (process.platform === 'linux') {
    const user = userInfo().username;
    const linger = spawnSync('loginctl', ['show-user', user, '-p', 'Linger', '--value'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const notice = linger.status === 0 ? lingerNotice(linger.stdout, user, brand.product) : undefined;
    return notice ? [notice] : [];
  }
  return [];
}

/** Drops releases and Node runtimes no installed service runs any more. */
function pruneOldInstalls(brand: RelayBrand): void {
  const root = installRootOf(fileURLToPath(import.meta.url));
  if (!root) return;
  const inUse = [process.execPath, fileURLToPath(import.meta.url)];
  for (const service of installedServices(process.platform, homedir())) {
    try {
      inUse.push(...serviceArguments(process.platform, decodeServiceFile(readFileSync(service.file))).slice(0, 2));
    } catch {
      // A service we cannot read might run anything; keep everything.
      return;
    }
  }
  const removed = pruneInstallDirectories(root, inUse, message => console.warn(message));
  if (removed.length) console.log(out.muted(`Removed ${removed.length} unused ${brand.product} download${removed.length === 1 ? '' : 's'}.`));
}

async function install(): Promise<void> {
  const options = parseInstallArgs(process.argv.slice(2));
  const savedProfile = options.runtimeProfile ? readRuntimeProfile(options.runtimeProfile) : undefined;
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) throw new Error('Only macOS, Linux and Windows are supported.');
  if (!options.foreground && process.platform === 'linux') {
    const probe = spawnSync('systemctl', ['--user', 'show-environment'], { stdio: 'ignore' });
    if (probe.status !== 0) throw new Error('A systemd user session is required. Re-run the same installation command with --foreground to run in this terminal.');
  }
  const brand = brandForBackend(options.backendUrl);
  const home = homedir();
  const installed = installedComputers(process.platform, home);
  // Older control launchers passed the installed service's private profile but
  // omitted its ID. That profile still identifies the Computer to upgrade.
  const legacyUpdate = options.deviceSetup && !options.foreground && options.runtimeProfile
    ? installed.find(computer => options.runtimeProfile === join(home, '.relay', 'daemon-nodes', computer.id, 'runtime-profile.json'))
    : undefined;
  const updateTarget = options.updateComputer ? installed.find(computer => computer.id === options.updateComputer) : legacyUpdate;
  let nodeToken = process.env.RELAY_DAEMON_NODE_TOKEN;
  if (options.updateComputer || updateTarget) {
    if (!updateTarget || !sameComputer(updateTarget, options.backendUrl, options.workspace)) {
      throw new Error('The selected Computer service has changed. Run the update again to read its current settings.');
    }
    options.sandboxId = updateTarget.id;
    options.userId = updateTarget.userId;
    options.deviceSetup = false;
    nodeToken = readDaemonNodeToken(join(home, '.relay', 'daemon-nodes', options.sandboxId, 'credentials'), options.userId);
    if (!nodeToken) throw new Error('The selected Computer has no saved credential. Run the install command from Relay to reconnect it.');
  }
  if (options.deviceSetup) {
    // install.sh prompts for it (reading /dev/tty from Node dies on EINTR under sudo);
    // run without one, the workspace is the directory the command ran in.
    options.workspace = existingWorkspace(options.workspace || process.cwd());
  }
  // Validate local runtime settings before browser approval can issue a node token.
  const runtimeEnv = localRuntimeEnvironment();
  runtimeEnv.PATH = [dirname(process.execPath), runtimeEnv.PATH ?? '/usr/bin:/bin'].join(delimiter);
  const profile = savedProfile ? withCurrentPath(savedProfile, runtimeEnv.PATH, delimiter) : (!options.foreground || options.runtimeEnvFile
    ? captureRuntimeProfile(runtimeEnv, options.runtimeEnvFile) : undefined);
  const selectedEnvironment = profile ? runtimeProfileEnvironment(profile) : undefined;
  // Use one host identity for browser enrollment and every installed launch,
  // including a foreground run whose shell has RELAY_WORKSPACE_ID set.
  const workspaceId = ensureMachineId().machineId;
  const existing = options.deviceSetup ? await reusableComputer(installed, options.backendUrl, options.workspace) : undefined;
  if (existing) {
    // Re-running the install command upgrades this computer in place: same node, same token, new release.
    console.log(out.step(`${brand.product} is already installed for this workspace; upgrading it.`));
    options.sandboxId = existing.computer.id;
    options.userId = existing.computer.userId;
    nodeToken = existing.token;
  } else if (options.deviceSetup) {
    const authorized = await authorizeComputer({
      backendUrl: options.backendUrl, workspace: options.workspace, displayName: brand === RELAY_DEV_BRAND ? brand.product : hostname().slice(0, 80),
      workspaceId,
      openBrowser,
    });
    options.sandboxId = authorized.sandboxId;
    options.userId = authorized.userId;
    nodeToken = authorized.token;
  }
  if (!nodeToken?.trim()) throw new Error('A node token is required.');
  const stateDir = join(home, '.relay', 'daemon-nodes', options.sandboxId);
  process.env.RELAY_DAEMON_STATE_DIR = stateDir;
  const installerEnvironment = process.env;
  if (selectedEnvironment) {
    // Preflight uses the same selected environment as the installed service.
    process.env = { ...selectedEnvironment, RELAY_DAEMON_STATE_DIR: stateDir };
    applyLocalRuntimeEnvironment(selectedEnvironment);
  }
  process.env.RELAY_LOCAL_PERMISSION_POLICY = options.localPermissionPolicy;
  console.log(out.step('Checking backend, workspace and node credentials…'));
  // Missing agent CLIs do not block computer enrollment; they can be installed later.
  let report;
  try {
    report = await runRelayDaemonDoctor({
      backendUrl: options.backendUrl, sandboxId: options.sandboxId,
      userId: options.userId, workspacePath: options.workspace,
      sandbox: 'none', allowHostAgentExecution: true, stateDir,
      token: nodeToken,
      signal: AbortSignal.timeout(60_000),
    });
  } finally {
    process.env = installerEnvironment;
  }
  // Transport and standalone MCP diagnostics describe the existing client.
  // Preserve them and warn, but allow an upgrade to install their repair.
  // Doctor still reports these incidents as failures for explicit health checks.
  const retainedDiagnostics = new Set(['transport', 'relay-mcp']);
  for (const check of report.checks) {
    if (!check.ok && retainedDiagnostics.has(check.name)) console.log(out.notice(`${check.name}: ${check.detail}`));
  }
  const failures = report.checks.filter(check => !check.ok && !check.name.startsWith('agent:') && !retainedDiagnostics.has(check.name));
  const authentication = updateTarget && failures.find(check => check.name === 'authentication');
  if (authentication) {
    if (authentication.httpStatus === 401 || authentication.httpStatus === 410) {
      throw new Error('Relay rejected the selected Computer credential. Run the install command from Relay to reconnect it.');
    }
    throw new Error(`Could not verify the saved Computer credential. ${authentication.detail} Check backend connectivity and retry.`);
  }
  if (failures.length) throw new Error(failures.map(check => `${check.name}: ${check.detail}`).join('\n'));
  // Persist the already-issued token only after read-only authentication succeeds.
  // The running daemon owns registration; reinstalling never marks a live node stopped.
  if (!updateTarget) ensureDaemonNodeToken({ credentialDirectory: join(stateDir, 'credentials'), userId: options.userId, token: nodeToken });
  const runtimeProfile = profile ? join(stateDir, 'runtime-profile.json') : undefined;
  if (profile && !updateTarget) writeRuntimeProfile(stateDir, profile);
  delete process.env.RELAY_DAEMON_NODE_TOKEN;
  delete process.env.RELAY_DAEMON_TOKEN;
  const cli = join(dirname(fileURLToPath(import.meta.url)), 'cli.js');
  const argv = [process.execPath, cli, '--backend-url', options.backendUrl, '--sandbox-id', options.sandboxId,
    '--workspace-id', workspaceId,
    '--user-id', options.userId, '--workspace', options.workspace, '--sandbox', 'none', '--allow-host-agent-execution',
    '--local-permission-policy', options.localPermissionPolicy, ...(runtimeProfile ? ['--runtime-profile', runtimeProfile] : [])];
  const logDir = join(stateDir, 'logs');
  const path = [dirname(process.execPath), process.env.PATH ?? '/usr/bin:/bin'].join(delimiter);
  if (updateTarget) {
    console.log(out.step('Restarting the selected Computer and waiting for it to register…'));
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    await updateInstalledService({
      platform: process.platform, uid: process.getuid?.() ?? 0, service: updateTarget,
      runner: serviceRunner(), brand, stateDir, profile,
      definition: attempt => serviceDefinition(process.platform, options.sandboxId, [...argv, '--update-attempt', attempt], logDir, path, brand).content,
    });
  }
  const binDir = join(home, '.local', 'bin');
  const wrapper = installLauncher(binDir, `${brand.command}-daemon`, cli, brand);
  const control = installLauncher(binDir, brand.command, join(dirname(cli), 'control.js'), brand);
  if (options.foreground) {
    // Keep service files for `relay start`, but prevent a background daemon from sharing this identity.
    const runner = serviceRunner();
    for (const computer of installed) {
      if (computer.id === options.sandboxId || sameComputer(computer, options.backendUrl, options.workspace)) {
        stopService(process.platform, process.getuid?.() ?? 0, computer, runner);
      }
    }
    const pathHint = control && launcherPathNotice(binDir, brand);
    if (pathHint) console.log(`${out.notice(pathHint)}\n`);
    console.log(out.step(`Starting ${brand.product} in this terminal. Press Ctrl+C to stop.`));
    const child = spawnSync(argv[0]!, argv.slice(1), { stdio: 'inherit' });
    process.exitCode = child.status ?? 1;
    return;
  }
  if (!updateTarget) {
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const service = serviceDefinition(process.platform, options.sandboxId, argv, logDir, path, brand);
    const file = process.platform === 'darwin' ? join(home, 'Library', 'LaunchAgents', `${service.name}.plist`)
      : process.platform === 'win32' ? join(windowsServiceDirectory(home), `${service.name}.xml`)
        : join(home, '.config', 'systemd', 'user', `${service.name}.service`);
    writeServiceDefinition(process.platform, file, service.content);
    activateInstalledService(process.platform, process.getuid?.() ?? 0, { id: options.sandboxId, name: service.name, file }, serviceRunner(), brand);
    removeSupersededServices(installed, options, brand);
  }
  if (options.verbose) {
    const log = process.platform === 'linux' ? `journalctl --user -u build.relay.computer.${options.sandboxId}` : join(logDir, 'service.log');
    console.log(`${out.muted('Logs:')} ${out.command(log)}`);
  }
  const notices = platformNotices(options.workspace, brand);
  pruneOldInstalls(brand);
  console.log(out.success(`Connected to ${brand.product}. You can close this terminal.`));
  console.log(out.muted(`${brand.product} runs in the background and starts automatically when you log in.`));
  for (const notice of notices) console.log(`\n${out.notice(notice)}\n`);
  if (control) {
    // Always the full path: a different command of the same name may come earlier on PATH.
    const relay = controlCommand(control);
    console.log(out.heading(`Control ${brand.product} with:`));
    console.log(`  ${out.muted('Stop:')} ${out.command(`${relay} stop`)}`);
    console.log(`  ${out.muted('Start:')} ${out.command(`${relay} start`)}`);
    console.log(out.muted('Other commands: status, restart, logs.'));
    const pathHint = launcherPathNotice(binDir, brand);
    if (pathHint) console.log(`\n${out.notice(pathHint)}`);
  }
  if (options.verbose) console.log(out.muted(`CLI installed at ${wrapper ?? join(binDir, `${brand.command}-daemon`)}.`));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  install().catch(error => { console.error(err.error(error instanceof Error ? error.message : String(error))); process.exitCode = 1; });
}

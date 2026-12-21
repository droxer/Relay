/** `relay` — start, stop and inspect the background services the computer installer created. */
import { TerminalOutbox } from './terminal-outbox.js';
import { AdmissionLedger } from './admission-ledger.js';
import { acquireDaemonStateLock } from './daemon-state-lock.js';
import { RELAY_CLIENT_VERSION } from './client-version.js';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkUpdate, pendingRunCount, updateCommand } from './update.js';
import { requestUpdatePause } from './update-pause.js';
import { err, out, terminalStyle, type TerminalStyle } from './terminal-style.js';
import { WINDOWS_SERVICE_SUFFIX, decodeServiceFile, windowsTaskArguments, startWindowsTask, stopWindowsTask, windowsLogTail, windowsServiceDirectory, windowsTaskState } from './windows-service.js';

export const SERVICE_PREFIX = 'build.relay.computer.';
const LOG_LINES = '100';
const COMMANDS = ['start', 'stop', 'restart', 'status', 'logs', 'update', 'reports', 'retry-report', 'discard-report'];

export interface InstalledService { id: string; name: string; file: string }

/** What the installed client calls itself: a computer connected to a local dev backend is "Relay Dev". */
export interface RelayBrand { product: string; command: string }
export const RELAY_BRAND: RelayBrand = { product: 'Relay', command: 'relay' };
export const RELAY_DEV_BRAND: RelayBrand = { product: 'Relay Dev', command: 'relay-dev' };
export const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
/** Set by the `relay-dev` launcher so the control CLI names itself after the command that ran it. */
export const BRAND_ENV = 'RELAY_BRAND';

export function brandForBackend(backendUrl: string): RelayBrand {
  return LOOPBACK_HOSTS.includes(new URL(backendUrl).hostname) ? RELAY_DEV_BRAND : RELAY_BRAND;
}

export interface CommandResult { status: number | null; stdout: string }
export interface ControlDeps {
  platform: string;
  home: string;
  uid: number;
  fetch?: typeof fetch;
  run(command: string, args: string[], options?: { inherit?: boolean }): CommandResult;
  /** Pause between service-state polls; defaults to a blocking wait. */
  sleep?(ms: number): void;
  log(line: string): void;
  brand?: RelayBrand;
  /** How results are styled; plain when absent. */
  style?: TerminalStyle;
}

const PLAIN = terminalStyle(false);

const help = ({ product, command }: RelayBrand): string => `${command} <command> [--computer <id>]

Control the ${product} service installed on this computer.

Commands:
  start     Start ${product} now and at every login.
  stop      Stop ${product} and keep it stopped, also after login, until "${command} start".
  restart   Restart ${product} (for example after signing in to an agent CLI).
  status    Show whether ${product} is running.
  reports   Inspect pending and quarantined reports.
  retry-report --report <id>   Retry a quarantined report (daemon stopped).
  discard-report (--report <id> | --all-quarantined | --all) --acknowledge-output-loss
            Permanently discard retained reports and record the loss (daemon stopped).
  version   Show the installed ${product} client version.
  mcp       Serve Relay MCP over stdio: --config <private-config.json>.
  logs      Show recent ${product} output. Add --follow to keep streaming.
  update    Update and restart only if your backend has a newer ${product} release.
            An upgrade also picks up agent CLIs installed since setup.

Options:
  --computer <id>   Act on one connected computer when several are installed.
  -f, --follow      With "logs", stream new output until Ctrl+C.
  --force           With "update", restart even while runs are in progress.
  -v, --version     Show the installed client version.
  --help            Show this help message.
`;

function serviceDirectory(platform: string, home: string): string {
  if (platform === 'darwin') return join(home, 'Library', 'LaunchAgents');
  if (platform === 'linux') return join(home, '.config', 'systemd', 'user');
  if (platform === 'win32') return windowsServiceDirectory(home);
  throw new Error('Relay supports macOS, Linux and Windows.');
}

function serviceSuffix(platform: string): string {
  return platform === 'darwin' ? '.plist' : platform === 'win32' ? WINDOWS_SERVICE_SUFFIX : '.service';
}

export function installedServices(platform: string, home: string): InstalledService[] {
  const directory = serviceDirectory(platform, home);
  if (!existsSync(directory)) return [];
  const suffix = serviceSuffix(platform);
  return readdirSync(directory)
    .filter(file => file.startsWith(SERVICE_PREFIX) && file.endsWith(suffix))
    .sort()
    .map(file => {
      const name = file.slice(0, -suffix.length);
      return { id: name.slice(SERVICE_PREFIX.length), name, file: join(directory, file) };
    });
}

const XML_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const SYSTEMD_ESCAPES: Record<string, string> = { n: '\n', r: '\r' };

/** Inverse of `serviceDefinition` (install.ts): the argv a launchd plist, systemd unit or Windows logon task runs. */
export function serviceArguments(platform: string, content: string): string[] {
  if (platform === 'win32') return windowsTaskArguments(content);
  if (platform === 'darwin') {
    const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(content)?.[1] ?? '';
    return [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)]
      .map(match => match[1]!.replace(/&(lt|gt|amp|quot|apos);/g, (_, name: string) => XML_ENTITIES[name]!));
  }
  const exec = /^ExecStart=(.*)$/m.exec(content)?.[1] ?? '';
  return [...exec.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => match[1]!
    .replace(/\\(.)/g, (_, char: string) => SYSTEMD_ESCAPES[char] ?? char)
    .replace(/%%/g, '%')
    .replace(/\$\$/g, '$'));
}

/** Which command owns a service: the one matching its backend. Unreadable services stay with `relay`. */
function serviceBrand(platform: string, service: InstalledService): RelayBrand {
  try {
    const argv = serviceArguments(platform, decodeServiceFile(readFileSync(service.file)));
    const index = argv.indexOf('--backend-url');
    return index >= 0 && argv[index + 1] ? brandForBackend(argv[index + 1]!) : RELAY_BRAND;
  } catch {
    return RELAY_BRAND;
  }
}

interface ControlArgs {
  command: string;
  computer?: string;
  follow: boolean;
  force?: boolean;
  report?: string;
  discardScope?: 'all' | 'quarantined';
  acknowledgeLoss?: boolean;
}

export function parseControlArgs(args: string[]): ControlArgs {
  let command = '';
  let computer: string | undefined;
  let follow = false;
  let force = false;
  let report: string | undefined;
  let discardScope: ControlArgs['discardScope'];
  let acknowledgeLoss = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--version' || arg === '-v') return { command: 'version', follow };
    if (arg === '--help' || arg === '-h' || arg === 'help') return { command: 'help', follow };
    if (arg === '--follow' || arg === '-f') { follow = true; continue; }
    if (arg === '--acknowledge-output-loss') { acknowledgeLoss = true; continue; }
    if (arg === '--all' || arg === '--all-quarantined') {
      if (discardScope) throw new Error('Choose exactly one report selection.');
      discardScope = arg === '--all' ? 'all' : 'quarantined';
      continue;
    }
    if (arg === '--report') {
      if (report) throw new Error('Choose exactly one report selection.');
      report = args[++i];
      if (!report || !/^[0-9a-f]{64}$/.test(report)) throw new Error('--report requires a report identity from relay reports.');
      continue;
    }
    if (arg === '--force') { force = true; continue; }
    if (arg === '--computer') {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw new Error('--computer requires a computer id.');
      computer = value;
      continue;
    }
    if (arg.startsWith('-') || command) throw new Error(`Unknown argument: ${arg}`);
    command = arg;
  }
  if (discardScope && command !== 'discard-report') throw new Error('--all and --all-quarantined are only for discard-report.');
  return { command: command || 'help', follow, ...(computer ? { computer } : {}), ...(force ? { force } : {}),
    ...(report ? { report } : {}), ...(discardScope ? { discardScope } : {}), ...(acknowledgeLoss ? { acknowledgeLoss } : {}) };
}

/** `launchctl print` exits 113 once launchd no longer knows the label. */
const LAUNCHD_NO_SUCH_SERVICE = 113;
const UNLOAD_POLL_MS = 250;
const UNLOAD_CLEANUP_MS = 30_000;
const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * Boots a launchd service out and waits until launchd forgets its label.
 * bootout returns while the old process is still exiting, and bootstrapping
 * the label before then fails with "5: Input/output error".
 */
export function bootoutLaunchdService(runner: Pick<ControlDeps, 'run' | 'sleep'>, target: string): boolean {
  // Match the daemon's default/configured active-run grace, then leave time for
  // its stopped registration, environment cleanup and launchd label removal.
  const configuredGrace = Number(process.env.RELAY_DAEMON_SHUTDOWN_GRACE_MS);
  const shutdownGraceMs = Number.isFinite(configuredGrace) && configuredGrace > 0
    ? Math.floor(configuredGrace) : 10_000;
  const unloadPolls = Math.ceil((shutdownGraceMs + UNLOAD_CLEANUP_MS) / UNLOAD_POLL_MS);
  // An already unloaded service can reject bootout; print must prove the label is absent.
  runner.run('launchctl', ['bootout', target]);
  for (let poll = 0; ; poll++) {
    if (runner.run('launchctl', ['print', target]).status === LAUNCHD_NO_SUCH_SERVICE) return true;
    if (poll >= unloadPolls) return false;
    (runner.sleep ?? sleepSync)(UNLOAD_POLL_MS);
  }
}

/** Whether a service is running, as reported by launchd or systemd. */
function serviceState(deps: ControlDeps, service: InstalledService): { running: boolean; detail: string } {
  if (deps.platform === 'darwin') {
    const result = deps.run('launchctl', ['print', `gui/${deps.uid}/${service.name}`]);
    const pid = result.status === 0 ? /^\s*pid = (\d+)/m.exec(result.stdout)?.[1] : undefined;
    return pid ? { running: true, detail: `running (pid ${pid})` } : { running: false, detail: 'stopped' };
  }
  if (deps.platform === 'win32') {
    const state = windowsTaskState(deps, service.name);
    if (state === 'Running') return { running: true, detail: 'running' };
    return { running: false, detail: state === 'Ready' || state === 'Disabled' ? 'stopped' : state.toLowerCase() };
  }
  const state = deps.run('systemctl', ['--user', 'is-active', `${service.name}.service`]).stdout.trim() || 'unknown';
  return state === 'active' ? { running: true, detail: 'running' } : { running: false, detail: state === 'inactive' ? 'stopped' : state };
}

function start(deps: ControlDeps, service: InstalledService, restart: boolean): boolean {
  if (deps.platform === 'darwin') {
    const target = `gui/${deps.uid}/${service.name}`;
    // "relay stop" disables the label so login does not start it; undo that first.
    deps.run('launchctl', ['enable', target]);
    // Bootstrap fails when the service is already loaded; kickstart covers both cases.
    deps.run('launchctl', ['bootstrap', `gui/${deps.uid}`, service.file]);
    return deps.run('launchctl', ['kickstart', ...(restart ? ['-k'] : []), target]).status === 0;
  }
  if (deps.platform === 'win32') return startWindowsTask(deps, service.name, restart);
  const unit = `${service.name}.service`;
  if (deps.run('systemctl', ['--user', 'enable', unit]).status !== 0) return false;
  return deps.run('systemctl', ['--user', restart ? 'restart' : 'start', unit]).status === 0;
}

function stop(deps: ControlDeps, service: InstalledService): boolean {
  if (deps.platform === 'darwin') {
    const target = `gui/${deps.uid}/${service.name}`;
    if (deps.run('launchctl', ['disable', target]).status !== 0) return false;
    return bootoutLaunchdService(deps, target);
  }
  if (deps.platform === 'win32') return stopWindowsTask(deps, service.name);
  return deps.run('systemctl', ['--user', 'disable', '--now', `${service.name}.service`]).status === 0;
}

function logs(deps: ControlDeps, service: InstalledService, follow: boolean): boolean {
  if (deps.platform === 'darwin' || deps.platform === 'win32') {
    const file = join(deps.home, '.relay', 'daemon-nodes', service.id, 'logs', 'service.log');
    if (!follow && !existsSync(file)) { deps.log((deps.style ?? PLAIN).muted(`No ${(deps.brand ?? RELAY_BRAND).product} logs yet.`)); return true; }
    if (deps.platform === 'win32') return windowsLogTail(deps, file, LOG_LINES, follow);
    return deps.run('tail', ['-n', LOG_LINES, ...(follow ? ['-F'] : []), file], { inherit: true }).status === 0;
  }
  return deps.run('journalctl', ['--user', '-u', `${service.name}.service`, '-n', LOG_LINES, '--no-pager', ...(follow ? ['-f'] : [])], { inherit: true }).status === 0;
}

function selectServices(deps: ControlDeps, computer: string | undefined): InstalledService[] {
  const brand = deps.brand ?? RELAY_BRAND;
  const { product } = brand;
  // `relay` and `relay-dev` each act only on the computers connected to their own backends.
  const services = installedServices(deps.platform, deps.home).filter(service => serviceBrand(deps.platform, service) === brand);
  if (!services.length) throw new Error(`${product} is not installed on this computer. Run the install command from Relay first.`);
  if (!computer) return services;
  const match = services.filter(service => service.id === computer);
  if (!match.length) throw new Error(`No installed computer "${computer}". Installed: ${services.map(service => service.id).join(', ')}`);
  return match;
}

/** `tone` is how the result reads: done, worth a look (a stopped service), or failed. */
function applyCommand(deps: ControlDeps, command: string, service: InstalledService): { ok: boolean; message: string; tone?: 'warn' } {
  const { product, command: cli } = deps.brand ?? RELAY_BRAND;
  if (command === 'status') {
    const state = serviceState(deps, service);
    let reports = '';
    const diagnostics = join(deps.home, '.relay', 'daemon-nodes', service.id, 'transport-diagnostics.json');
    if (existsSync(diagnostics)) {
      try {
        const snapshot = JSON.parse(readFileSync(diagnostics, 'utf8'));
        reports = ` Transport: ${snapshot.state}; reports: ${snapshot.pending} pending, ${snapshot.quarantined} quarantined. Diagnostics: ${diagnostics}`;
        if (snapshot.pending > 0 || snapshot.quarantined > 0) reports += ` Run "${cli} reports --computer ${service.id}" to review and manage reports.`;
      } catch { reports = ' Transport diagnostics unreadable; inspect the private daemon state.'; }
    }
    return { ok: true, message: `${product} is ${state.detail}.${reports}`, ...(state.running ? {} : { tone: 'warn' as const }) };
  }
  if (command === 'stop') {
    const ok = stop(deps, service);
    return { ok, message: ok ? `${product} stopped. Run "${cli} start" to start it again.` : `${product} could not be stopped.` };
  }
  const ok = start(deps, service, command === 'restart');
  const verb = command === 'restart' ? 'restarted' : 'started';
  return { ok, message: ok ? `${product} ${verb}.` : `${product} could not be ${verb}. Run "${cli} logs" for details.` };
}

async function update(deps: ControlDeps, services: InstalledService[], force: boolean): Promise<number> {
  const { product } = deps.brand ?? RELAY_BRAND;
  const upgrades = [];
  for (const service of services) {
    const definition = readFileSync(service.file);
    const argv = serviceArguments(deps.platform, decodeServiceFile(definition));
    const { installed, clientVersion, updateDigest } = await checkUpdate(argv, deps.fetch);
    if (updateDigest === null) {
      deps.log(`${service.id}: ${product} is up to date (installed ${installed}, server ${clientVersion}).`);
      continue;
    }
    upgrades.push({ service, definition, ...updateCommand(deps.platform, argv, updateDigest, service.id) });
  }
  const busy = upgrades.map(({ service }) => [service.id, pendingRunCount(deps.home, service.id)] as const).filter(([, count]) => count > 0);
  if (busy.length && !force) {
    throw new Error(`${product} has runs in progress (${busy.map(([id, count]) => `${id}: ${count}`).join(', ')}). Updating restarts it and interrupts them; wait for them to finish or add --force.`);
  }
  let ok = true;
  for (const { service, definition, command, args } of upgrades) {
    deps.log((deps.style ?? PLAIN).step(services.length > 1 ? `${service.id}: updating ${product}…` : `Updating ${product}…`));
    const pause = requestUpdatePause(join(deps.home, '.relay', 'daemon-nodes', service.id));
    try {
      // Another updater may have finished between the version check and this pause.
      if (!readFileSync(service.file).equals(definition)) {
        throw new Error(`Service ${service.id} changed during the version check. Retry the update.`);
      }
      const state = force ? undefined : serviceState(deps, service);
      if (state && !['stopped', 'failed'].includes(state.detail)) {
        let acknowledged = false;
        for (let attempt = 0; attempt < 900; attempt++) {
          if (pause.acknowledged()) { acknowledged = true; break; }
          if (deps.sleep) deps.sleep(100);
          else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        }
        if (!acknowledged) throw new Error('Cannot pause daemon admission safely. Update aborted; use --force only if interrupting runs is acceptable.');
      }
      const pending = pendingRunCount(deps.home, service.id);
      if (!force && pending > 0) throw new Error(`${product} has runs in progress (${service.id}: ${pending}). Wait for them to finish or add --force.`);
      const updated = deps.run(command, args, { inherit: true }).status === 0;
      if (!updated) deps.log((deps.style ?? PLAIN).error(`${product} could not be updated${services.length > 1 ? ` (${service.id})` : ''}. Run "${(deps.brand ?? RELAY_BRAND).command} status" to check the service.`));
      ok &&= updated;
    } finally { pause.release(); }
  }
  return ok ? 0 : 1;
}

/** Section headings in bold and each command or option name highlighted. */
function styledHelp(text: string, style: TerminalStyle): string {
  return text
    .replace(/^(Commands:|Options:)$/gm, heading => style.heading(heading))
    .replace(/^ {2}(\S+(?: <id>)?)(?= {2})/gm, (_match, name: string) => `  ${style.command(name)}`);
}

async function modifyReports(deps: ControlDeps, options: ControlArgs, service: InstalledService, stateDir: string): Promise<number> {
  const cli = (deps.brand ?? RELAY_BRAND).command;
  if (options.command === 'retry-report' && !options.report) throw new Error('Choose the exact report with --report <id>.');
  if (options.command === 'discard-report') {
    if (Boolean(options.report) === Boolean(options.discardScope)) {
      throw new Error('Choose exactly one of --report <id>, --all-quarantined or --all.');
    }
    if (!options.acknowledgeLoss) {
      throw new Error('Discarding reports can permanently lose undelivered output or run results. Add --acknowledge-output-loss to confirm.');
    }
  }
  if (serviceState(deps, service).running) {
    throw new Error(`Stop the daemon with "${cli} stop --computer ${service.id}" before modifying retained reports.`);
  }
  const release = await acquireDaemonStateLock(stateDir);
  try {
    const outbox = new TerminalOutbox(join(stateDir, 'terminal-events'));
    const actor = `local-uid:${deps.uid}`;
    if (options.command === 'retry-report') {
      outbox.retryQuarantined(options.report!, actor);
      deps.log('Report retry recorded.');
    } else {
      const ledger = new AdmissionLedger(join(stateDir, 'admissions'));
      const discarded = outbox.discardReports(
        options.discardScope ?? { report: options.report! }, actor, options.acknowledgeLoss === true,
        commandId => ledger.add(commandId, { syncExisting: true }),
      );
      const { pending, quarantined } = outbox.status();
      const result = discarded ? `Discarded ${discarded} report(s).` : 'No reports matched.';
      deps.log(`${result} ${pending} retained, ${quarantined} quarantined.`);
    }
    deps.log(`Run "${cli} start --computer ${service.id}" to resume delivery and refresh diagnostics.`);
    return 0;
  } finally { release(); }
}

/** Runs one control command and returns the process exit code. */
export function runControl(args: string[], deps: ControlDeps): number | Promise<number> {
  const options = parseControlArgs(args);
  const brand = deps.brand ?? RELAY_BRAND;
  if (options.command === 'version') { deps.log(`${brand.command} ${RELAY_CLIENT_VERSION}`); return 0; }
  if (options.command === 'help') { deps.log(styledHelp(help(brand), deps.style ?? PLAIN)); return 0; }
  if (!COMMANDS.includes(options.command)) throw new Error(`Unknown command: ${options.command}. Run "${brand.command} --help".`);
  const services = selectServices(deps, options.computer);
  if (['reports', 'retry-report', 'discard-report'].includes(options.command)) {
    if (services.length !== 1) throw new Error('Choose one Computer with --computer <id>.');
    const service = services[0]!;
    const stateDir = join(deps.home, '.relay', 'daemon-nodes', service.id);
    if (options.command !== 'reports') return modifyReports(deps, options, service, stateDir);
    const outbox = new TerminalOutbox(join(stateDir, 'terminal-events'));
    const { pending, quarantined, bytes } = outbox.status();
    const summaries = outbox.summaries();
    const computer = `--computer ${service.id}`;
    deps.log(`Reports: ${pending} retained, including ${quarantined} quarantined (${bytes} bytes on disk).`);
    for (const report of summaries) {
      deps.log(`${report.id}  ${report.commandId}  ${report.status}`);
      if (report.rejection) {
        deps.log(`  Original rejection: ${report.rejection.detail}${report.rejection.at ? ` (${report.rejection.at})` : ''}`);
        deps.log(`  After fixing the rejection: stop this Computer, then ${brand.command} retry-report ${computer} --report ${report.id}, then start it.`);
      }
    }
    if (summaries.length < pending) deps.log(`Showing ${summaries.length} of ${pending} retained reports.`);
    if (pending) {
      const discard = `${brand.command} discard-report ${computer}`;
      const confirm = '--acknowledge-output-loss';
      deps.log(`To permanently discard undelivered reports, first run "${brand.command} stop ${computer}".`);
      deps.log(`  One report: ${discard} --report <id> ${confirm}`);
      if (quarantined) deps.log(`  All quarantined reports: ${discard} --all-quarantined ${confirm}`);
      deps.log(`  All retained reports (including pending): ${discard} --all ${confirm}`);
    }
    return 0;
  }
  if (options.command === 'logs') {
    if (services.length > 1) throw new Error(`Several computers are installed; choose one with --computer <id>: ${services.map(service => service.id).join(', ')}`);
    return logs(deps, services[0]!, options.follow) ? 0 : 1;
  }
  if (options.command === 'update') return update(deps, services, options.force ?? false);
  let ok = true;
  for (const service of services) {
    const result = applyCommand(deps, options.command, service);
    ok &&= result.ok;
    // Name the computer only when there is more than one to tell apart.
    const style = deps.style ?? PLAIN;
    const line = services.length > 1 ? `${service.id}: ${result.message}` : result.message;
    deps.log(!result.ok ? style.error(line) : result.tone === 'warn' ? style.warn(line) : style.success(line));
  }
  return ok ? 0 : 1;
}

export function systemControlDeps(): ControlDeps {
  return {
    platform: process.platform,
    home: homedir(),
    uid: process.getuid?.() ?? 0,
    run: (command, args, options) => {
      const result = spawnSync(command, args, { encoding: 'utf8', stdio: options?.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], windowsHide: true });
      if (result.error) throw new Error(`Cannot run ${command}: ${result.error.message}`);
      return { status: result.status, stdout: result.stdout ?? '' };
    },
    log: line => console.log(line),
    style: out,
    brand: process.env[BRAND_ENV] === 'dev' ? RELAY_DEV_BRAND : RELAY_BRAND,
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === "mcp") {
      await (await import("./relay-mcp.js")).runMcp(process.argv.slice(3));
    } else process.exitCode = await runControl(process.argv.slice(2), systemControlDeps());
  } catch (error) {
    console.error(err.error(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}

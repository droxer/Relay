/** `relay update` — re-run the published installer for an installed computer, which upgrades it in place. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { powershellLiteral } from './windows-service.js';
import { readRuntimeProfile } from './runtime-profile.js';

/** Installer options a service keeps in its argv. The update ID is passed separately from enrollment flags. */
const CARRIED_OPTIONS = ['--backend-url', '--workspace', '--local-permission-policy'];

export interface UpdateCommand { command: string; args: string[] }

function option(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** The installer arguments that reproduce this service's setup. */
export function installerArguments(argv: string[], computerId = option(argv, '--sandbox-id')): string[] {
  if (!option(argv, '--backend-url') || !option(argv, '--workspace')) {
    throw new Error('This computer\'s service does not record its backend and workspace; run the install command from Relay instead.');
  }
  if (!computerId || option(argv, '--sandbox-id') !== computerId) {
    throw new Error('This service does not record the selected computer ID. Run the install command from Relay to reconnect it.');
  }
  const args = CARRIED_OPTIONS.flatMap(name => {
    const value = option(argv, name);
    return value ? [name, value] : [];
  });
  const profile = option(argv, '--runtime-profile');
  if (profile) readRuntimeProfile(profile);
  return ['--update-computer', computerId, ...args, ...(profile ? ['--runtime-profile', profile] : [])];
}

/** The launcher may belong to a different release than the selected service. */
export async function checkUpdate(argv: string[], request: typeof fetch = fetch) {
  const backend = option(argv, '--backend-url');
  if (!backend || !argv[1]) throw new Error('Cannot determine the installed service and backend.');
  const manifest = join(dirname(argv[1]), '..', 'package.json');
  const installed: unknown = JSON.parse(readFileSync(manifest, 'utf8')).version;
  if (typeof installed !== 'string' || !installed) throw new Error('Missing installed client version.');
  const url = new URL('/computer/update', backend);
  url.searchParams.set('installed', installed);
  const response = await request(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Cannot check the client version on ${url.origin} (HTTP ${response.status}).`);
  const { clientVersion, updateDigest } = await response.json();
  if (typeof clientVersion !== 'string' || !/^[0-9A-Za-z.+-]{1,128}$/.test(clientVersion)
    || (updateDigest !== null && (typeof updateDigest !== 'string' || !/^[a-f0-9]{64}$/.test(updateDigest)))) {
    throw new Error('Invalid client update response.');
  }
  return { installed, clientVersion, updateDigest };
}

/** Downloads the backend's current installer and runs it with the service's own setup. */
export function updateCommand(platform: string, argv: string[], digest: string, computerId?: string): UpdateCommand {
  const args = installerArguments(argv, computerId);
  const backend = new URL(option(argv, '--backend-url')!).origin;
  if (platform === 'win32') {
    // Windows PowerShell 5.1 may still default to TLS 1.0 for irm.
    const script = '[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; '
      + `& ([scriptblock]::Create((irm ${powershellLiteral(`${backend}/install.ps1?expected=${digest}`)}))) ${args.map(powershellLiteral).join(' ')}`;
    return { command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script] };
  }
  // Arguments travel as positional parameters, never interpolated into the script.
  const script = 'set -o pipefail; curl --fail --silent --show-error --location "$0" | bash -s -- "$@"';
  return { command: 'bash', args: ['-c', script, `${backend}/install.sh?expected=${digest}`, ...args] };
}

/** Runs the daemon admitted and has not yet confirmed exited; updating restarts the service and interrupts them. */
export function pendingRunCount(home: string, computerId: string): number {
  const directory = join(home, '.relay', 'daemon-nodes', computerId, 'executions');
  if (!existsSync(directory)) return 0;
  return readdirSync(directory).filter(name => name.endsWith('.json')).length;
}

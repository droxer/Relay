/** Local admission handshake: the daemon acknowledges only between command batches. */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface UpdateRequest { pid: number; nonce: string }

// A crashed updater can leave its request behind until the OS reuses its PID.
// Check the process birth time against the original request. Its .paused
// receipt may be much newer. Unknown ownership must keep the pause.
function processStartedAt(pid: number): number | undefined {
  try {
    const options = { encoding: 'utf8', timeout: 2_000, windowsHide: true, stdio: 'pipe' } as const;
    if (process.platform === 'win32') {
      const script = `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`;
      return Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], options));
    }
    const started = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      ...options, env: { LC_ALL: 'C', TZ: 'UTC0' },
    });
    return Date.parse(`${started.trim()} GMT`);
  } catch {
    return undefined;
  }
}

// Admission checks run every 100 ms during an update. Probe an older owner
// at most once per interval while still checking for process exit every time.
const OWNER_CHECK_MS = 10_000;
const ownerChecks = new Map<string, { pid: number; requested: number; next: number; reused: boolean }>();

function reusedPid(path: string, pid: number): boolean {
  const requested = statSync(path).mtimeMs;
  if (Date.now() - requested < OWNER_CHECK_MS) return false;
  const check = ownerChecks.get(path);
  if (check?.pid === pid && check.requested === requested && performance.now() < check.next) return check.reused;
  const started = processStartedAt(pid);
  const reused = started !== undefined && started > requested;
  // A process born after this immutable request can never be its owner.
  ownerChecks.set(path, { pid, requested, next: reused ? Infinity : performance.now() + OWNER_CHECK_MS, reused });
  return reused;
}

function request(path: string): UpdateRequest | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as UpdateRequest | null;
    if (!value || !Number.isInteger(value.pid) || value.pid <= 0 || typeof value.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(value.nonce)) return undefined;
    try { process.kill(value.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return undefined; }
    return reusedPid(path, value.pid) ? undefined : value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function requests(directory: string): UpdateRequest[] {
  if (!existsSync(directory)) return [];
  const paths = readdirSync(directory).filter(name => name.endsWith('.json')).map(name => join(directory, name));
  for (const path of ownerChecks.keys()) if (!paths.includes(path)) ownerChecks.delete(path);
  return paths.flatMap(path => {
    const value = request(path);
    return value ? [value] : [];
  });
}

function acknowledged(path: string, nonce: string): boolean {
  try { return readFileSync(path, 'utf8') === nonce; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

export function requestUpdatePause(stateDir: string): { acknowledged(): boolean; release(): void } {
  const directory = join(stateDir, 'update-requests');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const nonce = randomUUID();
  const path = join(directory, `${nonce}.json`);
  const ack = join(directory, `${nonce}.paused`);
  writeFileSync(path, JSON.stringify({ pid: process.pid, nonce }), { flag: 'wx', mode: 0o600 });
  // Unique files ensure a racing updater can never remove another updater's request.
  if (requests(directory).some(value => value.nonce !== nonce)) {
    rmSync(path, { force: true });
    throw new Error('Another update is already in progress for this computer.');
  }
  return {
    acknowledged: () => acknowledged(ack, nonce),
    release: () => { rmSync(path, { force: true }); rmSync(ack, { force: true }); },
  };
}

/** Call only outside command processing: acknowledgement proves all prior admissions are journaled. */
export function acknowledgeUpdatePause(stateDir: string): boolean {
  const directory = join(stateDir, 'update-requests');
  const pending = requests(directory);
  for (const value of pending) {
    const path = join(directory, `${value.nonce}.paused`);
    if (!acknowledged(path, value.nonce)) writeFileSync(path, value.nonce, { mode: 0o600 });
  }
  return pending.length > 0;
}

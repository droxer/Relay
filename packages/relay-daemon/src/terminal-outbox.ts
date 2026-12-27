import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { open, rename } from 'node:fs/promises';
import { setImmediate as yieldToDaemon } from 'node:timers/promises';
import type { ReportCleanupResult, ReportCleanupScope, ReportCleanupSnapshot } from 'relay-core';
import { ReportOrder } from './report-order.js';
import { ReceiptReleases, receiptRelease, type ReceiptRelease } from './receipt-releases.js';
import { retryAfterMs } from './transport-retry.js';
import { syncDirectory, syncDirectoryAsync } from './sync-directory.js';
import { OversizedReportResponse, sendTerminalEvent, terminalEventPayload } from './terminal-event-payload.js';
import { errorBodyDetail, responseErrorDetail } from './http-error-detail.js';

const permanentlyRejected = (status: number) => status >= 400 && status < 500 && ![408, 429].includes(status);
interface OutboxTransport {
  outbox: TerminalOutbox;
  sendRetained(input: Parameters<typeof fetch>[0], init: RequestInit, body: unknown): Promise<Response> | undefined;
}
const outboxes = new WeakMap<typeof fetch, OutboxTransport>();
const terminalTypes = new Set(['run.completed', 'run.failed', 'run.cancelled']);
const outputTypes = new Set(['run.output', 'run.output.batch', 'run.collaboration']);
const REPORT_REQUEST_TIMEOUT_MS = 15_000;
const REPORT_RETRY_MIN_MS = 1_000;
const REPORT_RETRY_MAX_MS = 30_000;
const REPLAY_BATCH_MAX_BYTES = 2 * 1024 * 1024;
function reportSignal(signal?: AbortSignal | null): AbortSignal {
  const deadline = AbortSignal.timeout(REPORT_REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
const durable = (event: Record<string, unknown>) => terminalTypes.has(String(event.type)) || outputTypes.has(String(event.type));
const owner = (event: Record<string, unknown>) => JSON.stringify([event.commandId, event.leaseId ?? null]);
const ownerCommandId = (key: string): string => String(JSON.parse(key)[0]);
const digest = (data: string) => createHash('sha256').update(data).digest('hex');
function sequence(event: Record<string, unknown>): number {
  if (terminalTypes.has(String(event.type))) return Infinity;
  if (event.type === 'run.output.batch') return Number((event.entries as Array<{ sequence: number }>)[0]?.sequence ?? 0);
  return Number(event.sequence ?? 0);
}
function reportKey(event: Record<string, unknown>): string {
  return digest(JSON.stringify([event.commandId, event.leaseId ?? null,
    ...(outputTypes.has(String(event.type)) ? [event.type, sequence(event)] : [])]));
}
/** Called after persistTerminalEvent: absence now means another sender has
 * acknowledged this report, so a waiting producer must not retain it again. */
export function hasPendingDurableReport(send: typeof fetch, body: unknown): boolean {
  const event = body as Record<string, unknown> | null;
  if (!event || !durable(event) || typeof event.commandId !== 'string') return true;
  return outboxes.get(send)?.outbox.hasPendingReport(event) ?? true;
}
export function persistTerminalEvent(send: typeof fetch, body: unknown): Promise<void> {
  const event = body as Record<string, unknown> | null;
  if (event && durable(event) && typeof event.commandId === 'string') return outboxes.get(send)?.outbox.capture(event) ?? Promise.resolve();
  return Promise.resolve();
}
export function sendRetainedReport(send: typeof fetch, input: Parameters<typeof fetch>[0],
  init: RequestInit, body: unknown): Promise<Response> | undefined {
  return outboxes.get(send)?.sendRetained(input, init, body);
}
export function queuesOutputForReplay(send: typeof fetch, body: unknown): boolean {
  return !!body && outputTypes.has(String((body as Record<string, unknown>).type)) && (outboxes.get(send)?.outbox.usesBatching() ?? false);
}
export function hasPendingOutput(send: typeof fetch, commandId: string): boolean {
  return outboxes.get(send)?.outbox.hasPendingOutput(commandId) ?? false;
}
export function hasQuarantinedOutput(send: typeof fetch, commandId: string): boolean {
  return outboxes.get(send)?.outbox.hasQuarantinedOutput(commandId) ?? false;
}
export function onOutputSettled(send: typeof fetch, commandId: string, listener: () => void): () => void {
  return outboxes.get(send)?.outbox.onOutputSettled(commandId, listener) ?? (() => {});
}
export interface TerminalRecord { key: string; event: Record<string, unknown>; durable?: Promise<void> }
interface RecordIndex { tooLarge?: number; failures?: number; retryAfter?: number; owner: string; sequence: number; lastSequence?: number; terminal: boolean; bytes: number }

type StoredReport = { event: Record<string, unknown>; durable: Promise<void> } | { data: string };

function indexRecord(event: Record<string, unknown>, bytes: number): RecordIndex {
  const first = sequence(event);
  const lastSequence = event.type === 'run.output.batch'
    ? (event.entries as Array<{ sequence: number }>).reduce<number | undefined>(
      (last, entry) => Math.max(last ?? first, entry.sequence), undefined,
    )
    : event.sequence === undefined ? undefined : first;
  return { owner: owner(event), sequence: first, lastSequence, terminal: terminalTypes.has(String(event.type)), bytes };
}
export interface ReportRejection { status: number; detail: string; at?: string }

function rejectionDetail(value: unknown): string {
  return errorBodyDetail(typeof value === 'string' ? value.replace(/\p{Cc}/gu, ' ') : 'Backend rejection reason was not recorded.');
}

function readRejection(data: string): ReportRejection {
  try {
    const value = JSON.parse(data) as number | Partial<ReportRejection>;
    const status = typeof value === 'number' ? value : value?.status;
    return { status: Number.isInteger(status) && Number(status) >= 400 && Number(status) < 500 ? Number(status) : 409,
      detail: rejectionDetail(typeof value === 'object' && value ? value.detail : undefined),
      ...(typeof value === 'object' && value && typeof value.at === 'string' ? { at: value.at } : {}) };
  } catch { return { status: 409, detail: 'Backend rejection reason was not recorded.' }; }
}

/** Private, write-ahead report storage with audited operator intervention. */
export class TerminalOutbox {
  private readonly order = new ReportOrder();
  private readonly index = new Map<string, RecordIndex>();
  private readonly rejected = new Map<string, ReportRejection>();
  private cleanupRevision?: string;
  private discarding?: Set<string>;
  private readonly corrupt = new Set<string>();
  private strictAcknowledgements = false;
  private replaying = false;
  private replayAfter = 0;
  private replayFailures = 0;
  private readonly retryAt = new Map<string, number>();
  private readonly deliveries = new Set<string>();
  private readonly acceptedTerminalsAwaitingCleanup = new Map<string, ReceiptRelease | undefined>();
  private readonly releases: ReceiptReleases;
  private receiptReleaseEnabled = false;
  private releaseAfter = 0;
  private flushReleasesAt = 0;
  private batching = false;
  private accepted = 0;
  private bytes = 0;
  private quotaExceeded = false;
  private persistenceFault = false;
  private readonly writes = new Map<string, { event: Record<string, unknown>; done: Promise<void> }>();
  private writingBytes = 0;
  private readonly outputCounts = new Map<string, number>();
  private readonly quarantinedOutputCounts = new Map<string, number>();
  private readonly outputSettlementListeners = new Map<string, Set<() => void>>();
  private readonly positions = new Map<string, number>();
  private onPressure?: () => void;
  private onAcceptance?: () => void;
  private beforeTerminalRemoval?: (commandId: string) => boolean;
  setPressureHandler(handler: () => void): void { this.onPressure = handler; }
  setAcceptanceHandler(handler: () => void): void { this.onAcceptance = handler; }
  setTerminalCleanupHandler(handler: (commandId: string) => boolean): void { this.beforeTerminalRemoval = handler; }
  constructor(private readonly directory: string, private readonly onTerminal?: (commandId: string) => void,
    private readonly maxOutputBytes = 1024 * 1024 * 1024, private readonly onWriteError?: (error: Error) => void) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.releases = new ReceiptReleases(directory);
    const names = readdirSync(directory);
    const rejectionNames = new Set(names.filter(name => name.endsWith('.rejected')));
    for (const name of names) {
      // Interrupted temporary writes remain evidence and count toward quota.
      const path = join(directory, name);
      if (!name.endsWith('.json')) {
        const bytes = statSync(path).size;
        this.bytes += bytes;
        this.releases.restore(name, bytes);
        continue;
      }
      const key = name.slice(0, -5);
      let bytes: number | undefined;
      try {
        const payload = readFileSync(path);
        bytes = payload.length;
        const event = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
        if (!event || !durable(event) || typeof event.commandId !== 'string') throw new Error('Invalid retained report.');
        this.index.set(key, indexRecord(event, bytes));
        const rejection = `${key}.rejected`;
        if (rejectionNames.has(rejection)) this.rejected.set(key, readRejection(readFileSync(join(directory, rejection), 'utf8')));
      } catch {
        this.corrupt.add(key);
        this.fail(new Error(`Unreadable retained report ${key}; evidence preserved.`));
      }
      this.bytes += bytes ?? statSync(path).size;
    }
    for (const [key, record] of this.index) {
      this.order.add(key, record);
      if (!record.terminal) {
        const commandId = ownerCommandId(record.owner);
        this.countOutput(commandId, 1);
        if (this.rejected.has(key)) this.countOutput(commandId, 1, this.quarantinedOutputCounts);
      }
    }
  }
  negotiate(verified: boolean, batching = false, release = false): void {
    this.strictAcknowledgements = verified;
    this.batching = verified && batching;
    this.receiptReleaseEnabled = verified && release;
  }
  usesBatching(): boolean { return this.batching; }
  hasPendingOutput(commandId: string): boolean {
    return (this.outputCounts.get(commandId) ?? 0) > 0;
  }
  hasQuarantinedOutput(commandId: string): boolean {
    return this.quarantinedOutputCounts.has(commandId);
  }
  onOutputSettled(commandId: string, listener: () => void): () => void {
    const listeners = this.outputSettlementListeners.get(commandId) ?? new Set();
    this.outputSettlementListeners.set(commandId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.outputSettlementListeners.delete(commandId);
    };
  }
  private notifyOutputSettled(commandId: string): void {
    for (const listener of this.outputSettlementListeners.get(commandId) ?? []) listener();
  }
  status(): { bytes: number; limitBytes: number; pending: number; quarantined: number; corrupt: number; persistenceFault: boolean; verified: boolean; accepted: number; quotaExceeded: boolean; capturingBytes: number; positions: Array<{ commandId: string; sequence: number }> } {
    return { bytes: this.bytes, limitBytes: this.maxOutputBytes, pending: this.index.size,
      quarantined: this.rejected.size, corrupt: this.corrupt.size, persistenceFault: this.persistenceFault, verified: this.strictAcknowledgements, accepted: this.accepted, quotaExceeded: this.quotaExceeded, capturingBytes: this.writingBytes, positions: [...this.positions].map(([commandId, sequence]) => ({ commandId, sequence })) };
  }
  private countOutput(commandId: string, delta: number, counts = this.outputCounts): void {
    const count = (counts.get(commandId) ?? 0) + delta;
    if (count > 0) counts.set(commandId, count);
    else counts.delete(commandId);
  }
  private fail(error: unknown): void {
    this.persistenceFault = true;
    this.onWriteError?.(error instanceof Error ? error : new Error(String(error)));
  }
  private write(path: string, data: string): void {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary, path);
      syncDirectory(this.directory);
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }
  private read(key: string): TerminalRecord {
    const pending = this.writes.get(key);
    return { key, event: pending?.event ?? JSON.parse(readFileSync(join(this.directory, `${key}.json`), 'utf8')),
      ...(pending ? { durable: pending.done } : {}) };
  }
  private async writeOutput(key: string, data: string): Promise<void> {
    const path = join(this.directory, `${key}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, path);
      await syncDirectoryAsync(this.directory);
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }
  private async stored(key: string): Promise<void> { await this.writes.get(key)?.done; }
  commandIds(): string[] {
    const ids = new Set<string>();
    for (const record of this.index.values()) ids.add(ownerCommandId(record.owner));
    return [...ids];
  }
  *terminalCommandIds(): Iterable<string> {
    for (const meta of this.index.values()) if (meta.terminal) yield ownerCommandId(meta.owner);
  }
  pending(): TerminalRecord[] {
    return [...this.index].sort((a, b) => a[1].owner.localeCompare(b[1].owner) || a[1].sequence - b[1].sequence).map(([key]) => this.read(key));
  }
  capture(event: Record<string, unknown>): Promise<void> {
    const key = reportKey(event);
    if (this.index.has(key)) return this.stored(key);
    const stored = this.storeReport(event, key, true);
    return 'durable' in stored ? stored.durable : Promise.resolve();
  }
  retain(event: Record<string, unknown>, asyncTerminal = false): TerminalRecord {
    const key = reportKey(event);
    // First retained payload wins, including when a failed upload races a producer.
    if (this.index.has(key)) return this.read(key);
    const stored = this.storeReport(event, key, asyncTerminal);
    return 'data' in stored ? { key, event: JSON.parse(stored.data) } : { key, ...stored };
  }
  private storeReport(event: Record<string, unknown>, key: string, asyncTerminal: boolean): StoredReport {
    if (terminalTypes.has(String(event.type))) event = terminalEventPayload(event);
    const output = outputTypes.has(String(event.type));
    if (!output && this.strictAcknowledgements) {
      // Include all captured output in the terminal receipt, including
      // cancellation/failure paths that bypass executeCommand's result.
      const tail = this.order.lastOutput(owner(event));
      const record = tail ? this.index.get(tail) : undefined;
      const lastOutputSequence = record?.lastSequence ?? record?.sequence ?? -1;
      event = { ...event, lastOutputSequence };
    }
    const data = JSON.stringify(event);
    const bytes = Buffer.byteLength(data);
    // Stop producers at 90%, while allowing their bounded shutdown output
    // into the reserve. Keep the final 3% for exit evidence.
    if (output && (this.bytes + bytes >= this.maxOutputBytes * 0.9 || this.index.size + this.releases.size >= 65_536)) {
      this.quotaExceeded = true;
      this.onPressure?.();
    }
    if (output && (this.bytes + bytes > this.maxOutputBytes * 0.97 || this.index.size + this.releases.size >= 66_560)) {
      const error = new Error('Durable output storage limit exceeded; capture is incomplete.');
      this.fail(error);
      throw error;
    }
    if (!output && this.bytes + bytes > this.maxOutputBytes) {
      const error = new Error('Durable terminal storage limit exceeded.');
      this.fail(error);
      throw error;
    }
    // A synchronous producer can emit a burst before async writes settle.
    // Spill that burst directly to disk instead of growing memory or losing
    // capture. Normal streaming keeps disk flushes off the event loop.
    const synchronous = (!output && !asyncTerminal) || this.writingBytes + bytes > 4 * 1024 * 1024;
    if (synchronous) this.write(join(this.directory, `${key}.json`), data);
    this.bytes += bytes;
    const record = indexRecord(event, bytes);
    this.index.set(key, record);
    this.cleanupRevision = undefined;
    this.order.add(key, record);
    const commandId = String(event.commandId);
    if (output) this.countOutput(commandId, 1);
    const notifyTerminal = (): void => {
      if (!output) this.onTerminal?.(commandId);
    };
    if (synchronous) {
      notifyTerminal();
      return { data };
    }
    this.writingBytes += bytes;
    const done = this.writeOutput(key, data);
    this.writes.set(key, { event, done });
    void done.then(() => {
      this.writingBytes -= bytes;
      this.writes.delete(key);
      notifyTerminal();
    }, () => { /* Unproven capture remains bounded and triggers protection. */ });
    return { event, durable: done };
  }
  hasPendingReport(event: Record<string, unknown>): boolean { return this.index.has(reportKey(event)); }
  async flush(): Promise<void> { await Promise.all([...this.writes.values()].map(write => write.done)); }
  private acknowledge(key: string, delivered = true, proof = this.acceptedTerminalsAwaitingCleanup.get(key)): void {
    const record = this.index.get(key);
    if (!record) return;
    const commandId = ownerCommandId(record.owner);
    if (delivered && !this.acceptedTerminalsAwaitingCleanup.has(key)) {
      this.accepted++;
      this.onAcceptance?.();
      const last = record.lastSequence;
      if (!record.terminal && last !== undefined && Number.isFinite(last)) {
        this.positions.set(commandId, Math.max(last, this.positions.get(commandId) ?? -1));
        if (this.positions.size > 200) this.positions.delete(this.positions.keys().next().value!);
      }
    }
    if (delivered && record.terminal && this.beforeTerminalRemoval
      && !this.beforeTerminalRemoval(commandId)) {
      // Keep the terminal proof across restart until the stale journal entry
      // is gone. The backend already accepted it, so retry only local cleanup.
      this.acceptedTerminalsAwaitingCleanup.set(key, proof);
      this.retryAt.set(key, Date.now() + 1_000);
      return;
    }
    if (delivered && proof) {
      try {
        const first = this.releases.size === 0;
        this.bytes -= this.releases.acknowledge(key, proof, record.bytes);
        if (first) this.flushReleasesAt = Date.now() + 15_000;
      }
      catch (error) { this.fail(error); throw error; }
    } else {
      // A crash before cleanup persists simply replays a durably accepted identity.
      rmSync(join(this.directory, `${key}.json`), { force: true });
      this.bytes -= record.bytes;
    }
    if (this.bytes < this.maxOutputBytes * 0.5) this.quotaExceeded = false;
    if (!record.terminal) this.countOutput(commandId, -1);
    this.order.remove(key, record);
    this.index.delete(key);
    this.cleanupRevision = undefined;
    this.retryAt.delete(key);
    this.acceptedTerminalsAwaitingCleanup.delete(key);
    const rejection = join(this.directory, `${key}.rejected`);
    const wasRejected = existsSync(rejection);
    if (wasRejected) { this.bytes -= statSync(rejection).size; rmSync(rejection); }
    if (wasRejected || !delivered) syncDirectory(this.directory);
    if (this.rejected.delete(key) && !record.terminal) this.countOutput(commandId, -1, this.quarantinedOutputCounts);
    if (!record.terminal && !this.hasPendingOutput(commandId)) this.notifyOutputSettled(commandId);
  }
  quarantined(commandId: string, leaseId?: string): ({ reportId: string } & ReportRejection) | undefined {
    const reportId = digest(JSON.stringify([commandId, leaseId ?? null]));
    const rejection = this.rejected.get(reportId);
    return rejection ? { reportId, ...rejection } : undefined;
  }
  summaries(): Array<{ id: string; commandId: string; runId: string; sequence: number | null; status: string; rejection?: ReportRejection }> {
    return [...this.index].slice(0, 200).map(([key, meta]) => {
      const event = this.read(key).event;
      const rejection = this.rejected.get(key);
      return { id: key, commandId: String(event.commandId), runId: String(event.runId ?? ''),
        sequence: Number.isFinite(meta.sequence) ? meta.sequence : null,
        status: rejection ? `quarantined (HTTP ${rejection.status})` : 'pending', ...(rejection ? { rejection } : {}) };
    });
  }
  private audit(action: string, key: string, actor: string): void {
    if (!actor.trim()) throw new Error('An intervention actor is required.');
    const data = JSON.stringify({ action, reportId: key, actor, at: new Date().toISOString(), rejection: this.rejected.get(key) });
    this.write(join(this.directory, `${randomUUID()}.audit`), data);
    this.bytes += Buffer.byteLength(data);
  }
  retryQuarantined(key: string, actor: string): void {
    if (!this.rejected.has(key)) throw new Error('Report is not quarantined.');
    this.audit('retry', key, actor);
    const path = join(this.directory, `${key}.rejected`);
    this.bytes -= statSync(path).size;
    rmSync(path);
    syncDirectory(this.directory);
    this.rejected.delete(key);
    const record = this.index.get(key);
    if (record && !record.terminal) this.countOutput(ownerCommandId(record.owner), -1, this.quarantinedOutputCounts);
    this.cleanupRevision = undefined;
  }
  cleanupSnapshot(): ReportCleanupSnapshot {
    return { revision: this.cleanupRevision ??= randomUUID(), pending: this.index.size, quarantined: this.rejected.size };
  }

  async discardLiveReports(
    scope: ReportCleanupScope,
    revision: string,
    actor: string,
    preserveFence: (commandId: string) => void,
    isExecuting: (commandId: string) => boolean,
    signal: AbortSignal,
  ): Promise<ReportCleanupResult> {
    const snapshot = this.cleanupSnapshot();
    if (revision !== snapshot.revision) return { ...snapshot, outcome: 'changed' };
    if (this.discarding || (scope === 'all' && this.replaying)) return { ...snapshot, outcome: 'busy' };
    const selected = new Set((scope === 'quarantined' ? this.rejected : this.index).keys());
    for (const key of selected) {
      const commandId = ownerCommandId(this.index.get(key)!.owner);
      if (this.writes.has(key) || this.deliveries.has(key) || this.acceptedTerminalsAwaitingCleanup.has(key) || isExecuting(commandId)) {
        return { ...snapshot, outcome: 'busy' };
      }
    }
    // Freeze the confirmed identities. Capture can continue while disk flushes
    // yield to heartbeats and other work, and newer reports stay in the queue.
    this.discarding = selected;
    const fenced = new Set<string>();
    let discarded = 0;
    try {
      for (const key of selected) {
        signal.throwIfAborted();
        this.discardStoredReport(key, actor, preserveFence, fenced);
        discarded++;
        if (discarded % 8 === 0) await yieldToDaemon();
      }
      return { ...this.cleanupSnapshot(), outcome: 'discarded', discarded };
    } finally { this.discarding = undefined; }
  }

  discardReports(
    selection: { report: string } | 'all' | 'quarantined',
    actor: string,
    acknowledgeLoss: boolean,
    preserveFence: (commandId: string) => void,
  ): number {
    if (!acknowledgeLoss) throw new Error('Explicitly acknowledge output loss before discarding a report.');
    if (typeof selection === 'object' && !this.index.has(selection.report)) throw new Error('Report is not retained.');
    const keys = typeof selection === 'object' ? [selection.report]
      : selection === 'quarantined' ? this.rejected.keys() : this.index.keys();
    const fenced = new Set<string>();
    let discarded = 0;
    for (const key of keys) {
      this.discardStoredReport(key, actor, preserveFence, fenced);
      discarded++;
    }
    return discarded;
  }
  private discardStoredReport(key: string, actor: string, preserveFence: (commandId: string) => void, fenced: Set<string>): void {
    const commandId = ownerCommandId(this.index.get(key)!.owner);
    if (!fenced.has(commandId)) {
      // Older runs can depend on the retained report to restore their fence at startup.
      preserveFence(commandId);
      fenced.add(commandId);
    }
    this.audit('discard-with-output-loss', key, actor);
    this.acknowledge(key, false);
  }
  private quarantine(key: string, status: number, detail?: unknown): void {
    if (this.rejected.has(key) || !this.index.has(key)) return;
    const rejection = { status, detail: rejectionDetail(detail), at: new Date().toISOString() };
    const data = JSON.stringify(rejection);
    this.write(join(this.directory, `${key}.rejected`), data);
    this.bytes += Buffer.byteLength(data);
    this.rejected.set(key, rejection);
    const record = this.index.get(key)!;
    if (!record.terminal) {
      const commandId = ownerCommandId(record.owner);
      this.countOutput(commandId, 1, this.quarantinedOutputCounts);
      this.notifyOutputSettled(commandId);
    }
    this.cleanupRevision = undefined;
  }
  private blocked(record: TerminalRecord): boolean {
    const current = this.index.get(record.key);
    return !!current && !this.order.ready(record.key, current);
  }
  private async deliver(send: typeof fetch, input: Parameters<typeof fetch>[0], init: RequestInit,
    record: TerminalRecord, serializedBody?: string): Promise<Response> {
    if (this.discarding?.has(record.key)) return new Response('Report cleanup in progress.', { status: 503 });
    // Let duplicate callers retry under their own deadline rather than wait
    // on a request whose signal may outlive theirs during shutdown.
    if (this.deliveries.has(record.key)) return new Response('Report delivery already in progress.', { status: 503 });
    this.deliveries.add(record.key);
    try { return await this.sendRecord(send, input, { ...init, signal: reportSignal(init.signal) }, record, serializedBody); }
    catch (error) {
      if (!init.signal?.aborted) {
        this.deferLargeReport(record.key, 0);
        this.deferReport(record.key);
      }
      throw error;
    }
    finally { this.deliveries.delete(record.key); }
  }
  private async sendRecord(send: typeof fetch, input: Parameters<typeof fetch>[0], init: RequestInit,
    record: TerminalRecord, serializedBody?: string): Promise<Response> {
    if (this.acceptedTerminalsAwaitingCleanup.has(record.key)) return new Response(null, { status: 200 });
    await this.stored(record.key);
    const rejection = this.rejected.get(record.key);
    if (rejection) return new Response(`Report quarantined; automatic retries paused. Original HTTP ${rejection.status}: ${rejection.detail} Report ID: ${record.key}. Use relay reports and relay retry-report after stopping the daemon.`, { status: 409 });
    // A server Retry-After applies to the live producer too. Ordinary
    // replay backoff must never block an independent live retry.
    const current = this.index.get(record.key);
    const remaining = (current?.retryAfter ?? 0) - Date.now();
    if (remaining > 0) return new Response('Report delivery deferred.', {
      status: 503, headers: { 'Retry-After': String(Math.ceil(remaining / 1000)) },
    });
    if (this.blocked(record)) return new Response('Earlier output is awaiting delivery.', { status: 503 });
    const event = outputTypes.has(String(record.event.type)) ? { ...record.event, replayed: true } : record.event;
    const originalBody = serializedBody ?? JSON.stringify(event);
    let sentDigest = '';
    let sentReportId = record.key;
    let payloadBoundIdentity = false;
    const verifiedSend: typeof fetch = async (url, request) => {
      sentDigest = digest(String(request?.body));
      // A compact representation must not reuse an identity already bound
      // to the full payload. Derive it deterministically for crash/retry safety.
      sentReportId = !payloadBoundIdentity && request?.body === originalBody ? record.key : digest(JSON.stringify([record.key, sentDigest]));
      const headers = new Headers(request?.headers);
      headers.set('X-Relay-Report-Id', sentReportId);
      headers.set('X-Relay-Report-Digest', sentDigest);
      if (this.receiptReleaseEnabled) headers.set('X-Relay-Receipt-Release', '1');
      return send(url, { ...request, headers });
    };
    const request = { ...init, body: originalBody };
    let response = terminalTypes.has(String(event.type))
      ? await sendTerminalEvent(verifiedSend, input, request, event) : await verifiedSend(input, request);
    if (response.status === 409 && terminalTypes.has(String(event.type))) {
      const rejection = await response.clone().json().catch(() => null) as { detail?: string } | null;
      if (rejection?.detail === 'Report identity already accepted with a different owner or payload.') {
        // A later terminal acknowledgement can reuse the command's old local
        // slot after acceptance, with a different watermark or result. Keep
        // the old receipt immutable and submit this exact payload separately.
        await response.body?.cancel();
        payloadBoundIdentity = true;
        response = await sendTerminalEvent(verifiedSend, input, request, event);
      }
    }
    if (response.ok) {
      if ((this.strictAcknowledgements || payloadBoundIdentity) && (response.headers.get('X-Relay-Report-Id') !== sentReportId
        || response.headers.get('X-Relay-Report-Digest') !== sentDigest)) {
        await response.body?.cancel();
        return new Response('Missing durable acceptance proof.', { status: 503 });
      }
      const proof = this.receiptReleaseEnabled
        ? receiptRelease(String(event.commandId), sentReportId, response.headers.get('X-Relay-Receipt-Token'))
        : undefined;
      this.acknowledge(record.key, true, proof);
    } else if (permanentlyRejected(response.status)) this.quarantine(record.key, response.status, await responseErrorDetail(response.clone()));
    else {
      if (current && response instanceof OversizedReportResponse) {
        current.tooLarge = (current.tooLarge ?? 0) + 1;
        if (current.tooLarge >= 3) {
          this.quarantine(record.key, 413, "Compact report rejected three times. Original retained.");
          return response;
        }
      }
      this.deferLargeReport(record.key, retryAfterMs(response.headers.get("Retry-After")));
    }
    return response;
  }
  wrapFetch(send: typeof fetch): typeof fetch {
    const wrapped: typeof fetch = async (input, init) => {
      if (init?.method === 'POST' && typeof init.body === 'string') {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (durable(body) && typeof body.commandId === 'string') return this.deliver(send, input, init, this.retain(body));
      }
      return send(input, init);
    };
    outboxes.set(wrapped, {
      outbox: this,
      sendRetained: (input, init, body) => {
        const event = body as Record<string, unknown> | null;
        if (!event || typeof event.commandId !== 'string' || !durable(event)) return undefined;
        const key = reportKey(event);
        // The retained payload can already be smaller than the producer's
        // event. Look it up before encoding any outbound JSON.
        if (this.index.has(key)) return this.deliver(send, input, init, this.read(key));
        return undefined;
      },
    });
    return wrapped;
  }
  private async replayBatch(send: typeof fetch, eventUrl: string, token: string, ordered: Array<[string, RecordIndex]>, signal?: AbortSignal): Promise<void> {
    const selected = new Set<string>();
    const reports: Array<{ id: string; digest: string; body: string }> = [];
    let bytes = 0;
    for (const [key, current] of ordered) {
      if (reports.length >= 50 || signal?.aborted) break;
      if (!this.index.has(key) || this.rejected.has(key) || this.deliveries.has(key) || Date.now() < (this.retryAt.get(key) ?? 0)) continue;
      if (!this.order.ready(key, current, selected)) continue;
      let record: TerminalRecord;
      try { await this.stored(key); if (!this.index.has(key)) continue; record = this.read(key); } catch { this.fail(new Error(`Unreadable retained report ${key}.`)); continue; }
      if (this.deliveries.has(key) || this.rejected.has(key)) continue;
      const event = outputTypes.has(String(record.event.type)) ? { ...record.event, replayed: true } : record.event;
      const body = JSON.stringify(event);
      const remaining = REPLAY_BATCH_MAX_BYTES - bytes;
      // Escaping a JSON string and encoding it as UTF-8 cannot use fewer
      // bytes than its code units. Skip the escaped copy when it cannot fit.
      const size = body.length + 200 > remaining ? Infinity : Buffer.byteLength(JSON.stringify(body)) + 200;
      if (size > remaining) {
        if (reports.length === 0) {
          try {
            const response = await this.deliver(send, eventUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, signal }, record, body);
            if (!response.ok && this.index.has(key) && !this.rejected.has(key)) this.deferReport(key);
            await response.body?.cancel();
          } catch { /* This report has its own backoff. Continue with unrelated reports. */ }
          continue;
        }
        break;
      }
      reports.push({ id: key, digest: digest(body), body });
      selected.add(key);
      this.deliveries.add(key);
      bytes += size;
    }
    try {
      await this.sendReplayBatch(send, eventUrl, token, reports, signal);
    } finally {
      for (const key of selected) this.deliveries.delete(key);
    }
  }

  private deferReplay(retryAfter = 0) {
    const delay = Math.min(REPORT_RETRY_MAX_MS, REPORT_RETRY_MIN_MS * 2 ** Math.min(this.replayFailures++, 5));
    this.replayAfter = Date.now() + Math.max(delay, retryAfter);
  }

  private async sendReplayBatch(send: typeof fetch, eventUrl: string, token: string,
    reports: Array<{ id: string; digest: string; body: string }>, signal?: AbortSignal,
  ): Promise<void> {
    // Give new proofs a chance to ride the next real batch. Never defer
    // recovered proofs, a full batch, or cleanup under disk pressure.
    if (!reports.length && this.batching && this.releases.size < 50
      && this.bytes < this.maxOutputBytes * 0.5 && Date.now() < this.flushReleasesAt) return;
    const releases = this.receiptReleaseEnabled && Date.now() >= this.releaseAfter
      ? await this.releases.ready(key => this.index.has(key)).catch(error => {
        this.fail(error);
        this.releaseAfter = Date.now() + REPORT_RETRY_MIN_MS;
        return [];
      })
      : [];
    if (!reports.length && !releases.length) return;
    // Release failure has its own backoff so a mixed-version backend can
    // continue receiving new reports during a rollout or rollback.
    if (releases.length) this.releaseAfter = Date.now() + REPORT_RETRY_MIN_MS;
    const response = await send(eventUrl.replace(/\/events$/, '/reports'), { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${token}`,
      ...(this.receiptReleaseEnabled ? { 'X-Relay-Receipt-Release': '1' } : {}),
    }, body: JSON.stringify({ reports, ...(releases.length ? { releases: releases.map(([, item]) => item.receipt) } : {}) }),
      signal: reportSignal(signal),
    });
    const sendIndividually = async (key: string) => {
      if (!this.index.has(key)) return;
      try {
        const single = await this.sendRecord(send, eventUrl, { method: 'POST', headers: {
          'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          signal: reportSignal(signal),
        }, this.read(key));
        if (!single.ok && this.index.has(key) && !this.rejected.has(key)) this.deferReport(key);
        await single.body?.cancel();
      } catch {
        if (!signal?.aborted) this.deferReport(key);
      }
    };
    if (response.status === 413) {
      await response.body?.cancel();
      // A proxy may cap batches below our bound. Individual delivery lets
      // terminal reports negotiate their compact form with verified receipts.
      for (const { id } of reports) {
        if (signal?.aborted) break;
        await sendIndividually(id);
      }
      return;
    }
    if (!response.ok) {
      const retryAfter = retryAfterMs(response.headers.get("Retry-After"));
      if (retryAfter > 0) this.deferReplay(retryAfter);
      for (const { id } of reports) {
        this.deferLargeReport(id, retryAfter);
        this.deferReport(id);
      }
      await response.body?.cancel();
      return;
    }
    const result = await response.json() as {
      released?: boolean;
      receipts?: Array<{ id: string; digest: string; status: number; detail?: string; releaseToken?: string }>;
    };
    if (result.released === true && releases.length) {
      this.bytes -= this.releases.confirm(releases, error => this.fail(error));
      if (this.bytes < this.maxOutputBytes * 0.5) this.quotaExceeded = false;
      this.releaseAfter = 0;
    }
    this.replayFailures = 0;
    const expected = new Map(reports.map(report => [report.id, report.digest]));
    for (const receipt of result.receipts ?? []) {
      if (expected.get(receipt.id) !== receipt.digest) continue;
      expected.delete(receipt.id);
      if (receipt.status === 200) {
        const record = this.index.get(receipt.id);
        const proof = record && this.receiptReleaseEnabled
          ? receiptRelease(ownerCommandId(record.owner), receipt.id, receipt.releaseToken)
          : undefined;
        this.acknowledge(receipt.id, true, proof);
      } else if ((receipt.status === 409 || receipt.status === 413) && this.index.get(receipt.id)?.terminal) {
        // Batch receipts carry no rejection detail. Probe individually so only
        // an explicit identity collision can use the payload-bound fallback.
        await sendIndividually(receipt.id);
      } else if (permanentlyRejected(receipt.status)) this.quarantine(receipt.id, receipt.status, receipt.detail);
      else {
        this.deferLargeReport(receipt.id, 0);
        this.deferReport(receipt.id);
      }
    }
    for (const key of expected.keys()) {
      this.deferLargeReport(key, 0);
      this.deferReport(key);
    }
  }

  private deferLargeReport(key: string, minimum: number): void {
    const record = this.index.get(key);
    if (!record) return;
    if (record.bytes >= 256 * 1024) {
      record.failures = Math.min((record.failures ?? 0) + 1, 10);
      minimum = Math.max(minimum, Math.min(300_000, 1000 * 2 ** (record.failures - 1)));
    }
    if (!minimum) return;
    record.retryAfter = Math.max(record.retryAfter ?? 0, Date.now() + minimum);
    this.retryAt.set(key, record.retryAfter);
  }

  private deferReport(key: string) {
    this.retryAt.set(key, Math.max(this.retryAt.get(key) ?? 0, Date.now() + REPORT_RETRY_MIN_MS));
  }
  async replay(send: typeof fetch, eventUrl: string, token: string, signal?: AbortSignal): Promise<void> {
    const paused = Date.now() < this.replayAfter;
    if (this.discarding || this.replaying || signal?.aborted || (paused && this.acceptedTerminalsAwaitingCleanup.size === 0)) return;
    this.replaying = true;
    try {
      // Terminal evidence goes first. Round-robin streams prevent one backlog
      // monopolizing replay; only read a payload when it is actually attempted.
      const ordered: Array<[string, RecordIndex]> = [];
      const candidates = this.order.candidates(key => (!paused || this.acceptedTerminalsAwaitingCleanup.has(key))
        && !this.rejected.has(key)
        && !this.deliveries.has(key)
        && Date.now() >= (this.retryAt.get(key) ?? 0));
      for (const key of candidates) {
        if (this.acceptedTerminalsAwaitingCleanup.has(key)) {
          try { this.acknowledge(key); }
          catch { this.retryAt.set(key, Date.now() + 1_000); }
        } else ordered.push([key, this.index.get(key)!]);
      }
      if (this.batching && !paused) {
        try { await this.replayBatch(send, eventUrl, token, ordered, signal); }
        catch { if (!signal?.aborted) this.deferReplay(); }
        return;
      }
      if (!paused && this.receiptReleaseEnabled && this.releases.size) {
        // Individual delivery is still available when the batch feature is off.
        try { await this.sendReplayBatch(send, eventUrl, token, [], signal); }
        catch { /* Proofs stay on disk and continue retrying independently. */ }
      }
      let attempts = 0;
      for (const [key] of ordered) {
        if (signal?.aborted || attempts >= 50) return;
        if (!this.index.has(key) || this.rejected.has(key) || Date.now() < (this.retryAt.get(key) ?? 0)) continue;
        let record: TerminalRecord;
        try { await this.stored(key); if (!this.index.has(key)) continue; record = this.read(key); } catch { this.fail(new Error(`Unreadable retained report ${key}.`)); continue; }
        if (this.blocked(record)) continue;
        attempts++;
        try {
          const response = await this.deliver(send, eventUrl, { method: 'POST', headers: {
            'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            signal,
          }, record);
          if (!response.ok && this.index.has(key) && !this.rejected.has(key)) this.deferReport(key);
          await response.body?.cancel();
        } catch { /* Retained evidence is retried; unrelated streams continue. */ }
      }
    } finally { this.replaying = false; }
  }
}
